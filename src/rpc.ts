// VERIFIED: The object API (keys are relative file paths; conditional writes compare content revisions inside the publishing
// transaction) and the defuss-rpc facade. The facade passes values and leased handle tokens only, because callbacks,
// streams and FileHandle identity cannot cross the wire.
import { Buffer } from '#host';
import type { Change, Inode, Volume } from './engine.ts';
import type { VirtualHandle } from './io.ts';
import type { Namespace } from './namespace.ts';
import {
  rawPath,
  fromRaw,
  integer,
  errno,
  invalid,
  view,
  codeOf,
  type Dirent,
  type Stats,
} from './posix.ts';
import type { ObjectHead, ObjectPage } from './types.ts';

// WHY any: the RPC facade forwards each namespace method's own overloads; RpcAPI in types.ts states them.
type AnyFn = (...args: any[]) => any;
export interface Conditions {
  ifAbsent?: boolean;
  ifMatch?: string;
}

export function key(value: unknown, prefix = false): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    (!prefix && !value) ||
    value.startsWith('/') ||
    value.includes('\0') ||
    value
      .split('/')
      .some(
        (part, i, a) =>
          part === '.' ||
          part === '..' ||
          (!part && !(prefix && i === a.length - 1)),
      )
  )
    throw invalid('expected a relative object key', 'ERR_INVALID_ARG_VALUE');
  return rawPath(value);
}
export function head(raw: string, n: Inode): ObjectHead {
  return {
    key: fromRaw(raw),
    size: n.size,
    mtimeMs: n.mtime,
    ino: n.id,
    revision: n.revision as string,
  };
}
function validateConditions({ ifAbsent, ifMatch }: Conditions): void {
  if (
    ifMatch !== undefined &&
    (typeof ifMatch !== 'string' || !ifMatch || ifAbsent)
  )
    throw invalid(
      'ifMatch requires a nonempty revision and excludes ifAbsent',
      'ERR_INVALID_ARG_VALUE',
    );
}
function checkRevision(node: Inode | undefined, expected?: string): void {
  if (expected !== undefined && node?.revision !== expected)
    throw Object.assign(
      new Error('PRECONDITION_FAILED: object revision does not match'),
      { code: 'PRECONDITION_FAILED', status: 412 },
    );
}
function checkCurrent(tx: Change, k: string, ifMatch?: string): void {
  if (ifMatch === undefined) return;
  let node;
  try {
    node = tx.node(tx.resolve(k).id);
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') throw e;
  }
  checkRevision(node, ifMatch);
}
export function destination(tx: Change, k: string, conditions: Conditions) {
  const { ifAbsent, ifMatch } = conditions;
  validateConditions(conditions);
  checkCurrent(tx, k, ifMatch);
  const i = k.lastIndexOf('/');
  if (i >= 0) tx.resolve(k.slice(0, i), { parents: true });
  const l = tx.resolve(k, { missing: true, follow: !ifAbsent });
  if (l.id && ifAbsent) tx.err('EEXIST', k);
  const n =
    l.id === undefined ? tx.create(l, 'file', 0o666) : tx.edit(l.id);
  if (n.kind !== 'file') tx.err('EISDIR', k);
  if (l.id) tx.allow(n, 2, k);
  return { n, l };
}
export function objectApi(v: Volume) {
  async function getWithMetadata(
    name: string,
    { offset = 0, length }: { offset?: number; length?: number } = {},
  ): Promise<{ metadata: ObjectHead; data: Uint8Array }> {
    const k = key(name);
    integer(offset, 'offset');
    if (length !== undefined) integer(length, 'length');
    return v.inspect('get', async (tx: Change) => {
      const n = tx.node(tx.resolve(k).id);
      if (n.kind !== 'file') tx.err('EISDIR', k);
      tx.allow(n, 4, k);
      const data = await v.readPinned(
        tx,
        n,
        offset,
        length ?? Math.max(0, n.size - offset),
      );
      return {
        metadata: head(k, n),
        data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      };
    });
  }
  return {
    getWithMetadata,
    async put(
      name: string,
      data: string | ArrayBufferView,
      conditions: Conditions = {},
    ): Promise<ObjectHead> {
      const k = key(name),
        bytes = typeof data === 'string' ? Buffer.from(data) : view(data);
      return v.run('put', async (tx) => {
        const { n, l } = destination(tx, k, conditions);
        n.blocks = {};
        n.size = 0;
        if (bytes.length) await tx.write(n, 0, bytes);
        else tx.touchContent(n);
        tx.changes.push(['change', l.path, n.id]);
        return head(k, n);
      });
    },
    async get(
      name: string,
      options?: { offset?: number; length?: number },
    ): Promise<Uint8Array> {
      return (await getWithMetadata(name, options)).data;
    },
    async head(name: string): Promise<ObjectHead> {
      const k = key(name);
      return v.inspect('head', (tx: Change) => {
        const n = tx.node(tx.resolve(k).id);
        if (n.kind !== 'file') tx.err('EISDIR', k);
        return head(k, n);
      });
    },
    async delete(
      name: string,
      { ifMatch }: { ifMatch?: string } = {},
    ): Promise<boolean> {
      validateConditions({ ifMatch });
      const k = key(name);
      return v.run('delete', (tx: Change) => {
        let l;
        try {
          l = tx.resolve(k, { follow: false });
        } catch (e) {
          if (codeOf(e) === 'ENOENT') {
            checkRevision(undefined, ifMatch);
            return false;
          }
          throw e;
        }
        if (tx.node(l.id).kind === 'dir') tx.err('EISDIR', k);
        checkCurrent(tx, k, ifMatch);
        tx.detach(l);
        return true;
      });
    },
    async list({
      prefix = '',
      after = '',
      limit = 1000,
    }: {
      prefix?: string;
      after?: string | null;
      limit?: number;
    } = {}): Promise<ObjectPage> {
      const prefixRaw = key(prefix, true),
        cursor = after ? key(after) : '';
      integer(limit, 'limit', 10000);
      if (!limit) throw new RangeError('limit must be positive');
      return v.inspect('list', (tx) => {
        const objects: ObjectHead[] = [];
        function* children(id: number, base: string): Generator<ObjectHead> {
          tx.allow(tx.node(id), 5, base);
          const names: [string, Inode][] = [];
          for (const [name, i] of tx.list(id)) {
            if (rawPath(fromRaw(name)) !== name) continue;
            const n = tx.node(i);
            if (n.kind === 'dir') names.push([base + name + '/', n]);
            else if (n.kind === 'file') names.push([base + name, n]);
          }
          names.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
          for (const [p, n] of names) {
            if (n.kind === 'dir') {
              if (
                (prefixRaw.startsWith(p) || p.startsWith(prefixRaw)) &&
                (p > cursor || cursor.startsWith(p))
              )
                yield* children(n.id, p);
            } else if (p.startsWith(prefixRaw) && p > cursor) yield head(p, n);
          }
        }
        for (const item of children(1, '')) {
          objects.push(item);
          if (objects.length > limit) break;
        }
        const more = objects.length > limit;
        if (more) objects.pop();
        return {
          objects,
          nextAfter: more ? (objects.at(-1) as ObjectHead).key : null,
        };
      });
    },
  };
}
type EntryType = 'file' | 'directory' | 'symlink';
const statDto = (s: Stats | Stats<bigint> | undefined) =>
  s === undefined
    ? undefined
    : {
        ...s,
        type: (s.isFile()
          ? 'file'
          : s.isDirectory()
            ? 'directory'
            : 'symlink') as EntryType,
      };
