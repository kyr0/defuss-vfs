// VERIFIED: the public contract of a mount. index.ts returns Vfs and browser.ts BrowserVfs; the implementation modules
// type their own internals.
import type * as F from 'node:fs';
import type * as P from 'node:fs/promises';
import type { Backend } from 'defuss-dbsonl';

export interface MountOptions {
  /**
   * Node.js and Bun: a dedicated native directory. Browsers: an OPFS namespace, opened from a dedicated worker.
   * Omit both root and backend for a fresh in-memory volume.
   */
  root?: string;
  backend?: Backend;
  /** Immutable volume format parameter. Default 256 KiB. */
  chunkSize?: number;
  uid?: number;
  gid?: number;
  groups?: number[];
  umask?: number;
}
type PromiseFS = Pick<
  typeof P,
  | 'access'
  | 'appendFile'
  | 'chmod'
  | 'chown'
  | 'constants'
  | 'copyFile'
  | 'cp'
  | 'glob'
  | 'lchmod'
  | 'lchown'
  | 'link'
  | 'lstat'
  | 'lutimes'
  | 'mkdir'
  | 'mkdtemp'
  | 'mkdtempDisposable'
  | 'open'
  | 'opendir'
  | 'readFile'
  | 'readdir'
  | 'readlink'
  | 'realpath'
  | 'rename'
  | 'rm'
  | 'rmdir'
  | 'stat'
  | 'statfs'
  | 'symlink'
  | 'truncate'
  | 'unlink'
  | 'utimes'
  | 'watch'
  | 'writeFile'
