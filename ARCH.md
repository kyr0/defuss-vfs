# Architecture: defuss-vfs

defuss-vfs mounts one POSIX namespace per volume and exposes it as one JavaScript object with Node, Bun, object and RPC entry points. It runs on Node.js and Bun (`defuss-vfs`) and in browsers on OPFS (`defuss-vfs/browser`). It is a library: it opens no port, and the loopback service in `examples/` is a separate consumer of it. The storage format, publication protocol and scaling limits are specified in [docs/DESIGN.md](docs/DESIGN.md); this page covers how the code is organized and run.

## Why this design

Every entry point shares one engine. Path calls, descriptor calls, Bun file references, object calls and RPC calls all mutate inodes through the same transaction type. A rename, a conditional PUT and an fd write therefore publish through the same atomic metadata batch and the same content revision. The test suite compares these paths against each other and against native `node:fs/promises`.

Both platforms share the whole engine. Every Node built-in and Node global the core needs comes through one internal import, `#host`. `package.json#imports` resolves it per platform: the `node` condition (Node.js and Bun) selects `host.node.ts`, which re-exports the runtime's own `Buffer`, `EventEmitter`, `fs` classes and `path.posix`. Every other environment selects `host.browser.ts`. There the `buffer`, `events` and `path-browserify` packages supply the same APIs, and tables copied from Node.js 24.22.3 on Linux x64 supply the `fs` constants and errno numbers. The two entries differ only in how a `root` opens: `index.ts` opens a native directory through `defuss-dbsonl/server`, `browser.ts` an OPFS namespace through `defuss-storage/opfs` under Web Locks. A plausible alternative is one platform switch inside each module. It would scatter platform checks through the core and pull Node built-ins into browser bundles. With `#host`, the Node host's types define the contract, and `test/types.ts` fails to compile when the browser host's exports stop matching it.

The sources are TypeScript restricted to erasable syntax (`erasableSyntaxOnly`). Node.js 24.22.3, Node.js 26.13.1 and Bun 1.4.3 run them directly with `--conditions=vfs-source`, which maps `#host` to `src/host.node.ts`. Tests, the example and the benchmarks therefore execute the same files that `tsc` checks, without a build step. The published package ships pkgroll output in `dist/` instead of the sources, because Node.js refuses to strip types from files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). pkgroll bundles both entries and the example service as ES modules and CommonJS with declarations. The shared core lands in one chunk, and the two host modules stay separate files, so `#host` resolves at load time.

## How it works

```mermaid
flowchart LR
  node["index.ts createVfs (Node.js, Bun)"] --> mount["vfs.ts mountVfs"]
  browser["browser.ts createVfs (OPFS)"] --> mount
  mount --> ns["namespace.ts fs/promises"]
  mount --> cb["callbacks.ts fs callbacks and streams"]
  mount --> bun["bun.ts Bun file and write"]
  mount --> obj["rpc.ts objects and RPC facade"]
  mount --> os["object-streams.ts putStream and getStream"]
  ns --> io["io.ts descriptors"]
  cb --> io
  bun --> io
  ns --> glob["glob.ts walker"]
  io --> engine["engine.ts Volume and Change"]
  ns --> engine
  obj --> engine
  os --> engine
  engine --> db[("defuss-dbsonl metadata")]
  engine --> blobs[("defuss-storage chunks")]
  engine -.-> host{{"#host: host.node.ts or host.browser.ts"}}
```

- `engine.ts` holds the mounted volume. `Volume.run` serializes mutations on one queue. Each mutation stages inode and directory-entry edits in a `Change`, writes new chunks, synchronizes the storage directory and publishes one dbsonl batch, then updates the resident maps and emits watch events. `Volume.inspect` serves reads from the committed in-memory view, and `pin`/`unpin` keep the chunks a read uses alive until it finishes.
- `posix.ts` converts paths, flags, modes, timestamps and errors to Node's conventions, and `extents.ts` maps file offsets to chunk ranges.
- `io.ts` implements descriptors. Operations on one handle run in submission order, which keeps cursor, write and close order.
- `types.ts` is the public type contract. `index.ts` returns it as `Vfs` and `browser.ts` as `BrowserVfs`, which omits Node's stream classes. `dist/index.d.mts`, `dist/browser.d.mts` and their `.d.cts` twins publish them.
- `host.node.ts` and `host.browser.ts` hold everything platform-specific: buffers, events, paths, fs constants, errno numbers, credentials, capacity for `statfs`, and the Node stream and readline classes, which are absent in browsers.

## Operations

- **Configuration and policy:** `createVfs(options)` takes `root` or `backend`, `chunkSize` (512 bytes to 16 MiB, default 256 KiB, fixed per volume) and the mount credentials `uid`, `gid`, `groups` and `umask`. An out-of-range `chunkSize` throws a `RangeError`. Mounting then checks the volume header and every inode record: a format or chunk size that does not match fails with `EINVAL`, and a damaged record with `EIO`.
- **Deployment and scaling:** `npm pack` runs `npm run build` and packs `dist/`, `docs/` and `README.md`. On servers the package requires Node.js 24.15.0 or later. In browsers an OPFS root needs a dedicated worker on a secure origin with persistent storage; memory volumes run anywhere. A second mount of the same volume fails with `EBUSY`. The namespace and chunk maps stay in memory, so memory grows with the number of inodes and chunks.
- **Reliability and SRE:** A failure before publication leaves the previous namespace visible and removes the staged chunks. A `COMMIT_UNCERTAIN` acknowledgment fences the mount until it is reopened, and the next mount recovers from the published metadata. `close()` drains admitted operations before it releases the mount lock.
- **Observability:** The library writes no logs; operations report failures as errors carrying POSIX codes. The example service logs one ISO-8601 line per lifecycle event to stdout and failures to stderr; `make start` writes them to `var/log/vfs.stdout` and `var/log/vfs.stderr`.

## Security and privacy

Virtual paths never select physical filenames: chunks are named by the volume UUID and a random UUID. Permission checks run in user space with the credentials fixed at mount time, so they constrain callers of one mount and are no OS security boundary. The RPC facade exposes data and opaque handle tokens only: at most 256 live tokens, five minutes of inactivity before expiry and 8 MiB per handle read. In browsers, OPFS data is private to its origin but readable by any script of that origin, and the mount lock is a Web Lock that only cooperating code honors. The example service binds `127.0.0.1` and rejects requests whose Host or Origin header names another host; any local process can still reach it. The package handles no secrets.

No personal data is processed by the library itself. It stores the bytes and names its callers write, unencrypted, in the backend they choose; retention and the legal basis for any personal data in them belong to the application.
