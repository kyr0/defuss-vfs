// VERIFIED: Bun's file contract (lazy file references, slices, streams, FileSink writers) as user-space objects over the same
// namespace and descriptors, so code written against Bun.file and Bun.write runs on every runtime and in browsers.
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { Buffer } from '#host';
import { lookup } from './mime.ts';
import type { Change, Inode, Kind } from './engine.ts';
import type { IO, VirtualHandle } from './io.ts';
import type { Namespace } from './namespace.ts';
import {
  C,
  rawPath,
  fromRaw,
  errno,
  view,
  integer,
  fileStats,
  codeOf,
  type Stats,
} from './posix.ts';

function mimeType(name: string, override?: string): string {
  const type =
    override?.toLowerCase() || lookup(name) || 'application/octet-stream';
  return [
    'application/json',
    'text/plain',
    'text/css',
    'text/html',
    'text/javascript',
  ].includes(type)
    ? type + ';charset=utf-8'
    : type;
}
function clampSlice(n: number, size: number): number {
  return n < 0 ? Math.max(0, size + n) : Math.min(n, size);
}
interface WriteOptions {
  createPath?: boolean;
  mode?: number;
}
interface SinkOptions extends WriteOptions {
  highWaterMark?: number;
}
/** The Bun.Image constructor where the runtime provides one. */
type ImageConstructor = new (bytes: Uint8Array, ...args: unknown[]) => unknown;

