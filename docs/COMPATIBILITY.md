# Compatibility and verification

The compatibility target is asynchronous file I/O on a case-sensitive POSIX volume. Tests use Linux x64 with Node.js 24.22.3, Node.js 26.13.1 and Bun 1.4.5. The VFS exposes all enumerable members of the tested `node:fs/promises` surfaces. The inventory test checks names. Behavioral tests make narrower, explicit claims.

| Surface | Verified behavior | Boundary |
| --- | --- | --- |
| Node promise and callback I/O | Encodings, raw byte names, file URLs, numeric descriptors, reads/writes, normal stream ranges, byte-buffer callbacks and FileHandle cursor movement | Virtual descriptors work inside their originating mount. Passing them to native fs, subprocesses, mmap, sendfile or other OS consumers is outside the contract. |
| Namespace | Recursive directories, rename, hard links, relative and absolute symlink resolution, 40-link limit, sparse extents, truncate, recursive removal, copy-on-write copy | Case-sensitive POSIX paths from virtual cwd `/`. Windows drive/UNC semantics, devices, FIFOs, Unix sockets, ACLs and external mounts are outside this volume format. |
| Stats and permissions | File kind predicates, bigint counters, link counts, explicit timestamps, ownership, rwx checks and umask | Inode/device numbers and block usage describe this volume. Automatic times use millisecond clock precision. Directory sizes use zero. Credentials are fixed for the mount. Memory statfs capacity estimates use host RAM. Kernel-specific privilege and mode behavior can differ. |
| Directory handles and glob | Node's async glob traversal adapted to the virtual namespace, globstar, braces, exclude, typed results and directory iteration | opendir currently snapshots the listing in memory. Ordering and visibility of concurrent changes can differ from native directory handles. |
| Watchers | Committed rename/change notification, iterator cancellation, mount-local watch, polling watchFile | Notifications describe VFS operations. Exact platform event counts, inode/path changes after rename, coalescing and persistent event-loop behavior can differ from inotify, FSEvents and Windows. |
| Bun file I/O | Lazy text, JSON, binary reads, slices, MIME inference, Response body consumption, local byte streams, writer flush, write overloads and the observed lazy-size cache behavior | BunFile and FileSink are user-space objects. Native Blob/BunFile brand checks, browser FormData file-part branding, host stdio descriptors and synchronous flush timing differ. A genuine materialized Blob is available via fs.openAsBlob. Bun's image convenience method returns a promise here. |
| Errors and options | Representative POSIX error codes, exclusive/dangling symlink behavior, abort handling and runtime differences in buffer Dirents and rmdir | Exact error messages, syscall labels, every invalid-argument combination, OS-special open flags, abort timing and undocumented runtime extensions have incomplete parity coverage. |
| Browsers (`defuss-vfs/browser`) | The packed consumer, bundled by esbuild, runs one flow on OPFS in a dedicated worker and repeats it after reopening. The flow covers promise, callback, handle, Bun, object and RPC calls, watchers, base64url, invalid hex and UTF-8, symlinks, cp, rm, glob, compact and `EBUSY` for a second mount. All 34 checks it shares with Node return the same values in the three engines and on Node 26.13.1. `test/host.test.ts` compares the browser host's encodings, callbackify, file URLs, paths, Dirent and Linux constant tables with Node's own modules. | Chromium 158, Firefox 159 and WebKit 27.2 under Playwright 1.65.0 on macOS, with persistent profiles. Node stream classes and `readLines` are unavailable (`ENOTSUP`). Credentials default to root. `statfs` reports the storage quota. WebKit rejects OPFS without persistent storage. |
| RPC | Actual schema discovery, typed byte round trips, prefix pagination, opaque handles, rename during an open lease, binary upload/download over loopback HTTP | Wire operations use values and lease tokens. Node callbacks, predicate functions, local stream classes and FileHandle identity are process-local. Transfer endpoints provide streaming. AWS S3 signing and wire compatibility are outside this protocol. |

