// VERIFIED: The mounted volume. Volume.run admits one mutation at a time: it stages inode and entry edits in a Change, writes
// new chunks and publishes them in one dbsonl batch, so every entry point shares one publication order. Volume.inspect
// serves reads from the committed in-memory view and pins the chunks a read uses. One writer queue instead of
// per-path locks, because rename, link and cp touch several paths and a single queue needs no lock ordering.
import { Buffer, credentials, EventEmitter, runtime } from '#host';
import {
  openDbsonl,
  createMemoryBackend,
  type Backend,
  type Dbsonl,
  type Mutation,
  type Release,
} from 'defuss-dbsonl';
import type { StorageAdapter, StorageFile } from 'defuss-storage';
import {
  parts,
  clip,
  slotOf,
  blobNames,
  validSlot,
  type Slot,
} from './extents.ts';
import { C, codeOf, errno, fromRaw, integer, type Code } from './posix.ts';
import type { MountOptions } from './types.ts';

export type Kind = 'file' | 'dir' | 'link';
/** One `i:<ino>` record. Files carry a revision, symlinks a target; blocks maps slot numbers to chunks. */
export interface Inode {
  id: number;
  kind: Kind;
  mode: number;
  uid: number;
  gid: number;
  links: number;
  size: number;
  blocks: Record<string, Slot>;
  revision?: string;
  target?: string;
  atime: number;
  mtime: number;
  ctime: number;
  birthtime: number;
}
interface Header {
  format: number;
  uuid: string;
  chunkSize: number;
}
/** Database values: the header, inode records and directory entries (child inode IDs). */
type Value = Header | Inode | number;
/** A resolved non-root entry. */
export interface Child {
  id: number;
  parent: number;
  name: string;
  path: string;
  first?: string;
}
/** The root, also reached through `..` or symlinks. */
export interface Root {
  id: number;
  parent?: undefined;
  name?: undefined;
  path: string;
  first?: string;
}
export type Found = Child | Root;
/** An absent final component that resolve({ missing: true }) may create. */
export interface Missing {
  id?: undefined;
  parent: number;
  name: string;
  path: string;
  first?: undefined;
}
export type Loc = Found | Missing;
export interface ResolveOptions {
  follow?: boolean;
  missing?: boolean;
  parents?: boolean;
  mode?: number;
}
/** A committed namespace event: [type, virtual path, inode]. */
export type Event = [type: 'rename' | 'change', path: string, id: number];

const HEADER = 'volume';
const dirKey = (parent: number, name: string) => 'd:' + parent + ':' + name;
const inodeKey = (id: number) => 'i:' + id;
const mapCode: Record<string, Code> = {
  QUOTA_EXCEEDED: 'ENOSPC',
  PERMISSION_DENIED: 'EACCES',
  QUEUE_FULL: 'EBUSY',
  IO_ERROR: 'EIO',
};
function mapped(code: unknown): Code | undefined {
  return typeof code === 'string' && Object.hasOwn(mapCode, code)
    ? mapCode[code]
    : undefined;
}
function fresh(
  id: number,
  kind: Kind,
  mode: number,
  uid: number,
  gid: number,
): Inode {
  const now = Date.now();
  return {
    id,
    kind,
    mode: mode | { file: C.S_IFREG, dir: C.S_IFDIR, link: C.S_IFLNK }[kind],
    uid,
    gid,
    links: kind === 'dir' ? 2 : 1,
    size: 0,
    blocks: {},
    ...(kind === 'file' && { revision: crypto.randomUUID() }),
    atime: now,
    mtime: now,
    ctime: now,
    birthtime: now,
  };
}

