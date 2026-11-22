// VERIFIED: Descriptors and FileHandles. Each handle runs its operations in submission order on its own queue, which keeps
// cursor, write and close order per handle without serializing unrelated handles behind it.
import type { ReadStream, WriteStream } from 'node:fs';
import type { Interface } from 'node:readline';
import { Buffer, createInterface, decode, encode, EventEmitter } from '#host';
import type { Change, Inode, Missing, Volume } from './engine.ts';
import {
  C,
  errno,
  fileStats,
  integer,
  rawPath,
  flags,
  mode,
  opt,
  abort,
  view,
  dataBuffer,
  timeMs,
  type Stats,
} from './posix.ts';

function openAt(
  tx: Change,
  p: string,
  f: number,
  perms: number,
): { id: number; path: string } {
  if (f & C.O_CREAT && p.endsWith('/')) tx.err('EISDIR', p);
  const exclusive = !!(f & C.O_EXCL) && !!(f & C.O_CREAT);
  const loc = tx.resolve(p, {
    missing: true,
    follow: !exclusive && !(f & C.O_NOFOLLOW),
  });
  let n: Inode | undefined =
    loc.id === undefined ? undefined : tx.node(loc.id);
  if (n && exclusive) tx.err('EEXIST', p);
  if (n?.kind === 'link') tx.err('ELOOP', p);
  if (!n && !(f & C.O_CREAT)) tx.err('ENOENT', p);
  if (f & C.O_DIRECTORY && n?.kind !== 'dir') tx.err('ENOTDIR', p);
  if (n?.kind === 'dir' && ((f & 3) !== 0 || f & C.O_TRUNC))
    tx.err('EISDIR', p);
  if (n) tx.allow(n, [4, 2, 6, 0][f & 3], p);
  else n = tx.create(loc as Missing, 'file', perms);
  if (f & C.O_TRUNC) {
    n = tx.edit(n.id);
    n.blocks = {};
    n.size = 0;
    tx.touchContent(n);
    tx.changes.push(['change', loc.path, n.id]);
  }
  return { id: n.id, path: loc.path };
}
function pos(p: unknown, current: number): number {
  return p === undefined || p === null || p === -1
    ? current
    : integer(typeof p === 'bigint' ? Number(p) : p, 'position');
}
const cursorPos = (p: unknown) => p === null || p === undefined || p === -1;
function decoded(buf: Buffer, o: unknown): string | Buffer {
  const enc = opt(o).encoding;
  return enc ? decode(buf, enc as BufferEncoding) : buf;
}
function times(n: Inode, a: unknown, m: unknown): void {
  n.atime = timeMs(a);
  n.mtime = timeMs(m);
  n.ctime = Date.now();
}
function owner(tx: Change, n: Inode): void {
  if (tx.v.uid !== 0 && tx.v.uid !== n.uid) tx.err('EPERM');
}
function chmod(tx: Change, n: Inode, m: unknown): void {
  owner(tx, n);
  // An absent mode contributes no permission bits (mode() returns undefined without a fallback).
  n.mode = (n.mode & C.S_IFMT) | (mode(m) ?? 0);
  n.ctime = Date.now();
}
function chown(tx: Change, n: Inode, u: number, g: number): void {
  for (const id of [u, g]) if (id !== -1) integer(id, 'uid/gid', 0xffffffff);
  owner(tx, n);
  if (
    tx.v.uid !== 0 &&
    ((u !== -1 && u !== n.uid) ||
      (g !== -1 && g !== n.gid && g !== tx.v.gid && !tx.v.groups.includes(g)))
  )
    tx.err('EPERM');
  if (u !== -1) n.uid = u;
  if (g !== -1) n.gid = g;
  n.ctime = Date.now();
}
export { chmod, chown, times, owner };
function checkData(n: Inode, tx: Change): void {
  if (n.kind !== 'file') tx.err('EISDIR');
}
function isChunks(
  data: unknown,
): data is Iterable<unknown> | AsyncIterable<unknown> {
  return (
    typeof data !== 'string' &&
    !ArrayBuffer.isView(data) &&
    data != null &&
    (Symbol.asyncIterator in Object(data) || Symbol.iterator in Object(data))
  );
}
function readAtime(tx: Change, n: Inode): void {
  if (
    n.atime > n.mtime &&
    n.atime > n.ctime &&
    Date.now() - n.atime <= 86400000
  )
    return;
  if (tx.snapshot) {
    if (tx.v.closing || tx.v.uncertain || tx.v.nodes.get(n.id) !== n) return;
    const atime = Date.now();
    if (atime === n.atime) return;
    // Publish the observed time immediately. Persist it only while this inode view is current.
    const observed = { ...n, atime };
    tx.v.nodes.set(n.id, observed);
    tx.v
      .run('atime', (t) => {
        if (t.node(n.id) === observed) t.edit(n.id).atime = atime;
      })
      .catch(() => {});
  } else tx.edit(n.id).atime = Date.now();
}
/** Read and write position arguments in their object form. */
interface Placement {
  buffer?: unknown;
  offset?: unknown;
  length?: unknown;
  position?: unknown;
}
/** Stream classes the callback facade installs; see callbacks.ts. */
export interface StreamFactory {
  createReadStream(p: unknown, o: object): ReadStream;
  createWriteStream(p: unknown, o: object): WriteStream;
}

