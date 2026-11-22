// VERIFIED: Browser host: OPFS workers and pages have no Node built-ins. package.json#imports maps #host here for every runtime
// without the `node` condition (bundlers targeting browsers, Deno). Values follow Linux, the semantics the VFS emulates.
import { Buffer as BufferPolyfill } from 'buffer/index.js';
import EventEmitterPolyfill from 'events/events.js';
import posixPolyfill from 'path-browserify';
import type { Dirent, ReadStream, Stats, StatFsOptions, Utf8Stream, WriteStream } from 'node:fs';
import type { PlatformPath } from 'node:path';
import type { createInterface as readline } from 'node:readline';
import type { callbackify as nodeCallbackify } from 'node:util';

// The polyfills implement Node's Buffer, EventEmitter and path.posix APIs; their own typings are narrower.
export const Buffer = BufferPolyfill as unknown as BufferConstructor;
export const EventEmitter =
  EventEmitterPolyfill as unknown as typeof import('node:events').EventEmitter;
export const posix = posixPolyfill as unknown as PlatformPath;
// VERIFIED (test/host.test.ts): buffer 6.0.3 differs from Node in three encodings, so text conversions route around it there. It has no
// base64url; its base64 decoder already accepts the URL-safe alphabet without padding. Its hex decoder reads a
// half-valid pair such as "aG" as 0x0a, where Node stops at the first pair that is not hex. Its UTF-8 decoder
// replaces a truncated sequence byte by byte, where Node and TextDecoder replace the maximal invalid subpart once.
// Encoding names are case-insensitive, as in Node.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
export const encode = (text: string, encoding: BufferEncoding = 'utf8'): Buffer => {
  const name = encoding.toLowerCase();
  if (name === 'hex') return Buffer.from(/^(?:[0-9a-fA-F]{2})*/.exec(text)![0], 'hex');
  return Buffer.from(text, name === 'base64url' ? 'base64' : encoding);
};
export const decode = (bytes: Buffer, encoding: BufferEncoding = 'utf8'): string => {
  const name = encoding.toLowerCase();
  if (name === 'base64url')
    return bytes.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  if (name === 'utf8' || name === 'utf-8') return utf8.decode(bytes);
  return bytes.toString(encoding);
};
/** node:fs constants as Node.js 24.22.3 reports them on Linux x64. */
export const constants = {
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
  UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4,
  UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7, S_IFMT: 61440, S_IFREG: 32768,
  S_IFDIR: 16384, S_IFCHR: 8192, S_IFBLK: 24576, S_IFIFO: 4096, S_IFLNK: 40960, S_IFSOCK: 49152,
  O_CREAT: 64, O_EXCL: 128, UV_FS_O_FILEMAP: 0, UV_FS_O_TEMPORARY: 0, UV_FS_O_SHORT_LIVED: 0,
  UV_FS_O_SEQUENTIAL: 0, UV_FS_O_RANDOM: 0, O_NOCTTY: 256, O_TRUNC: 512, O_APPEND: 1024,
  O_DIRECTORY: 65536, O_NOATIME: 262144, O_NOFOLLOW: 131072, O_SYNC: 1052672, O_DSYNC: 4096,
  O_DIRECT: 16384, O_NONBLOCK: 2048, S_IRWXU: 448, S_IRUSR: 256, S_IWUSR: 128, S_IXUSR: 64,
  S_IRWXG: 56, S_IRGRP: 32, S_IWGRP: 16, S_IXGRP: 8, S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2,
  S_IXOTH: 1, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4,
  COPYFILE_FICLONE_FORCE: 4,
} as unknown as typeof import('node:fs').constants;
/** os.constants.errno as Node.js 24.22.3 reports it on Linux x64. */
export const errnoNumbers: Record<string, number | undefined> = {
  E2BIG: 7, EACCES: 13, EADDRINUSE: 98, EADDRNOTAVAIL: 99, EAFNOSUPPORT: 97, EAGAIN: 11,
  EALREADY: 114, EBADF: 9, EBADMSG: 74, EBUSY: 16, ECANCELED: 125, ECHILD: 10, ECONNABORTED: 103,
  ECONNREFUSED: 111, ECONNRESET: 104, EDEADLK: 35, EDESTADDRREQ: 89, EDOM: 33, EDQUOT: 122,
  EEXIST: 17, EFAULT: 14, EFBIG: 27, EHOSTUNREACH: 113, EIDRM: 43, EILSEQ: 84, EINPROGRESS: 115,
  EINTR: 4, EINVAL: 22, EIO: 5, EISCONN: 106, EISDIR: 21, ELOOP: 40, EMFILE: 24, EMLINK: 31,
  EMSGSIZE: 90, EMULTIHOP: 72, ENAMETOOLONG: 36, ENETDOWN: 100, ENETRESET: 102, ENETUNREACH: 101,
  ENFILE: 23, ENOBUFS: 105, ENODATA: 61, ENODEV: 19, ENOENT: 2, ENOEXEC: 8, ENOLCK: 37,
  ENOLINK: 67, ENOMEM: 12, ENOMSG: 42, ENOPROTOOPT: 92, ENOSPC: 28, ENOSR: 63, ENOSTR: 60,
  ENOSYS: 38, ENOTCONN: 107, ENOTDIR: 20, ENOTEMPTY: 39, ENOTSOCK: 88, ENOTSUP: 95, ENOTTY: 25,
  ENXIO: 6, EOPNOTSUPP: 95, EOVERFLOW: 75, EPERM: 1, EPIPE: 32, EPROTO: 71, EPROTONOSUPPORT: 93,
  EPROTOTYPE: 91, ERANGE: 34, EROFS: 30, ESPIPE: 29, ESRCH: 3, ESTALE: 116, ETIME: 62,
  ETIMEDOUT: 110, ETXTBSY: 26, EWOULDBLOCK: 11, EXDEV: 18,
};
export const NativeStats: typeof Stats | undefined = undefined;
/** The fields and predicates of Node's Dirent, for directory entries outside Node. */
class BrowserDirent<Name extends string | Buffer> {
  name: Name;
  parentPath: string;
  #type: number | undefined;
  constructor(name: Name, type: number | undefined, parentPath: string) {
    this.name = name;
    this.parentPath = parentPath;
    this.#type = type;
  }
  isFile(): boolean {
    return this.#type === 1;
  }
  isDirectory(): boolean {
    return this.#type === 2;
  }
  isSymbolicLink(): boolean {
    return this.#type === 3;
  }
  isFIFO(): boolean {
    return this.#type === 4;
  }
  isSocket(): boolean {
    return this.#type === 5;
  }
  isCharacterDevice(): boolean {
    return this.#type === 6;
  }
  isBlockDevice(): boolean {
    return this.#type === 7;
  }
}
export const DirentBase = BrowserDirent as unknown as new <Name extends string | Buffer>(
  name: Name,
  type: number | undefined,
  parentPath: string,
) => Dirent<Name>;
export const streams:
  | {
      ReadStream: typeof ReadStream;
      WriteStream: typeof WriteStream;
      Utf8Stream: typeof Utf8Stream | undefined;
    }
  | undefined = undefined;