export class Volume {
  nodes = new Map<number, Inode>();
  dirs = new Map<number, Map<string, number>>();
  refs = new Map<string, number>();
  opens = new Map<number, number>();
  activeReads = new Set<Promise<unknown>>();
  handleTasks = new Set<Promise<unknown>>();
  events = new EventEmitter();
  tail: Promise<unknown> = Promise.resolve();
  next = 2;
  backend: Backend;
  db: Dbsonl<Value>;
  release: Release;
  storage: StorageAdapter;
  uid: number;
  gid: number;
  groups: number[];
  mask: number;
  chunk = 0;
  prefix = '';
  closing?: Promise<void>;
  uncertain?: unknown;
  constructor(
    backend: Backend,
    db: Dbsonl<Value>,
    release: Release,
    opts: MountOptions,
  ) {
    this.backend = backend;
    this.db = db;
    this.release = release;
    this.storage = backend.storage;
    const host = credentials();
    this.uid = opts.uid ?? host.uid;
    this.gid = opts.gid ?? host.gid;
    this.groups = opts.groups ?? host.groups ?? [this.gid];
    this.mask = opts.umask ?? host.umask;
    this.events.setMaxListeners(0);
  }
  /** openRoot opens the entry's persistent backend: a native directory on Node and Bun, an OPFS namespace in browsers. */
  static async mount(
    opts: MountOptions,
    openRoot: (root: string) => Promise<Backend>,
  ): Promise<Volume> {
    if (opts.root && opts.backend)
      throw new TypeError('choose a root or backend');
    const backend =
      opts.backend ??
      (opts.root ? await openRoot(opts.root) : createMemoryBackend());
    const release = await backend.coordinator.acquire(
      'defuss-vfs-mount',
      false,
      undefined,
      true,
    );
    if (!release) throw errno('EBUSY', 'mount', opts.root);
    let db: Dbsonl<Value> | undefined;
    try {
      db = await openDbsonl<Value>(backend, 'vfs', { create: true });
      const v = new Volume(backend, db, release, opts);
      await v.load(opts.chunkSize);
      return v;
    } catch (error) {
      try {
        await db?.close();
      } finally {
        await release();
      }
      throw error;
    }
  }
  async load(chunkSize?: number): Promise<void> {
    let head = (await this.db.get(HEADER)).value as Header | undefined;
    if (!head) {
      if ((await this.db.stats()).count) throw errno('EIO', 'mount');
      integer(chunkSize ?? 262144, 'chunkSize', 16777216);
      if (chunkSize !== undefined && chunkSize < 512)
        throw new RangeError('chunkSize must be at least 512');
      head = {
        format: 2,
        uuid: crypto.randomUUID(),
        chunkSize: chunkSize ?? 262144,
      };
      await this.db.batch([
        { operation: 'put', key: HEADER, value: head },
        {
          operation: 'put',
          key: 'i:1',
          value: fresh(1, 'dir', 0o777 & ~this.mask, this.uid, this.gid),
        },
      ]);
    }
    if (
      ![1, 2].includes(head.format) ||
      (chunkSize !== undefined && head.chunkSize !== chunkSize)
    )
      throw errno('EINVAL', 'mount');
    if (
      !/^[a-f0-9-]{36}$/.test(head.uuid) ||
      !Number.isSafeInteger(head.chunkSize) ||
      head.chunkSize < 512 ||
      head.chunkSize > 16777216
    )
      throw errno('EIO', 'mount');
    this.chunk = head.chunkSize;
    this.prefix = 'vb-' + head.uuid + '-';
    const snapshot = await this.db.beginRead();
    try {
      for await (const { key, value, revision } of snapshot.scan()) {
        if (key.startsWith('i:')) {
          const node = value as Inode;
          if (
            inodeKey(node.id) !== key ||
            !Number.isSafeInteger(node.id) ||
            node.id < 1 ||
            !['file', 'dir', 'link'].includes(node.kind) ||
            !Number.isSafeInteger(node.size) ||
            node.size < 0
          )
            throw errno('EIO', 'mount');
          for (const [slot, b] of Object.entries(node.blocks)) {
            if (
              !/^(0|[1-9][0-9]*)$/.test(slot) ||
              !validSlot(b, this.prefix, this.chunk) ||
              Number(slot) * this.chunk + b.length > node.size
            )
              throw errno('EIO', 'mount');
          }
          if (node.kind === 'file' && node.revision === undefined)
            node.revision =
              'legacy-' + head.uuid + '-' + node.id + '-' + String(revision);
          if (
            node.kind === 'file' &&
            (typeof node.revision !== 'string' || !node.revision)
          )
            throw errno('EIO', 'mount');
          this.nodes.set(node.id, node);
          this.next = Math.max(this.next, node.id + 1);
          for (const name of blobNames(node)) this.ref(name, 1);
        } else if (key.startsWith('d:')) {
          const i = key.indexOf(':', 2);
          this.setEntry(+key.slice(2, i), key.slice(i + 1), value as number);
        }
      }
    } finally {
      await snapshot.close();
    }
    if (this.nodes.get(1)?.kind !== 'dir') throw errno('EIO', 'mount');
    for (const [parent, children] of this.dirs) {
      if (this.nodes.get(parent)?.kind !== 'dir') throw errno('EIO', 'mount');
      for (const [name, id] of children)
        if (!name || !this.nodes.has(id)) throw errno('EIO', 'mount');
    }
    const stored = new Set(await this.storage.list());
    for (const name of this.refs.keys())
      if (!stored.has(name)) throw errno('EIO', 'mount');
    if (head.format === 1)
      await this.db.batch([
        { operation: 'put', key: HEADER, value: { ...head, format: 2 } },
      ]);
    for (const n of this.nodes.values())
      if (n.links === 0) await this.run('recover', (tx) => tx.drop(n.id));
    await this.collect();
  }
  ref(name: string, delta: number): void {
    const count = (this.refs.get(name) ?? 0) + delta;
    if (count) this.refs.set(name, count);
    else this.refs.delete(name);
  }
  setEntry(id: number, name: string, value: number | null): void {
    let dir = this.dirs.get(id);
    if (value === null) {
      dir?.delete(name);
      return;
    }
    if (!dir) this.dirs.set(id, (dir = new Map()));
    dir.set(name, value);
  }
  async collect(): Promise<number> {
    let removed = 0;
    for (const name of await this.storage.list()) {
      if (
        name.startsWith(this.prefix) &&
        !this.refs.has(name) &&
        (await this.storage.remove(name))
      )
        removed++;
    }
    return removed;
  }
  inspect<R>(op: string, fn: (tx: Change) => R, admitted = false): R {
    if (!admitted && this.closing) throw errno('EBADF', op);
    if (this.uncertain)
      throw errno('EIO', op, undefined, undefined, this.uncertain);
    return fn(new Change(this, op));
  }
  track<T>(
    task: T | PromiseLike<T>,
    group: Set<Promise<unknown>> = this.activeReads,
  ): Promise<T> {
    const pending = Promise.resolve(task);
    group.add(pending);
    const done = () => group.delete(pending);
    pending.then(done, done);
    return pending;
  }
  pin(n: Inode, offset = 0, length = n.size): Set<string> {
    const names = new Set(
      length > 0
        ? blobNames(
            n,
            Math.floor(offset / this.chunk),
            Math.floor(
              (offset + Math.min(n.size - offset, length) - 1) / this.chunk,
            ),
          )
        : [],
    );
    for (const name of names) this.ref(name, 1);
    return names;
  }
  async unpin(names: Iterable<string>): Promise<void> {
    const garbage: string[] = [];
    for (const name of names) {
      this.ref(name, -1);
      if (!this.refs.has(name) && !this.closing && !this.uncertain)
        garbage.push(name);
    }
    // Removal is admitted while this mount owns the backend. Orphans can be retried by collect().
    if (garbage.length) await this.track(this.removeRetired(garbage));
  }
  async removeRetired(names: string[]): Promise<void> {
    for (let i = 0; i < names.length; i += 16)
      await Promise.all(
        names
          .slice(i, i + 16)
          .map((name) => this.storage.remove(name).catch(() => {})),
      );
  }
  readPinned(
    tx: Change,
    n: Inode,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    const pins = this.pin(n, offset, length);
    return this.track(
      tx.read(n, offset, length).finally(() => this.unpin(pins)),
    );
  }
  run<R>(
    op: string,
    fn: (tx: Change) => R | PromiseLike<R>,
    admitted = false,
  ): Promise<R> {
    if (!admitted && this.closing) return Promise.reject(errno('EBADF', op));
    const task = this.tail.then(async () => {
      if (this.uncertain)
        throw errno('EIO', op, undefined, undefined, this.uncertain);
      const tx = new Change(this, op);
      try {
        const result = await fn(tx);
        await tx.commit();
        return result;
      } catch (error) {
        if (codeOf(error) === 'COMMIT_UNCERTAIN') this.uncertain = error;
        if (!this.uncertain)
          for (const name of tx.staged)
            await this.storage.remove(name).catch(() => {});
        const code = mapped(codeOf(error));
        if (code) throw errno(code, op, undefined, undefined, error);
        throw error;
      }
    });
    this.tail = task.catch(() => {});
    return task;
  }
  close(): Promise<void> {
    if (!this.closing)
      this.closing = (async () => {
        await Promise.allSettled(this.handleTasks);
        await this.tail;
        this.events.emit('unmount');
        await Promise.allSettled(this.activeReads);
        try {
          await this.db.close();
        } finally {
          await this.release();
        }
      })();
    return this.closing;
  }
}