>;
type BunFdOperations = {
  exists(p: F.PathLike): Promise<boolean>;
  close(fd: number): Promise<void>;
  fsync(fd: number): Promise<void>;
  fdatasync(fd: number): Promise<void>;
  fstat(fd: number, o?: { bigint?: false }): Promise<F.Stats>;
  fstat(fd: number, o: { bigint: true }): Promise<F.BigIntStats>;
  ftruncate(fd: number, length?: number): Promise<void>;
  fchmod(fd: number, mode: F.Mode): Promise<void>;
  fchown(fd: number, uid: number, gid: number): Promise<void>;
  futimes(fd: number, atime: F.TimeLike, mtime: F.TimeLike): Promise<void>;
  read(
    fd: number,
    buffer: ArrayBufferView,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<number>;
  write(
    fd: number,
    buffer: ArrayBufferView,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<number>;
  write(
    fd: number,
    text: string,
    position?: number | null,
    encoding?: BufferEncoding,
  ): Promise<number>;
  readv<T extends ArrayBufferView[]>(
    fd: number,
    buffers: T,
    position?: number | null,
  ): Promise<{ bytesRead: number; buffers: T }>;
  writev<T extends ArrayBufferView[]>(
    fd: number,
    buffers: T,
    position?: number | null,
  ): Promise<{ bytesWritten: number; buffers: T }>;
};
type RuntimePromises = PromiseFS &
  (typeof globalThis extends { Bun: unknown } ? BunFdOperations : {});
type CallbackFS = Pick<
  typeof F,
  | (keyof PromiseFS & keyof typeof F)
  | 'close'
  | 'createReadStream'
  | 'createWriteStream'
  | 'ReadStream'
  | 'WriteStream'
  | 'Stats'
  | 'Dirent'
  | 'exists'
  | 'fchmod'
  | 'fchown'
  | 'fdatasync'
  | 'fstat'
  | 'fsync'
  | 'ftruncate'
  | 'futimes'
  | 'openAsBlob'
  | 'read'
  | 'readv'
  | 'unwatchFile'
  | 'Utf8Stream'
  | 'watchFile'
  | 'write'
  | 'writev'
> & { promises: RuntimePromises };

export interface FileSink {
  write(data: string | ArrayBuffer | ArrayBufferView): number;
  flush(): Promise<number>;
  end(error?: Error): Promise<number>;
  start(options?: { highWaterMark?: number }): void;
  ref(): void;
  unref(): void;
}
type Destination = F.PathLike | number | VirtualBunFile;
type BunInput =
  | string
  | ArrayBufferLike
  | ArrayBufferView
  | Blob
  | Response
  | Request
  | VirtualBunFile;
type BunWriteOptions = { createPath?: boolean; mode?: number };
export interface VirtualBunFile {
  readonly type: string;
  readonly name: string | undefined;
  readonly size: number;
  readonly lastModified: number;
  slice(start?: number, end?: number, type?: string): VirtualBunFile;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array<ArrayBuffer>>;
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
  formData(): Promise<FormData>;
  image(...args: unknown[]): Promise<unknown>;
  exists(): Promise<boolean>;
  stat(): Promise<F.Stats>;
  stream(chunkSize?: number): ReadableStream<Uint8Array>;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
  writer(options?: BunWriteOptions & { highWaterMark?: number }): FileSink;
  delete(): Promise<void>;
  unlink(): Promise<void>;
  write(data: BunInput, options?: BunWriteOptions): Promise<number>;
}
export interface BunIO {
  file(path: F.PathLike | number, options?: { type?: string }): VirtualBunFile;
  write(
    destination: Destination,
    data: BunInput,
    options?: BunWriteOptions,
  ): Promise<number>;
}
export type ObjectHead = {
  key: string;
  size: number;
  mtimeMs: number;
  ino: number;
  revision: string;
};
export type WriteCondition =
  | { ifMatch: string; ifAbsent?: never }
  | { ifAbsent?: boolean; ifMatch?: never };
export type ObjectPage = { objects: ObjectHead[]; nextAfter: string | null };
type ObjectMethods = {
  put(
    key: string,
    data: string | ArrayBufferView,
    options?: WriteCondition,
  ): Promise<ObjectHead>;
  get(
    key: string,
    options?: { offset?: number; length?: number },
  ): Promise<Uint8Array>;
  getWithMetadata(
    key: string,
    options?: { offset?: number; length?: number },
  ): Promise<{ metadata: ObjectHead; data: Uint8Array }>;
  head(key: string): Promise<ObjectHead>;
  list(options?: {
    prefix?: string;
    /** Exclusive cursor: pass the previous page's nextAfter, null included. */
    after?: string | null;
    limit?: number;
  }): Promise<ObjectPage>;
  delete(key: string, options?: { ifMatch?: string }): Promise<boolean>;
};
export type ObjectAPI = ObjectMethods & {
  putStream(
    key: string,
    source:
      | Iterable<ArrayBufferView | string>
      | AsyncIterable<ArrayBufferView | string>
      | ReadableStream<Uint8Array>,
    options?: WriteCondition & { signal?: AbortSignal },
  ): Promise<ObjectHead>;
  getStream(
    key: string,
  ): Promise<{ metadata: ObjectHead; stream: ReadableStream<Uint8Array> }>;
};
type EntryType = 'file' | 'directory' | 'symlink';
type EntryDTO = {
  name: string | Uint8Array;
  parentPath: string;
  type: EntryType;
};
type StatDTO<T extends number | bigint = number> = {
  type: EntryType;
  dev: T;
  ino: T;
  mode: T;
  nlink: T;
  uid: T;
  gid: T;
  rdev: T;
  size: T;
  blksize: T;
  blocks: T;
  atimeMs: T;
  mtimeMs: T;
  ctimeMs: T;
  birthtimeMs: T;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
};
type RemoteStat = {
  (p: string, o?: { bigint?: false }): Promise<StatDTO>;
  (p: string, o: { bigint: true }): Promise<StatDTO<bigint>>;
};
export type RpcAPI = ObjectMethods &
  Pick<
    PromiseFS,
    | 'access'
    | 'copyFile'
    | 'mkdir'
    | 'mkdtemp'
    | 'realpath'
    | 'rename'
    | 'link'
    | 'symlink'
    | 'readlink'
    | 'unlink'
    | 'rm'
    | 'rmdir'
    | 'chmod'
    | 'chown'
    | 'lchown'
    | 'lutimes'
    | 'utimes'
    | 'truncate'
    | 'statfs'
  > & {
    cp(
      from: string,
      to: string,
      o?: Omit<F.CopyOptions, 'filter'>,
    ): Promise<void>;
    readFile(p: string, o?: { encoding?: null } | null): Promise<Uint8Array>;
    readFile(
      p: string,
      o: BufferEncoding | { encoding: BufferEncoding },
    ): Promise<string>;
    writeFile(
      p: string,
      data: string | Uint8Array,
      o?:
        | BufferEncoding
        | { encoding?: BufferEncoding; flag?: string; mode?: F.Mode },
    ): Promise<void>;
    appendFile(
      p: string,
      data: string | Uint8Array,
      o?:
        | BufferEncoding
        | { encoding?: BufferEncoding; flag?: string; mode?: F.Mode },
    ): Promise<void>;
    stat: RemoteStat;
    lstat: RemoteStat;
    fstat: RemoteStat;
    readdir(
      p: string,
      o?: { encoding?: 'utf8'; recursive?: boolean; withFileTypes?: false },
    ): Promise<string[]>;
    readdir(
      p: string,
      o: { encoding?: 'utf8'; recursive?: boolean; withFileTypes: true },
    ): Promise<EntryDTO[]>;
    readdir(
      p: string,
      o: { encoding: 'buffer'; recursive?: boolean },
    ): Promise<Uint8Array[]>;
    glob(
      pattern: string | string[],
      o?: { cwd?: string; exclude?: string[]; withFileTypes?: false },
    ): AsyncGenerator<string>;
    glob(
      pattern: string | string[],
      o: { cwd?: string; exclude?: string[]; withFileTypes: true },
    ): AsyncGenerator<EntryDTO>;
    watch(
      path: string,
      o?: { recursive?: boolean; encoding?: BufferEncoding },
    ): AsyncGenerator<{ eventType: string; filename: string }>;
    open(path: string, flags?: string | number, mode?: F.Mode): Promise<string>;
    close(token: string): Promise<void>;
    read(
      token: string,
      length: number,
      position?: number | null,
    ): Promise<Uint8Array>;
    write(
      token: string,
      bytes: ArrayBufferView,
      position?: number | null,
    ): Promise<number>;
    ftruncate(token: string, length?: number): Promise<void>;
    fsync(token: string): Promise<void>;
  };
export type Vfs = PromiseFS &
  BunIO & {
    readonly fs: CallbackFS;
    readonly promises: RuntimePromises;
    readonly bun: BunIO;
    readonly rpc: RpcAPI;
    readonly objects: ObjectAPI;
    collect(): Promise<number>;
    compact(): Promise<{
      revision: number;
      beforeBytes: number;
      afterBytes: number;
    }>;
    close(): Promise<void>;
    [Symbol.asyncDispose](): Promise<void>;
  };
/** Node's stream classes; browsers have none, so createReadStream and createWriteStream reject them with ENOTSUP. */
type NodeStreamMembers =
  | 'createReadStream'
  | 'createWriteStream'
  | 'ReadStream'
  | 'WriteStream'
  | 'Utf8Stream';
/**
 * The mount the browser entry returns: Vfs without Node's stream classes. FileHandle.createReadStream,
 * createWriteStream and readLines throw ENOTSUP there; readableWebStream, file().stream() and objects.getStream
 * stream instead.
 */
export type BrowserVfs = Omit<Vfs, 'fs'> & {
  readonly fs: Omit<CallbackFS, NodeStreamMembers>;
};