export function bunFacade(api: Namespace, io: IO) {
  class VirtualFile {
    target: unknown;
    name: string | undefined;
    type: string;
    slices: unknown[];
    start?: number;
    limit?: number;
    cachedKind?: Kind;
    cachedMtime?: number;
    constructor(target: unknown, o: { type?: string } = {}, slices: unknown[] = []) {
      if (typeof target !== 'number') rawPath(target);
      this.target = target;
      this.name =
        typeof target === 'number' ? undefined : fromRaw(rawPath(target));
      this.type = mimeType(this.name ?? '', o.type);
      this.slices = slices;
    }
    get [Symbol.toStringTag](): string {
      return 'Blob';
    }
    node(): Inode {
      return io.v.inspect('stat', (tx) =>
        typeof this.target === 'number'
          ? tx.node(io.get(this.target).id)
          : tx.node(tx.resolve(rawPath(this.target)).id),
      );
    }
    bounds(size: number): [number, number] {
      const start = this.start ?? 0;
      return [
        start,
        Math.max(start, Math.min(size, start + (this.limit ?? size))),
      ];
    }
    remember(n?: Inode): void {
      if (n) {
        this.cachedKind = n.kind;
        this.cachedMtime = n.mtime;
      }
      this.limit ??= n?.size ?? 0;
    }
    get size(): number {
      if (this.limit === undefined) {
        try {
          this.remember(this.node());
        } catch (e) {
          if (codeOf(e) !== 'ENOENT') throw e;
          this.remember();
        }
      }
      return this.limit as number;
    }
    get lastModified(): number {
      if (this.cachedMtime !== undefined) return this.cachedMtime;
      try {
        const n = this.node();
        this.remember(n);
        return n.mtime;
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return 4503599627370495;
        throw e;
      }
    }
    async stat(): Promise<Stats> {
      return fileStats(this.node());
    }
    async exists(): Promise<boolean> {
      if (this.cachedKind) return this.cachedKind === 'file';
      try {
        const n = this.node();
        this.remember(n);
        return n.kind === 'file';
      } catch (e) {
        if (['ENOENT', 'ENOTDIR'].includes(codeOf(e) as string)) {
          this.remember();
          return false;
        }
        throw e;
      }
    }
    slice(a = 0, b?: number, type?: string): VirtualFile {
      // Bun computes a lazy slice against its 52-bit unknown-size sentinel until size has been observed.
      const size = this.limit ?? 4503599627370495,
        start = clampSlice(Math.trunc(a) || 0, size);
      const end = b === undefined ? size : clampSlice(Math.trunc(b) || 0, size);
      const f = new VirtualFile(this.target, { type: type || this.type }, [
        true,
      ]);
      f.start = (this.start ?? 0) + start;
      f.limit = Math.max(0, end - start);
      return f;
    }
    async bytes(): Promise<Uint8Array<ArrayBuffer>> {
      return io.v.inspect('read', async (tx: Change) => {
        const n = this.node();
        if (n.kind !== 'file') tx.err('EISDIR');
        if (typeof this.target === 'number')
          io.get(this.target).readable(tx, n);
        else tx.allow(n, 4);
        const [a, b] = this.bounds(n.size);
        return new Uint8Array(await io.v.readPinned(tx, n, a, b - a));
      });
    }
    async arrayBuffer(): Promise<ArrayBuffer> {
      return (await this.bytes()).buffer;
    }
    async text(): Promise<string> {
      return new TextDecoder().decode(await this.bytes());
    }
    async json(): Promise<unknown> {
      return JSON.parse(await this.text());
    }
    async formData(): Promise<FormData> {
      return new Response(await this.bytes(), {
        headers: { 'content-type': this.type },
      }).formData();
    }
    async image(...args: unknown[]): Promise<unknown> {
      const Image = (globalThis as { Bun?: { Image?: ImageConstructor } }).Bun
        ?.Image;
      if (!Image) throw errno('ENOTSUP', 'image');
      return new Image(await this.bytes(), ...args);
    }
    stream(chunkSize = 65536): WebReadableStream<Uint8Array> {
      const it = this.#chunks(chunkSize);
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await it.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel() {
          await it.return(undefined);
        },
      }) as WebReadableStream<Uint8Array>;
    }
    /** Not the stream's own iterator: WebKit ReadableStreams lack Symbol.asyncIterator. */
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return this.#chunks(65536);
    }
    #chunks(chunkSize: number): AsyncGenerator<Uint8Array, void> {
      const target = this.target,
        bounds = (size: number) => this.bounds(size);
      return (async function* () {
        const own = typeof target !== 'number';
        const h = own ? await api.open(target) : io.get(target as number);
        try {
          const [start, end] = bounds((await h.stat()).size as number);
          integer(chunkSize, 'chunkSize');
          if (!chunkSize) throw new RangeError('chunkSize must be positive');
          for (let at = start; at < end; ) {
            const b = Buffer.alloc(Math.min(chunkSize, end - at));
            const { bytesRead } = await h.read(b, 0, b.length, at);
            if (!bytesRead) break;
            yield new Uint8Array(b.subarray(0, bytesRead));
            at += bytesRead;
          }
        } finally {
          if (own) await h.close();
        }
      })();
    }
    delete(): Promise<void> {
      if (typeof this.target === 'number')
        return Promise.reject(errno('EINVAL', 'unlink'));
      return api.unlink(this.target);
    }
    unlink(): Promise<void> {
      return this.delete();
    }
    write(data: unknown, o?: WriteOptions): Promise<number> {
      return write(this, data, o);
    }
    writer(o: SinkOptions = {}) {
      return sink(this, o);
    }
  }
  async function mkdirFor(target: unknown, o?: WriteOptions): Promise<void> {
    if (o?.createPath !== false && typeof target !== 'number') {
      const raw = rawPath(target);
      // Keep dot and symlink components for normal POSIX traversal.
      const slash = raw.lastIndexOf('/');
      if (slash > 0)
        await api.mkdir(fromRaw(raw.slice(0, slash), 'buffer'), {
          recursive: true,
        });
    }
  }
  async function write(
    dest: unknown,
    data: unknown,
    o: WriteOptions = {},
  ): Promise<number> {
    const target = dest instanceof VirtualFile ? dest.target : dest;
    if (typeof target !== 'number') rawPath(target);
    const fd = typeof target === 'number' ? io.get(target) : undefined;
    if (
      data instanceof VirtualFile &&
      !data.slices.length &&
      data.limit === undefined &&
      !fd &&
      typeof data.target !== 'number' &&
      (await data.exists())
    ) {
      await mkdirFor(target, o);
      await api.copyFile(data.target, target);
      return (await api.stat(target)).size;
    }
    if (
      data instanceof VirtualFile ||
      data instanceof Blob ||
      data instanceof Response ||
      data instanceof Request
    )
      data = await data.arrayBuffer();
    // SharedArrayBuffer is undefined in browser contexts that are not cross-origin isolated.
    if (
      data instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === 'function' && data instanceof SharedArrayBuffer)
    )
      data = new Uint8Array(data);
    const b = typeof data === 'string' ? Buffer.from(data) : view(data);
    await mkdirFor(target, o);
    if (fd) await fd.write(b);
    else await api.writeFile(target, b, { mode: o.mode });
    return b.length;
  }
  function sink(file: VirtualFile, o: SinkOptions) {
    let limit = integer(o.highWaterMark ?? 65536, 'highWaterMark');
    let pending: Buffer[] = [],
      size = 0,
      ended = false,
      tail: Promise<unknown> = Promise.resolve(),
      h: VirtualHandle | undefined,
      offset = 0,
      failure: unknown;
    const owned = typeof file.target !== 'number';
    const append = <T>(fn: () => Promise<T>): Promise<T> => {
      const t = tail.then(() => {
        if (failure) throw failure;
        return fn();
      });
      tail = t.catch((e: unknown) => {
        failure = e;
      });
      return t;
    };
    const flush = (): Promise<number> => {
      const current = pending,
        n = size;
      pending = [];
      size = 0;
      return append(async () => {
        if (!h) {
          await mkdirFor(file.target, o);
          h = owned
            ? await api.open(
                file.target,
                C.O_CREAT | C.O_WRONLY,
                o.mode ?? 0o666,
              )
            : io.get(file.target as number);
        }
        if (n) {
          await h.writev(current, offset);
          offset += n;
        }
        return n;
      });
    };
    return {
      write(value: string | ArrayBuffer | ArrayBufferView): number {
        if (ended) throw errno('EBADF', 'write');
        const b =
          typeof value === 'string'
            ? Buffer.from(value)
            : Buffer.from(
                value instanceof ArrayBuffer
                  ? new Uint8Array(value)
                  : view(value),
              );
        pending.push(b);
        size += b.length;
        if (size >= limit) flush().catch(() => {});
        return b.length;
      },
      start(options: { highWaterMark?: number } = {}): void {
        if (options.highWaterMark !== undefined)
          limit = integer(options.highWaterMark, 'highWaterMark');
      },
      flush,
      end(value?: unknown): Promise<number> {
        if (ended) return Promise.resolve(0);
        if (value instanceof Error) {
          ended = true;
          pending = [];
          size = 0;
          return tail.then(async () => {
            if (owned) await h?.close();
            throw value;
          });
        }
        if (value !== undefined)
          this.write(value as string | ArrayBuffer | ArrayBufferView);
        ended = true;
        return flush().finally(async () => {
          if (owned) await h?.close();
        });
      },
      ref(): void {},
      unref(): void {},
    };
  }
  return Object.freeze({
    file: (p: unknown, o?: { type?: string }) => new VirtualFile(p, o),
    write,
  });
}