const dirDto = (e: Dirent<string | Buffer>) => ({
  name: e.name,
  parentPath: e.parentPath,
  type: (e.isFile()
    ? 'file'
    : e.isDirectory()
      ? 'directory'
      : 'symlink') as EntryType,
});
// Only data and opaque references cross this boundary. Never dispatch a caller-supplied property.
export function rpcFacade(
  v: Volume,
  fs: Namespace,
  objectMethods: ReturnType<typeof objectApi>,
) {
  const rpc: Record<string, AnyFn> = { ...objectMethods },
    leases = new Map<string, { h: VirtualHandle; until: number }>();
  const ttl = 300000,
    capacity = 256;
  let reservations = 0;
  const cleanup = async () => {
    const now = Date.now();
    for (const [token, t] of leases)
      if (t.until <= now) {
        leases.delete(token);
        await t.h.close().catch(() => {});
      }
  };
  const timer = setInterval(() => cleanup().catch(() => {}), 30000);
  // Node and Bun: the sweep keeps no process alive. Browser timers are plain numbers.
  (timer as { unref?(): void }).unref?.();
  v.events.once('unmount', () => {
    clearInterval(timer);
    leases.clear();
  });
  function use(token: string): VirtualHandle {
    const t = leases.get(token);
    if (!t || t.until <= Date.now()) throw errno('EBADF', 'handle');
    t.until = Date.now() + ttl;
    return t.h;
  }
  const forwarded = fs as unknown as Record<string, AnyFn>;
  for (const name of [
    'access',
    'copyFile',
    'cp',
    'mkdir',
    'mkdtemp',
    'realpath',
    'rename',
    'link',
    'symlink',
    'readlink',
    'unlink',
    'rm',
    'rmdir',
    'chmod',
    'chown',
    'lchown',
    'lutimes',
    'utimes',
    'truncate',
    'statfs',
    'writeFile',
    'appendFile',
  ]) {
    rpc[name] = async (...args: unknown[]) => forwarded[name](...args);
  }
  rpc.readFile = async (...args: Parameters<Namespace['readFile']>) => {
    const r = await fs.readFile(...args);
    return typeof r === 'string' ? r : new Uint8Array(r);
  };
  for (const name of ['lstat', 'stat'] as const)
    rpc[name] = async (p: unknown, o?: { bigint?: boolean }) =>
      statDto(await fs[name](p, o));
  rpc.readdir = async (p: unknown, o?: { withFileTypes?: boolean }) => {
    const a = await fs.readdir(p, o);
    return o?.withFileTypes
      ? a.map((e) =>
          ArrayBuffer.isView(e)
            ? new Uint8Array(e)
            : dirDto(e as Dirent<string | Buffer>),
        )
      : a;
  };
  rpc.glob = async function* (
    pattern: string | string[],
    o?: { withFileTypes?: boolean },
  ) {
    for await (const m of fs.glob(pattern, o))
      yield o?.withFileTypes ? dirDto(m as Dirent) : m;
  };
  rpc.watch = async function* (p: unknown, o?: unknown) {
    yield* fs.watch(p, o);
  };
  rpc.open = async (...args: Parameters<Namespace['open']>) => {
    if (leases.size + reservations >= capacity) throw errno('EBUSY', 'open');
    reservations++;
    try {
      const h = await fs.open(...args),
        token = crypto.randomUUID();
      leases.set(token, { h, until: Date.now() + ttl });
      return token;
    } finally {
      reservations--;
    }
  };
  rpc.close = async (token: string) => {
    const h = use(token);
    await h.close();
    leases.delete(token);
  };
  rpc.read = async (
    token: string,
    length: number,
    position: number | null = null,
  ) => {
    integer(length, 'length', 8 * 1024 * 1024);
    const buffer = new Uint8Array(length),
      { bytesRead } = await use(token).read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
  };
  rpc.write = async (
    token: string,
    data: ArrayBufferView,
    position: number | null = null,
  ) => {
    const b = view(data);
    return (await use(token).write(b, 0, b.length, position)).bytesWritten;
  };
  rpc.fstat = async (token: string, o?: { bigint?: boolean }) =>
    statDto(await use(token).stat(o));
  rpc.ftruncate = async (token: string, size?: number) =>
    use(token).truncate(size);
  rpc.fsync = async (token: string) => use(token).sync();
  return Object.freeze(rpc);
}