export class VirtualHandle extends EventEmitter {
  io: IO;
  id: number;
  path: string;
  number: number;
  flags: number;
  position = 0;
  closed = false;
  closing?: Promise<void>;
  pending?: Promise<unknown>;
  webStream = false;
  constructor(io: IO, id: number, path: string, fd: number, f: number) {
    super();
    this.io = io;
    this.id = id;
    this.path = path;
    this.number = fd;
    this.flags = f;
  }
  get fd(): number {
    return this.closed ? -1 : this.number;
  }
  task<R>(op: string, fn: (tx: Change, n: Inode) => R | Promise<R>): Promise<R> {
    const v = this.io.v;
    if (v.closing || this.closing || this.closed)
      return Promise.reject(errno('EBADF', op));
    const execute = (): Promise<R> => {
      if (op === 'read' || op === 'readv' || op === 'fstat') {
        return v.inspect(
          op,
          async (tx) => {
            const n = tx.node(this.id);
            tx.snapshot = true;
            if (op === 'fstat') return fn(tx, n);
            const pins = v.pin(n);
            try {
              const result = await fn(tx, n);
              for (const apply of tx.after) apply();
              return result;
            } finally {
              await v.unpin(pins);
            }
          },
          true,
        );
      }
      return v.run(op, (tx) => fn(tx, tx.node(this.id)), true);
    };
    // Preserve cursor, write and close order on this handle only.
    let result: Promise<R>;
    try {
      result = this.pending ? this.pending.then(execute, execute) : execute();
    } catch (error) {
      return Promise.reject(error);
    }
    this.pending = v.track(result, v.handleTasks);
    const clear = () => {
      if (this.pending === result) this.pending = undefined;
    };
    result.then(clear, clear);
    return result;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.task('close', (tx, n) => {
      if (this.io.v.opens.get(n.id) === 1 && !n.links) tx.drop(n.id);
      tx.after.push(() => {
        const left = (this.io.v.opens.get(n.id) as number) - 1;
        if (left) this.io.v.opens.set(n.id, left);
        else this.io.v.opens.delete(n.id);
        this.io.handles.delete(this.number);
        this.closed = true;
      });
    }).then(
      () => {
        this.emit('close');
      },
      (error: unknown) => {
        this.closing = undefined;
        throw error;
      },
    );
    return this.closing;
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  stat(o?: { bigint?: boolean }): Promise<Stats | Stats<bigint>> {
    return this.task('fstat', (_, n) => fileStats(n, o?.bigint));
  }
  chmod(m: unknown): Promise<void> {
    return this.task('fchmod', (tx, n) => chmod(tx, tx.edit(n.id), m));
  }
  chown(u: number, g: number): Promise<void> {
    return this.task('fchown', (tx, n) => chown(tx, tx.edit(n.id), u, g));
  }
  utimes(a: unknown, m: unknown): Promise<void> {
    return this.task('futimes', (tx, n) => times(tx.edit(n.id), a, m));
  }
  sync(): Promise<void> {
    return this.task('fsync', () => {});
  }
  datasync(): Promise<void> {
    return this.task('fdatasync', () => {});
  }
  writable(tx: Change, n: Inode): void {
    if ((this.flags & 3) === 0) tx.err('EBADF');
    checkData(n, tx);
  }
  readable(tx: Change, n: Inode): void {
    if ((this.flags & 3) === 1) tx.err('EBADF');
    checkData(n, tx);
  }
  truncate(len = 0): Promise<void> {
    return this.task('ftruncate', (tx, n) => {
      this.writable(tx, n);
      tx.changes.push(['change', this.path, n.id]);
      return tx.truncate(tx.edit(n.id), Math.max(0, len));
    });
  }
  async read(
    buffer?: unknown,
    offset?: unknown,
    length?: unknown,
    position?: unknown,
  ): Promise<{ bytesRead: number; buffer: ArrayBufferView }> {
    let o: Placement | undefined;
    if (!ArrayBuffer.isView(buffer)) {
      o = (buffer ?? {}) as Placement;
      buffer = o.buffer ?? Buffer.alloc(16384);
    } else if (offset && typeof offset === 'object') o = offset as Placement;
    if (o)
      ({
        offset = 0,
        length = view(buffer).length - (offset as number),
        position = null,
      } = o);
    const b = view(buffer);
    const start = integer(offset ?? 0, 'offset', b.length);
    const count = integer(
      length ?? b.length - start,
      'length',
      b.length - start,
    );
    const { bytesRead } = await this.readv(
      [b.subarray(start, start + count)],
      position,
    );
    return { bytesRead, buffer: buffer as ArrayBufferView };
  }
  readv<T extends ArrayBufferView[]>(
    buffers: T,
    position: unknown = null,
  ): Promise<{ bytesRead: number; buffers: T }> {
    return this.task('readv', async (tx, n) => {
      this.readable(tx, n);
      const start = pos(position, this.position);
      let at = start;
      for (const buf of buffers) {
        const dst = view(buf);
        const result = await tx.read(n, at, dst.length);
        result.copy(dst);
        at += result.length;
        if (result.length < dst.length) break;
      }
      if (cursorPos(position)) tx.after.push(() => (this.position = at));
      readAtime(tx, n);
      return { bytesRead: at - start, buffers };
    });
  }
  readFile(options?: unknown): Promise<string | Buffer> {
    return this.task('read', async (tx, n) => {
      this.readable(tx, n);
      abort(opt(options).signal);
      const b = await tx.read(
        n,
        this.position,
        Math.max(0, n.size - this.position),
      );
      const result = decoded(b, options);
      abort(opt(options).signal);
      readAtime(tx, n);
      tx.after.push(() => (this.position += b.length));
      return result;
    });
  }
  async write(
    buffer: unknown,
    offset?: unknown,
    length?: unknown,
    position?: unknown,
  ): Promise<{ bytesWritten: number; buffer: unknown }> {
    let bytes: Buffer;
    if (typeof buffer === 'string') {
      bytes = encode(
        buffer,
        (typeof offset === 'string'
          ? offset
          : typeof length === 'string'
            ? length
            : 'utf8') as BufferEncoding,
      );
      position = typeof offset === 'string' ? null : offset;
    } else {
      const b = view(buffer);
      if (typeof offset === 'object' && offset !== null)
        ({ offset = 0, length, position } = offset as Placement);
      const start = integer(offset ?? 0, 'offset', b.length);
      const count = integer(
        length ?? b.length - start,
        'length',
        b.length - start,
      );
      bytes = b.subarray(start, start + count);
    }
    const { bytesWritten } = await this.writev([bytes], position);
    return { bytesWritten, buffer };
  }
  writev<T extends ArrayBufferView[]>(
    buffers: T,
    position: unknown = null,
  ): Promise<{ bytesWritten: number; buffers: T }> {
    return this.task('writev', async (tx, node) => {
      this.writable(tx, node);
      const n = tx.edit(node.id),
        start = this.flags & C.O_APPEND ? n.size : pos(position, this.position);
      let at = start;
      for (const b of buffers) {
        const data = view(b);
        await tx.write(n, at, data);
        at += data.length;
      }
      if (cursorPos(position)) tx.after.push(() => (this.position = at));
      tx.changes.push(['change', this.path, n.id]);
      return { bytesWritten: at - start, buffers };
    });
  }
  async writeFile(data: unknown, options?: unknown): Promise<void> {
    const o = opt(options);
    abort(o.signal);
    if (isChunks(data)) {
      for await (const b of data) {
        abort(o.signal);
        await this.write(dataBuffer(b, o.encoding));
      }
    } else await this.write(dataBuffer(data, o.encoding));
  }
  appendFile(data: unknown, o?: unknown): Promise<void> {
    return this.writeFile(data, o);
  }
  createReadStream(o: object = {}): ReadStream {
    return this.io.streams.createReadStream(undefined, { ...o, fd: this });
  }
  createWriteStream(o: object = {}): WriteStream {
    return this.io.streams.createWriteStream(undefined, { ...o, fd: this });
  }
  readableWebStream(o: { autoClose?: boolean } = {}): ReadableStream {
    if (this.webStream)
      throw Object.assign(new Error('FileHandle is locked'), {
        code: 'ERR_INVALID_STATE',
      });
    this.webStream = true;
    return new ReadableStream({
      type: 'bytes',
      pull: async (controller) => {
        const b = Buffer.alloc(65536),
          { bytesRead } = await this.read(b);
        if (bytesRead)
          controller.enqueue(new Uint8Array(b.subarray(0, bytesRead)));
        else {
          controller.close();
          controller.byobRequest?.respond(0);
          if (o.autoClose) await this.close();
        }
      },
      cancel: async () => {
        if (o.autoClose) await this.close();
      },
    });
  }
  readLines(o: { autoClose?: boolean } = {}): Interface {
    // readline is a Node module; browser builds have no line interface.
    if (!createInterface) throw errno('ENOTSUP', 'readLines');
    return createInterface({
      input: this.createReadStream({ ...o, autoClose: o.autoClose ?? false }),
      crlfDelay: Infinity,
    });
  }
}

let nextFd = 0x40000000;
export class IO {
  handles = new Map<number, VirtualHandle>();
  v: Volume;
  /** Installed by callbacks() before createVfs returns the mount. */
  streams!: StreamFactory;
  constructor(v: Volume) {
    this.v = v;
    v.events.once('unmount', () => {
      for (const h of this.handles.values()) {
        h.closed = true;
      }
      this.handles.clear();
    });
  }
  handle(value: unknown): VirtualHandle {
    if (typeof value === 'number') return this.get(value);
    if (!(value instanceof VirtualHandle) || value.io !== this || value.closed)
      throw errno('EBADF', 'fd');
    return value;
  }
  get(fd: number): VirtualHandle {
    const h = this.handles.get(fd);
    if (!h) throw errno('EBADF', 'fd');
    return h;
  }
  open(p: unknown, f: unknown = 'r', m: unknown = 0o666): Promise<VirtualHandle> {
    return this.v.run('open', (tx) => {
      const fl = flags(f);
      const loc = openAt(tx, rawPath(p), fl, mode(m, 0o666));
      const h = new VirtualHandle(this, loc.id, loc.path, nextFd++, fl);
      tx.after.push(() => {
        this.handles.set(h.number, h);
        this.v.opens.set(h.id, (this.v.opens.get(h.id) ?? 0) + 1);
      });
      return h;
    });
  }
  async readFile(p: unknown, options?: unknown): Promise<string | Buffer> {
    if (p instanceof VirtualHandle && p.io === this) return p.readFile(options);
    const o = opt(options);
    abort(o.signal);
    const f = flags(o.flag ?? 'r');
    const mutates = !!(f & (C.O_CREAT | C.O_TRUNC));
    const body = async (tx: Change) => {
      const loc = openAt(tx, rawPath(p), f, 0o666),
        n = tx.node(loc.id);
      if ((f & 3) === 1) tx.err('EBADF');
      checkData(n, tx);
      const data = mutates
        ? await tx.read(n, 0, n.size)
        : await this.v.readPinned(tx, n, 0, n.size);
      abort(o.signal);
      tx.snapshot = !mutates;
      readAtime(tx, n);
      return decoded(data, o);
    };
    return mutates ? this.v.run('open', body) : this.v.inspect('open', body);
  }
  async writeFile(
    p: unknown,
    data: unknown,
    options?: unknown,
    defaultFlag = 'w',
  ): Promise<void> {
    const o = opt(options);
    abort(o.signal);
    if (p instanceof VirtualHandle && p.io === this)
      return p.writeFile(data, o);
    const f = flags(o.flag ?? defaultFlag),
      m = mode(o.mode, 0o666);
    if (isChunks(data)) {
      const h = await this.open(p, f, m);
      try {
        await h.writeFile(data, o);
      } finally {
        await h.close();
      }
      return;
    }
    const bytes = dataBuffer(data, o.encoding);
    await this.v.run('open', async (tx) => {
      const loc = openAt(tx, rawPath(p), f, m),
        n = tx.edit(loc.id);
      if ((f & 3) === 0) tx.err('EBADF');
      checkData(n, tx);
      await tx.write(n, f & C.O_APPEND ? n.size : 0, bytes);
      abort(o.signal);
      tx.changes.push(['change', loc.path, n.id]);
    });
  }
}
