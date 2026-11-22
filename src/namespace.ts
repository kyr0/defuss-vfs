// VERIFIED: The fs/promises path API over one Volume. Each call is one Volume.run (mutation) or Volume.inspect (read), so a path
// call publishes atomically and in order with descriptor, Bun, object and RPC calls on the same mount.
import type { StatFsOptions } from 'node:fs';
import { Buffer, capacity, decode, posix as path, runtime, statfsRoot } from '#host';
import { Glob, type GlobOptions } from './glob.ts';
import {
  Change,
  type Child,
  type Found,
  type Inode,
  type Loc,
  type Missing,
  type Volume,
} from './engine.ts';
import {
  C,
  rawPath,
  fromRaw,
  mode,
  fileStats,
  Dirent,
  opt,
  errno,
  abort,
  integer,
  invalid,
  codeOf,
  type Options,
  type Stats,
} from './posix.ts';
import { chmod, chown, times, owner, type IO } from './io.ts';

function onPath<A extends unknown[], R>(
  v: Volume,
  op: string,
  follow: boolean,
  fn: (tx: Change, loc: Found, ...args: A) => R,
) {
  const read = ['access', 'realpath', 'readlink'].includes(op);
  return async (p: unknown, ...args: A) => {
    const body = (tx: Change) => {
      const loc = tx.resolve(rawPath(p), { follow });
      return fn(tx, loc, ...args);
    };
    return read ? v.inspect(op, body) : v.run(op, body);
  };
}
function cloneFile(tx: Change, source: Inode, b: Loc): Inode {
  const target =
    b.id === undefined
      ? tx.create(b, 'file', source.mode & 0o777)
      : tx.edit(b.id);
  if (target.kind !== 'file') tx.err('EISDIR', b.path);
  if (b.id) tx.allow(target, 2, b.path);
  target.blocks = { ...source.blocks };
  target.size = source.size;
  target.mode = source.mode;
  tx.touchContent(target);
  tx.changes.push(['change', b.path, target.id]);
  return target;
}
function cpError(kind: string, src: string, dest: string) {
  return Object.assign(
    errno(
      kind === 'EEXIST' ? 'EEXIST' : 'EINVAL',
      'cp',
      fromRaw(src),
      fromRaw(dest),
    ),
    { code: 'ERR_FS_CP_' + kind },
  );
}
function childPath(parent: string, name: string): string {
  return parent === '/' ? '/' + name : parent + '/' + name;
}
const asPath = (s: string) => fromRaw(s, 'buffer');
function destructive(tx: Change, p: string): Found {
  if (/(?:^|\/)\.{1,2}\/*$/.test(p)) {
    tx.resolve(p);
    tx.err(tx.op === 'unlink' ? 'EISDIR' : 'EINVAL', p);
  }
  const trimmed = p.replace(/\/+$/, '') || (p ? '/' : '');
  const l = tx.resolve(trimmed, { follow: false });
  if (trimmed !== p && tx.node(l.id).kind !== 'dir') tx.err('ENOTDIR', p);
  return l;
}
type Walked = Found & { relative: string };
function walk(
  tx: Change,
  loc: Found,
  recurse: boolean | undefined,
  visit: (sub: Child & { relative: string }, n: Inode, dir: Walked) => void,
): void {
  const stack: Walked[] = [{ ...loc, relative: '' }];
  for (let i = 0; i < stack.length; i++) {
    const dir = stack[i];
    tx.allow(tx.node(dir.id), 5, dir.path);
    for (const [name, id] of tx.list(dir.id)) {
      const n = tx.node(id),
        sub = {
          id,
          parent: dir.id,
          name,
          path: childPath(dir.path, name),
          relative: dir.relative ? dir.relative + '/' + name : name,
        };
      visit(sub, n, dir);
      if (recurse && n.kind === 'dir') stack.push(sub);
    }
  }
}
type DirCallback = (error: unknown, value?: unknown) => void;
class Directory {
  #entries: unknown[];
  #index = 0;
  #closed = false;
  path: unknown;
  constructor(p: unknown, entries: unknown[]) {
    this.path = p;
    this.#entries = entries;
  }
  read(callback?: DirCallback): Promise<unknown> | undefined {
    const task = Promise.resolve().then(() => {
      if (this.#closed)
        throw Object.assign(new Error('Directory handle was closed'), {
          code: 'ERR_DIR_CLOSED',
        });
      return this.#entries[this.#index++] ?? null;
    });
    if (callback) {
      task.then((v) => callback(null, v), callback);
      return;
    }
    return task;
  }
  close(callback?: DirCallback): Promise<void> | undefined {
    const task = Promise.resolve().then(() => {
      if (this.#closed)
        throw Object.assign(new Error('Directory handle was closed'), {
          code: 'ERR_DIR_CLOSED',
        });
      this.#closed = true;
    });
    if (callback) {
      task.then(() => callback(null), callback);
      return;
    }
    return task;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    try {
      for (let e; (e = await this.read()); ) yield e;
    } finally {
      if (!this.#closed) await this.close();
    }
  }
  [Symbol.asyncDispose](): Promise<void> | undefined {
    return this.close();
  }
}
export interface WatchEvent {
  eventType: string;
  filename: string | Buffer;
}
export interface Watcher extends AsyncIterableIterator<WatchEvent> {
  return(): Promise<IteratorResult<WatchEvent>>;
  [Symbol.asyncDispose](): Promise<void>;
}
function watch(v: Volume, pathArg: unknown, options: unknown): Watcher {
  const o = opt(options),
    signal = o.signal;
  const tx = new Change(v, 'watch'),
    loc = tx.resolve(rawPath(pathArg)),
    prefix = loc.path === '/' ? '/' : loc.path + '/';
  let queue: WatchEvent[] = [],
    resolve: (() => void) | undefined,
    finished = false,
    error: unknown;
  function signalError() {
    try {
      abort(signal);
    } catch (e) {
      error = e;
    }
    done();
  }
  function done() {
    finished = true;
    v.events.off('change', onChange);
    v.events.off('unmount', done);
    signal?.removeEventListener('abort', signalError);
    resolve?.();
  }
  function onChange(type: string, p: string, id: number) {
    let name;
    if (id === loc.id) name = path.basename(loc.path);
    else if (p.startsWith(prefix)) {
      name = p.slice(prefix.length);
      if (!o.recursive && name.includes('/')) return;
    } else return;
    if (queue.length >= (o.maxQueue ?? 2048)) {
      if (o.overflow === 'throw') {
        error = Object.assign(new Error('watch queue overflow'), {
          code: 'ERR_FS_WATCH_QUEUE_OVERFLOW',
        });
        done();
      }
      return;
    }
    queue.push({ eventType: type, filename: fromRaw(name, o.encoding) });
    resolve?.();
  }
  if (v.closing) throw errno('EBADF', 'watch');
  v.events.on('change', onChange);
  v.events.once('unmount', done);
  signal?.addEventListener('abort', signalError, { once: true });
  if (signal?.aborted) signalError();
  // Queue all pending next() requests in order, including requests made before a change.
  let tail: Promise<unknown> = Promise.resolve();
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      const task = tail.then(async (): Promise<IteratorResult<WatchEvent>> => {
        while (!queue.length && !finished)
          await new Promise<void>((r) => (resolve = r));
        resolve = undefined;
        if (error) throw error;
        return !finished && queue.length
          ? { value: queue.shift() as WatchEvent, done: false }
          : { value: undefined, done: true };
      });
      tail = task.catch(() => {});
      return task;
    },
    async return() {
      done();
      return { done: true, value: undefined };
    },
    async [Symbol.asyncDispose]() {
      done();
    },
  };
}
interface CpOptions {
  filter?: (src: string, dest: string) => boolean | Promise<boolean>;
  dereference?: boolean;
  force?: boolean;
  errorOnExist?: boolean;
  preserveTimestamps?: boolean;
  verbatimSymlinks?: boolean;
  mode?: number;
  recursive?: boolean;
}
type Entry = string | Buffer | Dirent<string | Buffer>;
interface StatFn {
  (p: unknown, o?: { bigint?: false; throwIfNoEntry?: true }): Promise<Stats>;
  (
    p: unknown,
    o: { bigint?: false; throwIfNoEntry: false },
  ): Promise<Stats | undefined>;
  (p: unknown, o?: Options): Promise<Stats | Stats<bigint> | undefined>;
}
export function namespace(v: Volume, io: IO, root?: string) {
  const statFn = (name: 'stat' | 'lstat') =>
    (async (p: unknown, o?: Options) => {
      try {
        return await v.inspect(name, (tx) =>
          fileStats(
            tx.node(tx.resolve(rawPath(p), { follow: name === 'stat' }).id),
            o?.bigint,
          ),
        );
      } catch (e) {
        if (
          codeOf(e) === 'ENOENT' &&
          o?.throwIfNoEntry === false &&
          (name === 'stat' || runtime.bun)
        )
          return;
        throw e;
      }
    }) as StatFn;
  const api = {
    constants: C,
    open: io.open.bind(io),
    readFile: io.readFile.bind(io),
    writeFile: (p: unknown, d: unknown, o?: unknown) => io.writeFile(p, d, o),
    appendFile: (p: unknown, d: unknown, o?: unknown) =>
      io.writeFile(p, d, o, 'a'),
    access: onPath(v, 'access', true, (tx, l, b: unknown = 0) =>
      tx.allow(tx.node(l.id), integer(b, 'mode', 7), l.path),
    ),
    realpath: onPath(v, 'realpath', true, (_, l, o?: unknown) =>
      fromRaw(l.path, opt(o).encoding),
    ),
    readlink: onPath(v, 'readlink', false, (tx, l, o?: unknown) => {
      const n = tx.node(l.id);
      if (n.kind !== 'link') tx.err('EINVAL', l.path);
      return fromRaw(n.target as string, opt(o).encoding);
    }),
    chmod: onPath(v, 'chmod', true, (tx, l, m: unknown) =>
      chmod(tx, tx.edit(l.id), m),
    ),
    chown: onPath(v, 'chown', true, (tx, l, u: number, g: number) =>
      chown(tx, tx.edit(l.id), u, g),
    ),
    lchown: onPath(v, 'lchown', false, (tx, l, u: number, g: number) =>
      chown(tx, tx.edit(l.id), u, g),
    ),
    utimes: onPath(v, 'utime', true, (tx, l, a: unknown, m: unknown) => {
      const n = tx.edit(l.id);
      owner(tx, n);
      times(n, a, m);
    }),
    lutimes: onPath(v, 'lutime', false, (tx, l, a: unknown, m: unknown) => {
      const n = tx.edit(l.id);
      owner(tx, n);
      times(n, a, m);
    }),
    async lchmod(): Promise<never> {
      throw Object.assign(
        new Error('lchmod is unavailable on this POSIX volume'),
        { code: 'ERR_METHOD_NOT_IMPLEMENTED' },
      );
    },
    mkdir: (p: unknown, options?: unknown) =>
      v.run('mkdir', (tx: Change) => {
        const o: Options =
            typeof options === 'number' || typeof options === 'string'
              ? { mode: options }
              : opt(options),
          perms = mode(o.mode, 0o777);
        const raw = rawPath(p),
          target = raw.replace(/\/+$/, '') || (raw ? '/' : '');
        if (o.recursive) {
          const loc = tx.resolve(target, { parents: true, mode: perms });
          if (tx.node(loc.id).kind !== 'dir') tx.err('EEXIST', raw);
          return loc.first === undefined
            ? undefined
            : fromRaw(raw.startsWith('/') ? loc.first : loc.first.slice(1));
        }
        const l = tx.resolve(target, { missing: true, follow: false });
        if (l.id !== undefined) tx.err('EEXIST', raw);
        tx.create(l, 'dir', perms);
      }),
    mkdtemp: async (p: unknown, o?: unknown): Promise<string | Buffer> => {
      const prefix = rawPath(p);
      for (;;) {
        const target =
          prefix +
          decode(
            Buffer.from(crypto.getRandomValues(new Uint8Array(6))),
            'base64url',
          ).slice(0, 6);
        try {
          await api.mkdir(asPath(target), 0o700);
          return fromRaw(target, opt(o).encoding);
        } catch (e) {
          if (codeOf(e) !== 'EEXIST') throw e;
        }
      }
    },
    mkdtempDisposable: async (
      p: unknown,
      o?: unknown,
    ): Promise<{
      path: string | Buffer;
      remove: () => Promise<void>;
      [Symbol.asyncDispose]: () => Promise<void>;
    }> => {
      const tmp = await api.mkdtemp(p, o),
        remove = () => api.rm(tmp, { recursive: true, force: true });
      return { path: tmp, remove, [Symbol.asyncDispose]: remove };
    },
    readdir: async (p: unknown, options?: unknown): Promise<Entry[]> =>
      v.inspect('scandir', (tx: Change) => {
        const input = rawPath(p),
          l = tx.resolve(input),
          o = opt(options);
        if (tx.node(l.id).kind !== 'dir') tx.err('ENOTDIR', l.path);
        const result: Entry[] = [];
        walk(tx, l, o.recursive, (s, n, parent) =>
          result.push(
            o.withFileTypes &&
              !(runtime.bun && o.encoding === 'buffer')
              ? new Dirent(
                  fromRaw(s.name, o.encoding),
                  fromRaw(
                    parent.relative ? childPath(input, parent.relative) : input,
                  ),
                  n.mode,
                )
              : fromRaw(s.relative, o.encoding),
          ),
        );
        return result;
      }),
    opendir: async (p: unknown, o?: unknown): Promise<Directory> =>
      new Directory(
        p,
        await api.readdir(p, { ...opt(o), withFileTypes: true }),
      ),
    symlink: (target: unknown, p: unknown, _type?: unknown) =>
      v.run('symlink', (tx: Change) => {
        const raw = rawPath(target);
        if (!raw) tx.err('ENOENT', raw);
        const l = tx.resolve(rawPath(p), { missing: true, follow: false });
        if (l.id !== undefined) tx.err('EEXIST', l.path);
        const n = tx.create(l, 'link', 0o777);
        n.target = raw;
        n.size = raw.length;
      }),
    link: (p: unknown, d: unknown) =>
      v.run('link', (tx: Change) => {
        const a = tx.resolve(rawPath(p), { follow: false }),
          b = tx.resolve(rawPath(d), { follow: false, missing: true }),
          n = tx.edit(a.id);
        if (b.id !== undefined) tx.err('EEXIST', a.path, b.path);
        if (n.kind === 'dir') tx.err('EPERM', a.path, b.path);
        tx.allow(tx.node(b.parent), 3, b.path);
        tx.set(b.parent, b.name, a.id);
        n.links++;
        n.ctime = Date.now();
        tx.touchDir(b.parent);
        tx.changes.push(['rename', b.path, n.id]);
      }),
    unlink: (p: unknown) =>
      v.run('unlink', (tx: Change) => {
        const l = destructive(tx, rawPath(p));
        if (tx.node(l.id).kind === 'dir') tx.err('EISDIR', l.path);
        tx.detach(l);
      }),
    rename: (p: unknown, d: unknown) =>
      v.run('rename', (tx: Change) => {
        const a = destructive(tx, rawPath(p)),
          dest = rawPath(d);
        if (/(?:^|\/)\.{1,2}\/*$/.test(dest)) tx.err('EINVAL', dest);
        const trimmed = dest.replace(/\/+$/, '') || (dest ? '/' : '');
        const b = tx.resolve(trimmed, { missing: true, follow: false }),
          n = tx.node(a.id);
        if (
          trimmed !== dest &&
          (n.kind !== 'dir' || (b.id && tx.node(b.id).kind !== 'dir'))
        )
          tx.err('ENOTDIR', dest);
        if (!a.parent || !b.parent) tx.err('EBUSY', a.path, b.path);
        if (a.id === b.id) return;
        if (n.kind === 'dir' && b.path.startsWith(a.path + '/'))
          tx.err('EINVAL', a.path, b.path);
        tx.removable(a);
        tx.allow(tx.node(b.parent), 3, b.path);
        if (b.id) {
          const dest = tx.node(b.id);
          if (n.kind === 'dir' && dest.kind !== 'dir')
            tx.err('ENOTDIR', a.path, b.path);
          if (n.kind !== 'dir' && dest.kind === 'dir')
            tx.err('EISDIR', a.path, b.path);
          if (dest.kind === 'dir' && tx.list(b.id).size)
            tx.err('ENOTEMPTY', a.path, b.path);
          tx.detach(b);
        }
        tx.set(a.parent, a.name, null);
        tx.set(b.parent, b.name, n.id);
        tx.touchDir(a.parent, n.kind === 'dir' ? -1 : 0);
        tx.touchDir(b.parent, n.kind === 'dir' ? 1 : 0);
        tx.edit(n.id).ctime = Date.now();
        tx.changes.push(['rename', a.path, n.id], ['rename', b.path, n.id]);
      }),
    rm: (p: unknown, o?: Options) => remove(p, o, false),
    rmdir: (p: unknown, o?: Options) => remove(p, o, true),
    truncate: onPath(v, 'truncate', true, (tx, l, len: number = 0) => {
      const n = tx.edit(l.id);
      if (n.kind !== 'file') tx.err('EISDIR', l.path);
      tx.allow(n, 2, l.path);
      tx.changes.push(['change', l.path, n.id]);
      return tx.truncate(n, Math.max(0, len));
    }),
    copyFile: (p: unknown, d: unknown, flag = 0) =>
      v.run('copyfile', (tx: Change) => {
        const a = tx.resolve(rawPath(p)),
          source = tx.node(a.id),
          ex = !!(flag & C.COPYFILE_EXCL);
        const b = tx.resolve(rawPath(d), { missing: true, follow: !ex });
        if (b.id && ex) tx.err('EEXIST', a.path, b.path);
        if (source.kind !== 'file') tx.err('EISDIR', a.path, b.path);
        tx.allow(source, 4, a.path);
        if (a.id === b.id) return;
        cloneFile(tx, source, b);
      }),
    async statfs(p: unknown, o?: StatFsOptions): Promise<object> {
      await api.access(p);
      if (root && statfsRoot) return statfsRoot(root, o);
      const cast = o?.bigint ? BigInt : Number;
      const space = await capacity();
      const free = Math.floor(space.free / 4096);
      const stats = {
        type: 0x01021994,
        bsize: 4096,
        blocks: Math.floor(space.total / 4096),
        bfree: free,
        bavail: free,
        files: v.nodes.size,
        ffree: 0,
      };
      return Object.fromEntries(
        Object.entries(stats).map(([k, n]) => [k, cast(n)]),
      );
    },
    watch: (p: unknown, o?: unknown) => watch(v, p, o),
    stat: statFn('stat'),
    lstat: statFn('lstat'),
    cp: async (
      src: unknown,
      dest: unknown,
      o: CpOptions = {},
    ): Promise<void> => {
      const a = rawPath(src),
        b = rawPath(dest);
      const seen = new Set<number>();
      async function copy(x: string, y: string): Promise<void> {
        if (o.filter && !(await o.filter(fromRaw(x), fromRaw(y)))) return;
        const stat = await (o.dereference ? api.stat : api.lstat)(asPath(x));
        const other = await (o.dereference ? api.stat : api.lstat)(
          asPath(y),
        ).catch((e: unknown) => {
          if (codeOf(e) !== 'ENOENT') throw e;
          return undefined;
        });
        if (other?.ino === stat.ino) throw cpError('EINVAL', x, y);
        if (other && stat.isDirectory() !== other.isDirectory())
          throw cpError(
            stat.isDirectory() ? 'DIR_TO_NON_DIR' : 'NON_DIR_TO_DIR',
            x,
            y,
          );
        if (stat.isFile()) {
          return v.run('cp', (tx: Change) => {
            const src = tx.resolve(x, { follow: !!o.dereference });
            const source = tx.node(src.id);
            if (source.kind !== 'file') tx.err('EINVAL', x);
            tx.allow(source, 4, x);
            tx.resolve(path.dirname(y), { parents: true });
            let entry: Loc = tx.resolve(y, { missing: true, follow: false });
            const visible = o.dereference
              ? tx.resolve(y, { missing: true })
              : entry;
            if (visible.id === src.id) throw cpError('EINVAL', x, y);
            if (visible.id) {
              if (tx.node(visible.id).kind === 'dir')
                throw cpError('NON_DIR_TO_DIR', x, y);
              if (o.force === false) {
                if (o.errorOnExist) throw cpError('EEXIST', x, y);
                return;
              }
              // The visible entry exists, so the unfollowed entry naming it does too.
              const named = entry as Found;
              const keepInode =
                runtime.bun &&
                tx.node(named.id).kind === 'file' &&
                !o.filter &&
                !o.verbatimSymlinks &&
                !o.preserveTimestamps &&
                !o.dereference &&
                !o.mode &&
                !o.errorOnExist;
              if (!keepInode) {
                tx.detach(named);
                entry = { ...named, id: undefined } as Missing;
              }
            } else entry = visible;
            const target = cloneFile(tx, source, entry);
            if (o.preserveTimestamps) {
              target.mtime = source.mtime;
              target.atime = source.atime;
            }
          });
        }
        if (stat.isDirectory()) {
          if (!o.recursive)
            throw Object.assign(errno('EISDIR', 'cp', fromRaw(x)), {
              code: 'ERR_FS_EISDIR',
            });
          if (seen.has(stat.ino)) throw errno('ELOOP', 'cp', fromRaw(x));
          // Check real ancestors, including a destination reached through a symlink.
          for (let ancestor = y; ; ancestor = path.dirname(ancestor)) {
            if (
              (await api.stat(asPath(ancestor), { throwIfNoEntry: false }))
                ?.ino === stat.ino
            )
              throw cpError('EINVAL', x, y);
            if (path.dirname(ancestor) === ancestor) break;
          }
          seen.add(stat.ino);
          await api.mkdir(asPath(y), { recursive: true });
          for (const name of await api.readdir(asPath(x), {
            encoding: 'buffer',
          })) {
            const k = (name as Buffer).toString('latin1');
            await copy(childPath(x, k), childPath(y, k));
          }
          if (!other) await api.chmod(asPath(y), stat.mode & 0o7777);
          seen.delete(stat.ino);
        } else if (stat.isSymbolicLink()) {
          await v.run('cp', (tx: Change) => {
            const src = tx.resolve(x, { follow: false }),
              link = tx.node(src.id);
            if (link.kind !== 'link') tx.err('EINVAL', x);
            const linkTarget = link.target as string;
            const resolved = path.resolve('/', path.dirname(x), linkTarget);
            tx.resolve(path.dirname(y), { parents: true });
            const dest = tx.resolve(y, { follow: false, missing: true });
            if (dest.id === src.id) throw cpError('EINVAL', x, y);
            if (dest.id) {
              const previous = tx.node(dest.id);
              if (previous.kind === 'dir')
                throw cpError('NON_DIR_TO_DIR', x, y);
              if (previous.kind !== 'link') tx.err('EEXIST', y);
              const oldTarget = path.resolve(
                '/',
                path.dirname(y),
                previous.target as string,
              );
              if (tx.node(tx.resolve(x).id).kind === 'dir') {
                const contains = (a: string, b: string) =>
                  a === b || b.startsWith(a.replace(/\/$/, '') + '/');
                if (contains(resolved, oldTarget))
                  throw cpError('EINVAL', x, y);
                if (contains(oldTarget, resolved))
                  throw cpError('SYMLINK_TO_SUBDIRECTORY', x, y);
              }
              tx.detach(dest);
            }
            // A root destination is a directory and was rejected above.
            const result = tx.create(dest as Child | Missing, 'link', 0o777);
            result.target =
              o.verbatimSymlinks || linkTarget.startsWith('/')
                ? linkTarget
                : resolved;
            result.size = result.target.length;
          });
        }
      }
      await copy(a, b);
    },
    glob: async function* (
      pattern: string | string[],
      options?: GlobOptions,
    ): AsyncGenerator<string | Dirent | null> {
      yield* new Glob(api, pattern, options).glob();
    },
  };
  function remove(p: unknown, o: Options | undefined = {}, dirsOnly: boolean) {
    return v.run(dirsOnly ? 'rmdir' : 'rm', (tx: Change) => {
      if (
        dirsOnly &&
        o?.recursive &&
        runtime.rejectsRecursiveRmdir
      )
        throw invalid(
          'recursive rmdir is unavailable',
          'ERR_INVALID_ARG_VALUE',
        );
      let l: Found;
      try {
        l = destructive(tx, rawPath(p));
      } catch (e) {
        if (!dirsOnly && o?.force && codeOf(e) === 'ENOENT') return;
        throw e;
      }
      const n = tx.node(l.id);
      if (!l.parent) tx.err('EBUSY', l.path);
      if (dirsOnly && n.kind !== 'dir') tx.err('ENOTDIR', l.path);
      if (n.kind === 'dir') {
        if (!dirsOnly && !o?.recursive)
          throw Object.assign(errno('EISDIR', 'rm', fromRaw(l.path)), {
            code: 'ERR_FS_EISDIR',
          });
        if (!o?.recursive && tx.list(l.id).size) tx.err('ENOTEMPTY', l.path);
        const children: (Child & { relative: string })[] = [];
        walk(tx, l, true, (s) => children.push(s));
        for (const s of children.reverse()) tx.detach(s);
      }
      tx.detach(l);
    });
  }
  return api;
}
export type Namespace = ReturnType<typeof namespace>;
