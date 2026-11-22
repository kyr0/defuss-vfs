# Storage design

## Metadata engine selection

A filesystem rename can change two directory entries, replace a destination inode, change directory link counts and preserve open handles. These changes need one publication point. Metadata lookups use inode IDs and parent/name pairs. Search ranking and document history play no role in these operations.

| Inspected published package | Relevant contract | Role |
| --- | --- | --- |
| defuss-storage 0.4.1 | Flat names, positioned binary I/O, range reads, flush, exclusive creation, list and remove. The native adapter runs on Node and Bun. | Immutable file chunks. |
| defuss-dbsonl 0.9.0 | Copy-on-write B+tree, multi-key atomic batches, snapshots, compaction, native coordinator and directory synchronization. | Volume header, inode records and directory entries. Its coordinator also owns the exclusive service mount. |
| defuss-db 3.1.0 | Uses defuss-dbsonl 0.9.0 and adds collections, transactional document queries, ordered indexes, search and temporal history. | Optional consumer for an application-level searchable catalog. The core VFS has no document-query dependency. |
| defuss-rpc 3.0.0 | Plain object namespaces, DSON typed arrays, Fetch dispatcher and binary transfer handlers. | Loopback service example. |

The published metadata package is named `defuss-dbsonl`. Its repository URL retains the spelling `defuss-dbjsonl`. Versions above identify the actual registry tarballs inspected on 2026-11-22. The lockfile includes package integrity hashes. The engine decision follows the operations required and dependency graph. No comparative speed claim about defuss-db was used.

[Storage documentation](https://storage.defuss.org/en/) · [defuss-storage 0.4.1](https://registry.npmjs.org/defuss-storage/-/defuss-storage-0.4.1.tgz) · [defuss-dbsonl 0.9.0](https://registry.npmjs.org/defuss-dbsonl/-/defuss-dbsonl-0.9.0.tgz) · [defuss-db 3.1.0](https://registry.npmjs.org/defuss-db/-/defuss-db-3.1.0.tgz) · [defuss-rpc 3.0.0](https://registry.npmjs.org/defuss-rpc/-/defuss-rpc-3.0.0.tgz)

## Format 2

One dedicated storage namespace holds one mounted volume. The native backend coordinates using a kernel-backed lock, which the OS releases on process exit. All payload I/O uses the backend's real defuss-storage StorageAdapter. Host paths supplied as the mount root are administrative input. Virtual paths never select physical filenames.

| Record | Value |
| --- | --- |
| `volume` | Format version, volume UUID and immutable chunk size. Default 262,144 bytes. |
| `i:<ino>` | Inode kind, mode, uid/gid, link count, size, timestamps, file content revision and a sparse slot map. A slot is a single blob reference or an ordered list of disjoint logical ranges with blob names and byte offsets. Symlinks store their target bytes. |
| `d:<parent ino>:<name>` | Child inode ID. Names preserve arbitrary non-NUL POSIX filename bytes using a reversible internal byte-to-string encoding. |
| `vb-<volume uuid>-<uuid>` | One immutable binary chunk stored through defuss-storage. Gaps have no blob and read as zero. |

Paths resolve component by component. A symlink may change the directory against which the next `..` is interpreted. Absolute targets resolve at the virtual root. Descendants retain their parent inode IDs when an ancestor moves. Two hard links name one inode. An open descriptor pins its inode after the final unlink.

## Publication and recovery

1. Prepare inode and directory-entry changes privately. New or rewritten chunks receive fresh names.
2. Write and flush each new chunk, then synchronize its containing storage directory.
3. Publish the complete change set in one dbsonl batch.
4. Update the resident namespace and reference counts. Emit watcher events and reclaim newly unreferenced blobs.

An exception before publication preserves the previous namespace. A dbsonl `COMMIT_UNCERTAIN` fences the mount. Subsequent operations fail until close and reopen. Recovery uses the published database state to decide which chunks remain reachable. Startup checks the root, directory references and presence of referenced blobs before sweeping. Data chunks have no VFS checksum. Underlying media silently changing a payload of the same length is outside the verification model.

Regular copyFile shares immutable chunks between distinct inodes. A subsequent write replaces only affected chunks. Shrinking a file clips its logical extents, so old bytes cannot reappear after extension. Range reads ask the adapter for the intersecting bytes. RPC streamed GET pins a version while the client consumes it. Streamed PUT pins staged chunks while waiting for input, then publishes one inode update. Producers can themselves read the mount between yields.

Direct buffered file writes, namespace mutations and remote object PUTs use serialized transactions. Node writeFile with iterable input follows a sequence of handle writes. Its prefix can be visible if the producer fails. Use objects.putStream for atomic whole-object publication. Recursive cp and temporary-directory disposal similarly consist of several public operations.

## Scaling and operations

The mount holds the namespace and sparse chunk descriptors in memory. Startup scans metadata and lists the storage namespace. A single writer queue serializes metadata publication and appends. Object and namespace lookups inspect the committed in-memory view. Ranged object reads, path reads and handle reads pin immutable blobs before yielding to I/O. Snapshot streams pin their revision until completion, cancellation or unmount. The volume drains admitted reads before releasing its mount lock. Operations on one handle preserve cursor order. Opening a new descriptor registers inode ownership on the writer queue. Filesystem reads publish relatime in memory and queue conditional persistence. Multiple clients operate through the service process. Independent processes may open different volume directories.

A full sequential slot uses one blob. Partial overwrites replace the intersecting 16 KiB pages, capped at the configured chunk size. Only the untouched boundary bytes are read. The unaffected portions keep their previous blob references. Logical extents are disjoint, so each byte has one source. Each fragmented slot reads at most four extents concurrently per request. A slice can keep a larger physical blob alive until its final reference disappears. File data is streamed or read by range. The sparse block map for one inode is serialized in each metadata change, so workloads with millions of chunks per file need a paged extent index. Large directory removals are subject to the dbsonl atomic-batch operation and byte limits. Failure preserves the namespace. Prefix listing sorts entries per visited directory and prunes unrelated subtrees.

close drains admitted operations and releases the mount. compact rewrites the metadata generation and collects retired generations. collect sweeps unreferenced VFS payloads. For a consistent backup, close the mount and copy its entire directory, including dotfiles and database files. Runtime crash tests cover process termination on Linux. Machine power loss, disk-controller cache policies and network filesystems require separate qualification.


## Revisions and migration

Opaque per-file revision strings identify content publications. All path, handle, Bun, object and RPC mutations of an inode use the same token. A successful PUT with unchanged bytes still publishes a fresh revision. The metadata batch persists the token and byte layout together. Snapshots pair their bytes with this captured inode. A hard link shares a token. A new inode receives a new token even if a deleted inode number is reused after reopening.

A format-1 header is upgraded after validating the namespace and referenced blob names. Legacy file rows derive their initial token from the volume UUID, inode and dbsonl row revision. The next inode update persists the token. Migration retains full-size sequential blobs, and later writes can introduce fragmented slots. A v0.1 reader refuses the new header.