export const createInterface: typeof readline | undefined = undefined;
export const runtime = { bun: false, rejectsRecursiveRmdir: true };
/** A browser mount runs as root with umask 022 unless its options name other credentials. */
export function credentials(): {
  uid: number;
  gid: number;
  groups: number[] | undefined;
  umask: number;
} {
  return { uid: 0, gid: 0, groups: undefined, umask: 0o022 };
}
export function fileURLToPath(url: URL): string {
  if (url.protocol !== 'file:')
    throw Object.assign(new TypeError('The URL must be of scheme file'), {
      code: 'ERR_INVALID_URL_SCHEME',
    });
  if (url.hostname)
    throw Object.assign(new TypeError('File URL host must be "localhost" or empty'), {
      code: 'ERR_INVALID_FILE_URL_HOST',
    });
  if (/%2f/i.test(url.pathname))
    throw Object.assign(new TypeError('File URL path must not include encoded / characters'), {
      code: 'ERR_INVALID_FILE_URL_PATH',
    });
  return decodeURIComponent(url.pathname);
}
/** util.callbackify: the last argument receives (error, value); a falsy rejection becomes an Error with reason. */
export const callbackify = ((fn: (...args: unknown[]) => Promise<unknown>) =>
  function (this: unknown, ...args: unknown[]) {
    const cb = args.pop() as (error: unknown, value?: unknown) => void;
    if (typeof cb !== 'function')
      throw Object.assign(
        new TypeError('The "last argument" argument must be of type function'),
        { code: 'ERR_INVALID_ARG_TYPE' },
      );
    fn.apply(this, args).then(
      (value) => queueMicrotask(() => cb(null, value)),
      (reason: unknown) =>
        queueMicrotask(() =>
          cb(
            reason ||
              Object.assign(new Error('Promise was rejected with falsy value'), {
                code: 'ERR_FALSY_VALUE_REJECTION',
                reason,
              }),
          ),
        ),
    );
  }) as unknown as typeof nodeCallbackify;
export const statfsRoot: ((root: string, o?: StatFsOptions) => Promise<object>) | undefined =
  undefined;
/** Origin storage quota and usage where the StorageManager API exists, else zero. */
export async function capacity(): Promise<{ total: number; free: number }> {
  const storage = (
    globalThis as {
      navigator?: { storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> } };
    }
  ).navigator?.storage;
  const { quota = 0, usage = 0 } = (await storage?.estimate?.()) ?? {};
  return { total: quota, free: Math.max(0, quota - usage) };
}
