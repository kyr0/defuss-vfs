// VERIFIED: Node's conventions at the API boundary: paths, flags, modes, timestamps, errno errors, Stats and Dirent. Paths stay
// byte strings (one latin1 code unit per byte) inside the engine, so names that are not UTF-8 round-trip as on Linux.
import {
  Buffer,
  constants as C,
  decode,
  DirentBase,
  encode,
  errnoNumbers,
  fileURLToPath,
  NativeStats,
} from '#host';
import { parts } from './extents.ts';
import type { Inode } from './engine.ts';

export { C };
const descriptions = {
  ENOENT: 'no such file or directory',
  EEXIST: 'file already exists',
  ENOTDIR: 'not a directory',
  EISDIR: 'illegal operation on a directory',
  ENOTEMPTY: 'directory not empty',
  EBUSY: 'resource busy or locked',
  EBADF: 'bad file descriptor',
  ELOOP: 'too many symbolic links encountered',
  EINVAL: 'invalid argument',
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  EIO: 'input/output error',
  ENOSYS: 'function not implemented',
  ENAMETOOLONG: 'name too long',
  ENOSPC: 'no space left on device',
  ENOTSUP: 'operation not supported',
};
export type Code = keyof typeof descriptions;
export type Encoding = BufferEncoding | 'buffer';
export interface ErrnoError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path?: string;
  dest?: string;
}
/** Options shared by the Node-style entry points; each call reads the fields it documents. */
export interface Options {
  encoding?: Encoding | null;
  flag?: string | number;
  mode?: unknown;
  signal?: AbortSignal | null;
  recursive?: boolean;
  force?: boolean;
  withFileTypes?: boolean;
  bigint?: boolean;
  throwIfNoEntry?: boolean;
  maxQueue?: number;
  overflow?: string;
}

/** The `code` of a thrown value, or undefined when it carries none. */
export function codeOf(e: unknown): unknown {
  return typeof e === 'object' && e !== null
    ? (e as { code?: unknown }).code
    : undefined;
}
export function errno(
  code: Code,
  syscall: string,
  path?: string,
  dest?: string,
  cause?: unknown,
): ErrnoError {
  const p = path === undefined ? '' : ", '" + path + "'";
  const d = dest === undefined ? '' : " -> '" + dest + "'";
  const e = new Error(
    code + ': ' + descriptions[code] + ', ' + syscall + p + d,
    { cause },
  ) as ErrnoError;
  Object.assign(e, { code, errno: -(errnoNumbers[code] ?? 1), syscall });
  if (path !== undefined) e.path = path;
  if (dest !== undefined) e.dest = dest;
  return e;
}
export function invalid(
  message: string,
  code = 'ERR_INVALID_ARG_TYPE',
): TypeError & { code: string } {
  return Object.assign(new TypeError(message), { code });
}
export function integer(
  value: unknown,
  name: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  )
    throw Object.assign(new RangeError(name + ' is out of range'), {
      code: 'ERR_OUT_OF_RANGE',
    });
  return value;
}
// Latin-1 here is a reversible one-code-unit-per-byte internal key representation.
export function rawPath(value: unknown): string {
  if (value instanceof URL) value = fileURLToPath(value);
  if (typeof value === 'string') value = Buffer.from(value);
  if (!(value instanceof Uint8Array))
    throw invalid('path must be a string, Buffer or file URL');
  if (value.includes(0))
    throw invalid('path contains a null byte', 'ERR_INVALID_ARG_VALUE');
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
    'latin1',
  );
}
export function fromRaw(s: string, enc: 'buffer'): Buffer;
export function fromRaw(s: string, enc?: BufferEncoding | null): string;
export function fromRaw(s: string, enc?: Encoding | null): string | Buffer;
export function fromRaw(
  s: string,
  enc: Encoding | null = 'utf8',
): string | Buffer {
  return enc === 'buffer'
    ? Buffer.from(s, 'latin1')
    : decode(Buffer.from(s, 'latin1'), enc || 'utf8');
}
export const opt = (o: unknown): Options =>
  typeof o === 'string' ? { encoding: o as Encoding } : ((o ?? {}) as Options);