interface Entry {
  id: number;
  name: string;
  value: number | null;
}
export class Change {
  nodes = new Map<number, Inode | null>();
  entries = new Map<string, Entry>();
  staged = new Set<string>();
  after: (() => void)[] = [];
  changes: Event[] = [];
  /** Set by handle and path reads: atime then publishes outside this change. */
  snapshot = false;
  v: Volume;
  op: string;
  constructor(v: Volume, op: string) {
    this.v = v;
    this.op = op;
  }
  err(code: Code, p?: string, d?: string): never {
    throw errno(
      code,
      this.op,
      p === undefined ? undefined : fromRaw(p),
      d === undefined ? undefined : fromRaw(d),
    );
  }
  /** The current inode; callers pass an ID they resolved, so it is live in this change. */
  node(id: number): Inode {
    return (
      this.nodes.has(id) ? this.nodes.get(id) : this.v.nodes.get(id)
    ) as Inode;
  }
  edit(id: number): Inode {
    if (!this.nodes.has(id)) this.nodes.set(id, structuredClone(this.node(id)));
    return this.nodes.get(id) as Inode;
  }
  drop(id: number): void {
    this.nodes.set(id, null);
  }
  entry(id: number, name: string): number | null | undefined {
    const k = dirKey(id, name);
    return this.entries.has(k)
      ? this.entries.get(k)?.value
      : this.v.dirs.get(id)?.get(name);
  }
  set(id: number, name: string, value: number | null): void {
    this.entries.set(dirKey(id, name), { id, name, value });
  }
  list(id: number): Map<string, number> {
    const dir = new Map(this.v.dirs.get(id));
    for (const e of this.entries.values())
      if (e.id === id) {
        if (e.value === null) dir.delete(e.name);
        else dir.set(e.name, e.value);
      }
    return dir;
  }
  allow(n: Inode, bits: number, p?: string): void {
    if (!bits) return;
    if (this.v.uid === 0) {
      if (bits & 1 && n.kind !== 'dir' && !(n.mode & 0o111))
        this.err('EACCES', p);
      return;
    }
    const shift =
      this.v.uid === n.uid
        ? 6
        : this.v.gid === n.gid || this.v.groups.includes(n.gid)
          ? 3
          : 0;
    if (((n.mode >> shift) & bits) !== bits) this.err('EACCES', p);
  }
  resolve(p: string, o: ResolveOptions & { missing: true }): Loc;
  resolve(p: string, o?: ResolveOptions): Found;
  resolve(
    p: string,
    {
      follow = true,
      missing = false,
      parents = false,
      mode = 0o777,
    }: ResolveOptions = {},
  ): Loc {
    if (!p.length) this.err('ENOENT', p);
    let parts = p.split('/').filter(Boolean);
    if (p.endsWith('/')) parts.push('.');
    let names: string[] = [],
      ids = [1],
      jumps = 0,
      protectedParts = 0,
      danglingCode: Code | undefined,
      first: string | undefined;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i],
        parent = ids[ids.length - 1],
        dir = this.node(parent);
      if (dir.kind !== 'dir') this.err('ENOTDIR', p);
      this.allow(dir, 1, p);
      if (name === '.') continue;
      if (name === '..') {
        if (names.length) {
          names.pop();
          ids.pop();
        }
        continue;
      }
      if (name.length > 255) this.err('ENAMETOOLONG', p);
      let id = this.entry(parent, name);
      const path = '/' + [...names, name].join('/');
      if (!id) {
        if (parents) {
          // Set together with protectedParts by the link jump that protects this component.
          if (i < protectedParts) this.err(danglingCode as Code, p);
          id = this.create({ parent, name, path }, 'dir', mode).id;
          first ??= path;
        } else if (missing && i === parts.length - 1)
          return { parent, name, path };
        else this.err('ENOENT', p);
      }
      const n = this.node(id);
      if (n.kind === 'link' && (follow || i !== parts.length - 1)) {
        if (++jumps > 40) this.err('ELOOP', p);
        const target = n.target as string;
        if (target.startsWith('/')) {
          names = [];
          ids = [1];
        }
        const rest = parts.slice(i + 1);
        const targetParts = target
          .split('/')
          .filter(Boolean)
          .concat(target.endsWith('/') ? ['.'] : []);
        if (i >= protectedParts)
          danglingCode = runtime.bun
            ? rest.length
              ? 'ENOENT'
              : 'EEXIST'
            : rest.length
              ? 'ENOTDIR'
              : 'ENOENT';
        protectedParts =
          targetParts.length + Math.max(0, protectedParts - i - 1);
        parts = targetParts.concat(rest);
        i = -1;
      } else {
        names.push(name);
        ids.push(id);
      }
    }
    const id = ids[ids.length - 1],
      path = '/' + names.join('/');
    return names.length
      ? {
          id,
          parent: ids[ids.length - 2],
          name: names[names.length - 1],
          path,
          first,
        }
      : { id, path, first };
  }
  create(
    loc: { parent: number; name: string; path: string },
    kind: Kind,
    perms: number,
  ): Inode {
    this.allow(this.node(loc.parent), 3, loc.path);
    const n = fresh(
      this.v.next++,
      kind,
      perms & ~(kind === 'link' ? 0 : this.v.mask),
      this.v.uid,
      this.v.gid,
    );
    this.nodes.set(n.id, n);
    this.set(loc.parent, loc.name, n.id);
    this.touchDir(loc.parent, kind === 'dir' ? 1 : 0);
    this.changes.push(['rename', loc.path, n.id]);
    return n;
  }
  touchDir(id: number, delta = 0): void {
    const n = this.edit(id);
    n.links += delta;
    n.mtime = n.ctime = Date.now();
  }
  removable(loc: Child): void {
    const dir = this.node(loc.parent),
      n = this.node(loc.id);
    this.allow(dir, 3, loc.path);
    if (
      dir.mode & 0o1000 &&
      this.v.uid !== 0 &&
      dir.uid !== this.v.uid &&
      n.uid !== this.v.uid
    )
      this.err('EPERM', loc.path);
  }
  detach(loc: Found): void {
    if (!loc.parent) this.err('EBUSY', loc.path);
    this.removable(loc);
    const n = this.edit(loc.id);
    this.set(loc.parent, loc.name, null);
    this.touchDir(loc.parent, n.kind === 'dir' ? -1 : 0);
    n.links = n.kind === 'dir' ? 0 : n.links - 1;
    n.ctime = Date.now();
    if (!n.links && !this.v.opens.has(n.id)) this.drop(n.id);
    this.changes.push(['rename', loc.path, loc.id]);
  }
  touchContent(n: Inode): void {
    n.revision = crypto.randomUUID();
    n.mtime = n.ctime = Date.now();
  }
  async readBlock(slot: Slot, start: number, target: Buffer): Promise<void> {
    if (!slot.parts) {
      const length = Math.min(slot.length - start, target.length);
      if (length > 0)
        await this.readBlob(slot.name, start, target.subarray(0, length));
      return;
    }
    // Independent extents fill disjoint slices. Drain each group even when one read fails.
    const ranges = parts(slot).flatMap(
      (p) => clip(p, start, start + target.length) ?? [],
    );
    for (let i = 0; i < ranges.length; i += 4) {
      const group = ranges.slice(i, i + 4);
      const results = await Promise.allSettled(
        group.map((p) =>
          this.readBlob(
            p.name,
            p.offset,
            target.subarray(p.at - start, p.at - start + p.length),
          ),
        ),
      );
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
    }
  }
  async readBlob(name: string, offset: number, target: Buffer): Promise<void> {
    let file: StorageFile | undefined;
    try {
      file = await this.v.storage.open(name, { readOnly: true });
      const length = target.length;
      for (let at = 0; at < length; at += file.maxReadBytes) {
        const part = target.subarray(
          at,
          Math.min(length, at + file.maxReadBytes),
        );
        if ((await file.readInto(offset + at, part)) !== part.length)
          this.err('EIO');
      }
    } catch (e) {
      if (codeOf(e) === 'NOT_FOUND') this.err('EIO');
      const code = mapped(codeOf(e));
      if (code) throw errno(code, this.op, undefined, undefined, e);
      throw e;
    } finally {
      await file?.close();
    }
  }
  async save(bytes: Buffer): Promise<{ name: string; length: number }> {
    const name = this.v.prefix + crypto.randomUUID();
    const f = await this.v.storage.open(name, {
      create: true,
      exclusive: true,
    });
    this.staged.add(name);
    try {
      for (let i = 0; i < bytes.length; i += this.v.backend.writeChunkBytes)
        await f.write(i, bytes.subarray(i, i + this.v.backend.writeChunkBytes));
      await f.flush();
    } finally {
      await f.close();
    }
    return { name, length: bytes.length };
  }
  async read(n: Inode, position: number, length: number): Promise<Buffer> {
    const out = Buffer.alloc(Math.max(0, Math.min(length, n.size - position)));
    const chunk = this.v.chunk;
    for (let i = 0; i < out.length; ) {
      const at = position + i,
        slot = Math.floor(at / chunk),
        offset = at % chunk,
        amount = Math.min(out.length - i, chunk - offset);
      if (n.blocks[slot])
        await this.readBlock(
          n.blocks[slot],
          offset,
          out.subarray(i, i + amount),
        );
      i += amount;
    }
    return out;
  }
  async write(n: Inode, position: number, data: Buffer): Promise<void> {
    integer(position + data.length, 'file size');
    if (!data.length) return;
    const chunk = this.v.chunk;
    for (let i = 0; i < data.length; ) {
      const at = position + i,
        slot = Math.floor(at / chunk),
        offset = at % chunk,
        amount = Math.min(chunk - offset, data.length - i);
      const old: Slot | undefined = n.blocks[slot];
      const end = offset + amount;
      const input = data.subarray(i, i + amount);
      if (offset === 0 && end >= (old?.length ?? 0)) {
        n.blocks[slot] = await this.save(input);
      } else {
        // Keep large sequential blobs intact. Only the two boundary pages need old bytes.
        const page = Math.min(chunk, 16384);
        const start = Math.floor(offset / page) * page;
        const stop = Math.min(
          Math.ceil(end / page) * page,
          Math.max(end, old?.length ?? 0),
        );
        const bytes = Buffer.alloc(stop - start);
        if (old && start < offset)
          await this.readBlock(old, start, bytes.subarray(0, offset - start));
        if (old && end < stop)
          await this.readBlock(old, end, bytes.subarray(end - start));
        input.copy(bytes, offset - start);
        const saved = await this.save(bytes);
        const previous = parts(old);
        n.blocks[slot] = slotOf([
          ...previous.flatMap((p) => clip(p, 0, start) ?? []),
          { ...saved, at: start, offset: 0 },
          ...previous.flatMap((p) => clip(p, stop, chunk) ?? []),
        ]) as Slot;
      }
      i += amount;
    }
    n.size = Math.max(n.size, position + data.length);
    this.touchContent(n);
  }
  async truncate(n: Inode, size: number): Promise<void> {
    integer(size, 'size');
    const c = this.v.chunk;
    if (size < n.size) {
      for (const k of Object.keys(n.blocks))
        if (+k * c >= size) delete n.blocks[k];
      const ref: Slot | undefined = n.blocks[Math.floor(size / c)];
      if (ref && size % c < ref.length) {
        const kept = slotOf(
          parts(ref).flatMap((p) => clip(p, 0, size % c) ?? []),
        );
        if (kept) n.blocks[Math.floor(size / c)] = kept;
        else delete n.blocks[Math.floor(size / c)];
      }
    }
    n.size = size;
    this.touchContent(n);
  }
  async commit(): Promise<void> {
    const ops: Mutation<Value>[] = [],
      garbage = new Set(this.staged);
    for (const [id, n] of this.nodes)
      ops.push(
        n
          ? { operation: 'put', key: inodeKey(id), value: n }
          : { operation: 'delete', key: inodeKey(id) },
      );
    for (const [key, e] of this.entries)
      ops.push(
        e.value === null
          ? { operation: 'delete', key }
          : { operation: 'put', key, value: e.value },
      );
    if (this.staged.size) await this.v.backend.coordinator.syncDirectory();
    if (ops.length) await this.v.db.batch(ops);
    for (const [id, n] of this.nodes) {
      const old = this.v.nodes.get(id);
      if (old)
        for (const name of blobNames(old)) {
          this.v.ref(name, -1);
          garbage.add(name);
        }
      if (n) {
        this.v.nodes.set(id, n);
        for (const name of blobNames(n)) this.v.ref(name, 1);
      } else {
        this.v.nodes.delete(id);
        this.v.dirs.delete(id);
      }
    }
    for (const e of this.entries.values())
      this.v.setEntry(e.id, e.name, e.value);
    this.staged.clear();
    for (const fn of this.after) fn();
    for (const event of this.changes) this.v.events.emit('change', ...event);
    for (const name of garbage)
      if (!this.v.refs.has(name))
        await this.v.storage.remove(name).catch(() => {});
  }
}
