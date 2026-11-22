# defuss-vfs 0.3.0

Mount a persistent POSIX filesystem as one JavaScript object in Node.js, Bun or a browser, where the volume lives in the origin-private file system (OPFS). File contents live in defuss-storage. A defuss-dbsonl database holds the directory tree, inodes and references to immutable chunks. The same bytes are accessible through Node file handles, Bun-style file references and a loopback object service.

## Run

From this source distribution, install the locked dependencies and start the example service.

```sh
npm ci
npm test
npm run check
npm run serve -- ./data 63921
```

The last command binds `127.0.0.1:63921` and logs `INFO listening url=http://127.0.0.1:63921` after an ISO-8601 timestamp. A second service opening the same directory receives `EBUSY`. For Bun, use `npm run test:bun` and `bun --conditions=vfs-source examples/serve.ts ./data 63921`.

Node.js and Bun run the TypeScript sources directly. The `vfs-source` condition in these commands points the internal `#host` import at `src/host.node.ts` instead of the built file. `npm run build` bundles the sources with pkgroll into `dist/`, which is what the published package contains: ES modules and CommonJS with declarations. An installed package runs the service as `node node_modules/defuss-vfs/dist/examples/serve.mjs ./data 63921`. The included service uses the development dependency defuss-rpc 3.0.0. Install that package alongside defuss-vfs when using the service from a production-only installation.

## Use the mounted object

```js
import { createVfs } from "defuss-vfs";

await using vfs = await createVfs({ root: "./data" });
await vfs.mkdir("/audio", { recursive: true });
await vfs.writeFile("/audio/take.raw", Uint8Array.of(0, 255, 128));

await using handle = await vfs.open("/audio/take.raw", "r+");
await handle.write(Buffer.from([42]), 0, 1, 1);
await vfs.rename("/audio/take.raw", "/audio/final.raw");

console.log(await vfs.file("/audio/final.raw").bytes()); // [0, 42, 128]
console.log(await vfs.objects.get("audio/final.raw", { offset: 1, length: 2 })); // [42, 128]
```

| Entry point | Contract |
| --- | --- |
| `vfs.promises` | Node `fs/promises` path methods, handles, directory iterators, glob and watch. In Bun it also exposes that runtime's promise-based fd methods. |
| `vfs.fs` | Node callback and stream API. Numeric descriptors belong to the mount. Stream adapters use the runtime's ReadStream, WriteStream and asynchronous Utf8Stream. |
| `vfs.bun` | `file(pathOrFd)`, `write(destination, data)`, lazy reads, slices, streams, stat, delete and buffered writers. |
| `vfs.objects` | `put`, `get`, `head`, `delete`, prefix-paginated `list`, conditional mutations, atomic `putStream`, snapshot `getWithMetadata` and `getStream`. |
| `vfs.rpc` | Enumerable module functions ready for `createRpcServer({ Vfs: vfs.rpc })`. Includes object operations, filesystem path operations and leased remote handles. |
| `vfs.collect()`, `vfs.compact()`, `vfs.close()` | Reclaim obsolete payloads, compact metadata, or release the mount. |

The top level also exposes the Node promise path methods and Bun's `file` and `write`. For Bun-specific fd operations use `vfs.promises.write(fd, ...)` and `vfs.promises.close(fd)`. At the top level, `write` uses the Bun file contract and `close()` closes the volume. Omitting `root` creates a fresh memory volume. Supply `{ backend }` to reuse a coordinated defuss-dbsonl backend.

## Use it in a browser

`defuss-vfs/browser` exports the same `createVfs`. Its `root` names an OPFS namespace instead of a directory. Call it in a dedicated worker on a secure origin, because OPFS sync access handles exist only in workers:

```js
// worker.js, started with new Worker(new URL("./worker.js", import.meta.url), { type: "module" })
import { createVfs } from "defuss-vfs/browser";

await using vfs = await createVfs({ root: "notes" });
await vfs.writeFile("/today.txt", "persisted in OPFS");
postMessage(await vfs.readFile("/today.txt", "utf8"));
```

A bundler without the `node` condition resolves the internal `#host` import to `dist/host.browser.mjs`, so the bundle loads no Node built-ins. esbuild 0.28.2 with `platform: "browser"` does this. The mounted object follows the Node one, with these differences:

