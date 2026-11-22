// VERIFIED: The callback and stream fs API, derived from the promise namespace with callbackify instead of a second
// implementation, so both report the same results and errors. Node's stream classes are reused where the host has them
// (Node.js, Bun) with this mount's descriptor operations; browsers get factories that reject with ENOTSUP.
import type { ReadStream, Utf8Stream, WriteStream } from 'node:fs';
import {
  Buffer,
  callbackify,
  DirentBase,
  EventEmitter,
  NativeStats,
  streams as hostStreams,
} from '#host';
import type { IO, StreamFactory } from './io.ts';
import type { Namespace, WatchEvent } from './namespace.ts';
import {
  invalid,
  fileStats,
  errno,
  Stats as VirtualStats,
  type Options,
  type Stats,
} from './posix.ts';

// WHY any: this facade forwards Node's variadic callback overloads; the public Vfs type in types.ts states them.
type AnyFn = (...args: any[]) => any;
type Callback = (error: unknown, ...values: unknown[]) => void;
type Constructor<T> = new (p: unknown, o?: unknown) => T;

function receive(task: () => unknown, cb: unknown, multiple = false): void {
  if (typeof cb !== 'function') throw invalid('callback must be a function');
  const done = cb as Callback;
  Promise.resolve()
    .then(task)
    .then((result) => {
      if (multiple) done(null, ...Object.values(result as object));
      else if (result === undefined) done(null);
      else done(null, result);
    }, done);
}
interface StatWatcher extends EventEmitter {
  ref(): StatWatcher;
  unref(): StatWatcher;
}
interface FSWatcher extends EventEmitter {
  close(): void;
  ref(): FSWatcher;
  unref(): FSWatcher;
}
export function callbacks(api: Namespace & Record<string, unknown>, io: IO) {
  // Members are callbacks, stream classes and the promises namespace, assigned by name below.
  const fs: Record<string, any> = { promises: api, constants: api.constants };
  for (const [k, fn] of Object.entries(api))
    if (typeof fn === 'function') fs[k] = callbackify(fn as AnyFn);
  for (const k of ['readFile', 'writeFile', 'appendFile'] as const)
    fs[k] = (path: unknown, ...args: unknown[]) => {
      const cb = args.pop();
      receive(
        () =>
          (api[k] as AnyFn)(
            typeof path === 'number' ? io.get(path) : path,
            ...args,
          ),
        cb,
      );
    };
  fs.open = (p: unknown, ...args: unknown[]) => {
    const cb = args.pop();
    receive(async () => (await (api.open as AnyFn)(p, ...args)).fd, cb);
  };
  for (const [name, method] of Object.entries({
    close: 'close',
    fstat: 'stat',
    fsync: 'sync',
    fdatasync: 'datasync',
    fchmod: 'chmod',
    fchown: 'chown',
    futimes: 'utimes',
    ftruncate: 'truncate',
    read: 'read',
    write: 'write',
    readv: 'readv',
    writev: 'writev',
  })) {
    fs[name] = (fd: number, ...args: unknown[]) => {
      const cb = args.pop();
      receive(
        () => (io.get(fd) as unknown as Record<string, AnyFn>)[method](...args),
        cb,
        ['read', 'write', 'readv', 'writev'].includes(name),
      );
    };
  }
  fs.exists = (p: unknown, cb: (exists: boolean) => void) => {
    api.access(p).then(
      () => cb(true),
      () => cb(false),
    );
  };
  fs.glob = (p: string | string[], ...args: unknown[]) => {
    const cb = args.pop();
    receive(async () => Array.fromAsync((api.glob as AnyFn)(p, ...args)), cb);
  };
  fs.realpath.native = fs.realpath;
  const streamOps = {
    open: fs.open,
    close: fs.close,
    read: fs.read,
    write: fs.write,
    writev: fs.writev,
    fsync: fs.fsync,
  };
  function streamOptions(p: unknown, value: unknown): object {
    const o = (
      typeof value === 'string' ? { encoding: value } : (value ?? {})
    ) as { fd?: unknown };
    return {
      ...o,
      fs: {
        ...streamOps,
        open: (_runtimePath: unknown, ...args: unknown[]) =>
          fs.open(p, ...args),
      },
      ...(o.fd != null && { fd: io.handle(o.fd).fd }),
    };
  }
  fs.Stats = NativeStats ?? VirtualStats;
  fs.Dirent = DirentBase;
  io.streams = fs as unknown as StreamFactory;
  if (hostStreams) installStreams(hostStreams);
  else {
    // Browsers have no Node stream classes: the members stay absent and the factories reject.
    fs.createReadStream = () => {
      throw errno('ENOTSUP', 'createReadStream');
    };
    fs.createWriteStream = () => {
      throw errno('ENOTSUP', 'createWriteStream');
    };
  }
  function installStreams(streams: NonNullable<typeof hostStreams>) {
    // @types/node declares no (path, options) constructor for the stream classes; the runtime one takes both.
    const NativeReadStream = streams.ReadStream as unknown as Constructor<ReadStream>;
    const NativeWriteStream =
      streams.WriteStream as unknown as Constructor<WriteStream>;
    const VirtualReadStream = class ReadStream extends NativeReadStream {
      constructor(p: unknown, o?: unknown) {
        super(p, streamOptions(p, o));
      }
    };
    const VirtualWriteStream = class WriteStream extends NativeWriteStream {
      constructor(p: unknown, o?: unknown) {
        super(p, streamOptions(p, o));
      }
    };
    fs.ReadStream = VirtualReadStream;
    fs.WriteStream = VirtualWriteStream;
    fs.FileReadStream = fs.ReadStream;
    fs.FileWriteStream = fs.WriteStream;
    fs.createReadStream = (p: unknown, o?: unknown) =>
      new (fs.ReadStream as Constructor<ReadStream>)(p, o);
    fs.createWriteStream = (p: unknown, o?: unknown) =>
      new (fs.WriteStream as Constructor<WriteStream>)(p, o);
    if (streams.Utf8Stream) {
      const syncUnsupported = () => {
        throw errno('ENOTSUP', 'synchronous file I/O');
      };
      const NativeUtf8Stream = streams.Utf8Stream as unknown as new (
        o: object,
      ) => Utf8Stream;
      fs.Utf8Stream = class Utf8Stream extends NativeUtf8Stream {
        constructor(o: { sync?: boolean; fd?: unknown } = {}) {
          if (o.sync) syncUnsupported();
          if (typeof o.fd === 'number') io.get(o.fd);
          super({
            ...o,
            fs: {
              ...streamOps,
              mkdir: fs.mkdir,
              writeSync: syncUnsupported,
              fsyncSync: syncUnsupported,
              mkdirSync: syncUnsupported,
              openSync: syncUnsupported,
            },
          });
        }
      };
    }
  }
  fs.openAsBlob = async (p: unknown, o?: BlobPropertyBag) =>
    new Blob([(await api.readFile(p)) as Buffer<ArrayBuffer>], o);
  fs.watch = (
    p: unknown,
    o?: Options | ((...args: unknown[]) => void),
    listener?: (...args: unknown[]) => void,
  ) => {
    if (typeof o === 'function') {
      listener = o;
      o = {};
    }
    const iter = api.watch(p, o),
      watcher = new EventEmitter() as FSWatcher;
    let closed = false;
    if (listener) watcher.on('change', listener);
    watcher.close = () => {
      if (!closed) {
        closed = true;
        iter.return();
        watcher.emit('close');
      }
    };
    watcher.ref = watcher.unref = () => watcher;
    (async () => {
      try {
        for await (const ev of iter as AsyncIterable<WatchEvent>)
          watcher.emit('change', ev.eventType, ev.filename);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') watcher.emit('error', e);
      } finally {
        watcher.close();
      }
    })();
    return watcher;
  };
  const watchers = new Map<
    string,
    { fn: unknown; timer: ReturnType<typeof setInterval> }[]
  >();
  fs.watchFile = (
    p: unknown,
    o?: (Options & { interval?: number; persistent?: boolean }) | AnyFn,
    fn?: AnyFn,
  ) => {
    if (typeof o === 'function') {
      fn = o;
      o = {};
    }
    o ??= {};
    const opts = o;
    const key = String(p),
      event = new EventEmitter() as StatWatcher;
    event.on('change', fn as AnyFn);
    let previous: Stats<number | bigint> | undefined,
      pending = false,
      initialized = false;
    const zero = fileStats(
      {
        id: 0,
        kind: 'file',
        mode: 0,
        links: 0,
        uid: 0,
        gid: 0,
        size: 0,
        blocks: {},
        atime: 0,
        mtime: 0,
        ctime: 0,
        birthtime: 0,
      },
      opts.bigint,
    ) as Stats<number | bigint>;
    zero.dev = zero.blksize = opts.bigint ? 0n : 0;
    const tick = async () => {
      if (pending) return;
      pending = true;
      try {
        const current = (await api.stat(p, {
          bigint: opts.bigint,
          throwIfNoEntry: false,
        })) as Stats<number | bigint> | undefined;
        const changed =
          current?.mtimeMs !== previous?.mtimeMs ||
          current?.ctimeMs !== previous?.ctimeMs ||
          current?.nlink !== previous?.nlink ||
          current?.ino !== previous?.ino ||
          current?.size !== previous?.size;
        if (initialized ? changed : !current)
          event.emit('change', current ?? zero, previous ?? zero);
        previous = current;
        initialized = true;
      } finally {
        pending = false;
      }
    };
    tick().catch(() => {});
    const timer = setInterval(
      () => tick().catch(() => {}),
      opts.interval ?? 5007,
    );
    // Browser timers are plain numbers without ref and unref.
    const handle = timer as { ref?(): void; unref?(): void };
    event.ref = () => {
      handle.ref?.();
      return event;
    };
    event.unref = () => {
      handle.unref?.();
      return event;
    };
    if (opts.persistent === false) event.unref();
    const list = watchers.get(key) ?? [];
    list.push({ fn, timer });
    watchers.set(key, list);
    return event;
  };
  fs.unwatchFile = (p: unknown, fn?: unknown) => {
    const k = String(p),
      left = [];
    for (const w of watchers.get(k) ?? []) {
      if (!fn || w.fn === fn) clearInterval(w.timer);
      else left.push(w);
    }
    if (left.length) watchers.set(k, left);
    else watchers.delete(k);
  };
  io.v.events.once('unmount', () => {
    for (const key of watchers.keys()) fs.unwatchFile(key);
  });
  return fs;
}