export function mode(value: unknown, fallback: number): number;
export function mode(value: unknown): number | undefined;
export function mode(value: unknown, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && /^[0-7]+$/.test(value))
    value = parseInt(value, 8);
  return integer(value, 'mode', 0xffffffff) & 0o7777;
}
export function timeMs(t: unknown): number {
  if (t instanceof Date && Number.isFinite(+t)) return +t;
  if (
    (typeof t === 'number' || (typeof t === 'string' && t.trim())) &&
    Number.isFinite(+t)
  )
    return +t < 0 ? Date.now() : +t * 1000;
  throw invalid('invalid timestamp');
}
export function flags(f: unknown = 'r'): number {
  const modes: Record<string, number> = {
    r: 0,
    'r+': 2,
    rs: C.O_SYNC,
    'rs+': 2 | C.O_SYNC,
    w: 1 | C.O_CREAT | C.O_TRUNC,
    a: 1 | C.O_CREAT | C.O_APPEND,
  };
  for (const k of ['w', 'a']) {
    const n = modes[k];
    modes[k + '+'] = (n & ~3) | 2;
    for (const x of [k + 'x', 'x' + k]) {
      modes[x] = n | C.O_EXCL;
      modes[x + '+'] = modes[k + '+'] | C.O_EXCL;
    }
  }
  modes.as = modes.sa = modes.a | C.O_SYNC;
  modes['as+'] = modes['sa+'] = modes['a+'] | C.O_SYNC;
  modes.sr = modes.rs;
  modes['sr+'] = modes['rs+'];
  if (typeof f === 'number') return integer(f, 'flags', 0x7fffffff);
  if (typeof f !== 'string' || !Object.hasOwn(modes, f))
    throw invalid('invalid file open flag: ' + String(f), 'ERR_INVALID_ARG_VALUE');
  return modes[f];
}
export function view(v: unknown): Buffer {
  if (!ArrayBuffer.isView(v))
    throw invalid('buffer must be an ArrayBufferView');
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}
export function abort(signal?: AbortSignal | null): void {
  if (signal?.aborted)
    throw Object.assign(
      new Error('The operation was aborted', { cause: signal.reason }),
      { name: 'AbortError', code: 'ABORT_ERR' },
    );
}
export function dataBuffer(data: unknown, encoding?: Encoding | null): Buffer {
  return typeof data === 'string'
    ? encode(data, (encoding ?? 'utf8') as BufferEncoding)
    : view(data);
}
type StatSource = Pick<
  Inode,
  | 'id'
  | 'kind'
  | 'mode'
  | 'links'
  | 'uid'
  | 'gid'
  | 'size'
  | 'blocks'
  | 'atime'
  | 'mtime'
  | 'ctime'
  | 'birthtime'
>;
export function fileStats(n: StatSource, bigint?: false): Stats;
export function fileStats(n: StatSource, bigint: true): Stats<bigint>;
export function fileStats(
  n: StatSource,
  bigint?: boolean,
): Stats | Stats<bigint>;
export function fileStats(
  n: StatSource,
  bigint = false,
): Stats | Stats<bigint> {
  const s: Record<string, unknown> = Object.create(Stats.prototype);
  const values = {
    dev: 1,
    ino: n.id,
    mode: n.mode,
    nlink: n.links,
    uid: n.uid,
    gid: n.gid,
    rdev: 0,
    size: n.size,
    blksize: 4096,
    blocks:
      n.kind === 'file'
        ? Object.values(n.blocks).reduce(
            (a, b) =>
              a +
              parts(b).reduce(
                (count, p) => count + Math.ceil(p.length / 512),
                0,
              ),
            0,
          )
        : 0,
  };
  for (const [k, v] of Object.entries(values)) s[k] = bigint ? BigInt(v) : v;
  for (const k of ['atime', 'mtime', 'ctime', 'birthtime'] as const) {
    const ms = n[k];
    s[k + 'Ms'] = bigint ? BigInt(Math.trunc(ms)) : ms;
    if (bigint) s[k + 'Ns'] = BigInt(Math.round(ms * 1e3)) * 1000n;
    s[k] = new Date(ms);
  }
  return s as unknown as Stats | Stats<bigint>;
}
/** Values are own properties assigned by fileStats; on Node and Bun the prototype chain ends in fs.Stats for instanceof. */
export class Stats<T extends number | bigint = number> {
  declare dev: T;
  declare ino: T;
  declare mode: T;
  declare nlink: T;
  declare uid: T;
  declare gid: T;
  declare rdev: T;
  declare size: T;
  declare blksize: T;
  declare blocks: T;
  declare atimeMs: T;
  declare mtimeMs: T;
  declare ctimeMs: T;
  declare birthtimeMs: T;
  declare atimeNs?: bigint;
  declare mtimeNs?: bigint;
  declare ctimeNs?: bigint;
  declare birthtimeNs?: bigint;
  declare atime: Date;
  declare mtime: Date;
  declare ctime: Date;
  declare birthtime: Date;
  isFile(): boolean {
    return (Number(this.mode) & C.S_IFMT) === C.S_IFREG;
  }
  isDirectory(): boolean {
    return (Number(this.mode) & C.S_IFMT) === C.S_IFDIR;
  }
  isSymbolicLink(): boolean {
    return (Number(this.mode) & C.S_IFMT) === C.S_IFLNK;
  }
  isBlockDevice(): boolean {
    return false;
  }
  isCharacterDevice(): boolean {
    return false;
  }
  isFIFO(): boolean {
    return false;
  }
  isSocket(): boolean {
    return false;
  }
}
if (NativeStats) Object.setPrototypeOf(Stats.prototype, NativeStats.prototype);
const direntTypes: Record<number, number> = {
  [C.S_IFREG]: 1,
  [C.S_IFDIR]: 2,
  [C.S_IFLNK]: 3,
};
export class Dirent<
  Name extends string | Buffer = string,
> extends DirentBase<Name> {
  constructor(name: Name, parentPath: string, mode: number) {
    super(name, direntTypes[mode & C.S_IFMT], parentPath);
  }
}