Bun and Node disagree on some calls. For example, Bun 1.4.5 returns Buffers for buffer-encoded directory entries even with withFileTypes. Node returns Dirent objects containing Buffer names. Node 26 rejects recursive rmdir, while Node 24 and Bun accept it. Bun also caches the apparent size of a lazy file when size or exists is first observed. Open a fresh reference to reread the size after replacing a file. The local API follows these observed distinctions where covered.

For regular-file sources, default `cp` replaces a destination symlink on all three tested runtimes. When the destination is an existing hard-linked regular file, Node replaces the destination inode and Bun's default fast path overwrites it. Bun's `filter`, `dereference` and other options can select its alternate copy path. Direct `copyFile` retains its own destination semantics. Recursive `mkdir` on a final dangling symlink returns `ENOENT` on both Node versions and `EEXIST` on Bun, leaving the target absent.

[Node.js 24 filesystem reference](https://nodejs.org/docs/latest-v24.x/api/fs.html) · [Node.js 26 filesystem reference](https://nodejs.org/docs/latest-v26.x/api/fs.html) · [Bun file I/O reference](https://bun.com/docs/runtime/file-io)

## Reproduce

```sh
npm ci
npm run check
npm test
npm run test:bun
make e2e
npm run bench
npm run bench:workloads
```

The four tests whose oracle is the host's native filesystem with Linux semantics run on Linux only and report as skipped on other hosts, because macOS returns `EPERM` for `unlink` on a directory, returns `ELOOP` for a chain of 32 symlinks and rejects invalid UTF-8 names. The browser host's constant tables hold Linux values, so their comparison in `test/host.test.ts` also runs on Linux only. Set OTHER_RUNTIME to the other runtime's executable when running tests to add the cross-runtime on-disk reopen check. The default crash test uses child processes running the current executable. Every temporary native volume is created below the OS temp directory.

`make e2e` packs the tarball, installs it in a clean consumer and runs the consumer on Node and Bun. It then bundles the browser consumer and runs it in Chromium, Firefox and WebKit, writing `output/e2e-browser.json`. The first run needs `npx playwright install chromium firefox webkit`.

The tests compare the same operations against native fs/promises and the VFS. A fixed-seed trace checks results, byte contents and link counts after every one of 400 mutations. Separate tests exercise Bun's own Bun.file and Bun.write, user-space permission checks, concurrent append and exclusive creation, actual defuss-rpc traffic, interrupted input streams, snapshot reads during overwrite, a byte-storage fault, an uncertain metadata acknowledgment, and process death immediately before or after publication.

The included benchmarks are sequential in-process measurements of the native file-backed adapter with a warm page cache. Each JSON file contains operation sizes, sample counts, medians and p95. The figures exclude HTTP and cold-start time. Storage performance on another filesystem or host can differ substantially.

## Verified release run

The suite ran from the locked dependencies in Linux x64 containers (Debian bookworm) as uid 1000, with the other runtime set as OTHER_RUNTIME.

| Runtime | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Node.js 24.22.3 | 45 | 0 | 0 |
| Node.js 26.13.1 | 45 | 0 | 0 |
| Bun 1.4.5 | 46 | 0 | 0 |

The additional Bun test uses the host's actual Bun.file and Bun.write as its oracle. Each runtime reopened a file committed by the other runtime in the interop test. Strict TypeScript checking passed. The packed 0.3.0 tarball installed in a clean consumer, which type-checked against the published declarations, then ran on Node 26.13.1 and Bun 1.4.3 on macOS and in the three browsers above. Under Node it also loaded through `require`.

[Node 24 test output](test-node24.txt) · [Node 26 test output](test-node26.txt) · [Bun test output](test-bun.txt)


The v0.2 tests also compare native copy/link shapes, hold storage I/O at deterministic barriers, cancel reads during unlink and collection, race conditional writers across local and HTTP paths, and compare fragmented file contents against native files after every step of a seeded mutation trace. The upgrade fixture contains a closed volume created with the released v0.1.0 package. Its tests validate legacy aliases, unchanged physical blobs, conditional operations, compaction and reopen.