- `vfs.fs` has no `ReadStream`, `WriteStream` or `Utf8Stream`. `fs.createReadStream`, `fs.createWriteStream` and the FileHandle methods `createReadStream`, `createWriteStream` and `readLines` throw `ENOTSUP`. Stream with `handle.readableWebStream()`, `vfs.file(path).stream()` or `vfs.objects.getStream()`.
- Buffers come from the `buffer` package. VFS calls convert text in every Node encoding with Node's results, `base64url` included. The package's own `toString('base64url')` throws, and its own hex and UTF-8 conversions differ from Node's on invalid input.
- A mount runs as uid 0 and gid 0 with umask `022` unless its options say otherwise. `statfs` reports the origin's storage quota.
- An OPFS root on the main thread rejects with `UNSUPPORTED`; memory volumes work there. A second mount of the same root rejects with `EBUSY`. WebKit sessions without persistent storage, such as Playwright's default contexts, reject an OPFS root with `IO_ERROR`.

The declarations use the `node:fs` types for the Node API surface, so TypeScript projects install `@types/node`, browser projects included. The package lists it as an optional peer dependency from 24.10.1, the version the end-to-end consumer compiles against.

## Use defuss-rpc

With the example service running, execute this client from another process.

```js
import { getRpcClient, uploadComplete, download } from "defuss-rpc/client";

const baseUrl = "http://127.0.0.1:63921";
const { Vfs } = await getRpcClient({ baseUrl });
await Vfs.put("models/weights.bin", Uint8Array.of(0, 128, 255), { ifAbsent: true });
const bytes = await Vfs.get("models/weights.bin", { offset: 1, length: 2 });
const page = await Vfs.list({ prefix: "models/", limit: 100 });
console.log(bytes, page.objects, page.nextAfter);

await uploadComplete("vfs", new Blob(["binary payload"]), {
  baseUrl, originalFilename: "uploads/example.bin", compression: "none"
});
const output = await download("vfs", baseUrl, { downloadId: "uploads/example.bin" });
console.log(output.data);
```

An object key is a relative UTF-8 file path. `a/b` implies that `a` is a directory. `list` emits regular file entries in bytewise key order. It omits symlink entries and byte names that cannot be represented as UTF-8 and returns an exclusive `nextAfter` cursor. Each page has one consistent view. Concurrent mutations may change later pages. `put` returns the committed key, size, inode, modification time and opaque content revision. `get` returns a Uint8Array, including for empty files. An offset at or beyond EOF returns an empty result. `delete` returns false for an absent key.

A conditional write or delete compares the current content revision inside the publishing transaction. A stale or missing object rejects with `PRECONDITION_FAILED` (HTTP 412 in the service). A successful whole-object PUT returns a new revision, even for identical or empty bytes. Hard links share revisions. Renaming, reading and changing permissions preserve them. `ifAbsent: true` still implements exclusive creation.

```js
const { data, metadata } = await vfs.objects.getWithMetadata("audio/final.raw");
data[0] = 99;
const updated = await vfs.objects.put(metadata.key, data, { ifMatch: metadata.revision });
await vfs.objects.delete(updated.key, { ifMatch: updated.revision });
```

For streamed HTTP uploads, pass `headers: { "If-Match": JSON.stringify(revision) }` to `uploadComplete`, or use `"If-None-Match": "*"` for exclusive creation. The handler checks the condition when publishing the complete upload. Successful transfer responses carry the quoted snapshot revision in `ETag`. The defuss-rpc client exposes HTTP errors through `error.status` and `error.body`. Parse the JSON body for the VFS error code.

Use `objects.putStream(key, source)` to publish an iterable or Web stream atomically. With `objects.getStream(key)`, consume or cancel the returned stream to release its snapshot. The RPC upload and download endpoints use these primitives. The defuss-rpc upload protocol spools the upload and computes its SHA-256 before the VFS handler receives it. The client download helper assembles its result in memory. RPC handle reads support up to 8 MiB per call. Tokens expire after five minutes of inactivity, and each service admits up to 256 live tokens.

**Service boundary.** The example serves trusted local clients over defuss-rpc. Host and Origin checks constrain browser access. Local processes able to reach the service can operate on the mounted volume. The wire protocol is defuss-rpc. AWS S3 SDKs require a separate S3 HTTP protocol adapter.

[Design and backend selection](docs/DESIGN.md) · [Runtime compatibility and verification](docs/COMPATIBILITY.md) · [Node benchmark](docs/benchmark-node24.json) · [Bun benchmark](docs/benchmark-bun.json)


## Upgrading v0.1 volumes

Close v0.1.0 and back up its volume directory before mounting with v0.2.0 or later. During the first such mount, the engine validates the existing namespace and blob references, upgrades the header to format 2 and reuses the original blobs. Existing chunk sizes are preserved. To roll back to v0.1.0, restore the pre-upgrade backup.

[Release measurements](docs/V0.2.0.md) · [Changelog](CHANGELOG.md)
