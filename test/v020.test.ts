import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OpenOptions, StorageFile } from 'defuss-storage';
import {
  createVfs,
  createMemoryBackend,
  type ObjectHead,
  type Vfs,
  type WriteCondition,
} from '../src/index.ts';
import { serve } from '../examples/serve.ts';
import { getRpcClient, uploadComplete } from 'defuss-rpc/client';

// Native fs/promises and a mount both satisfy the promise surface a differential test drives.
type FS = Vfs['promises'];
type Client = { Vfs: Vfs['rpc'] };
/** Storage calls a test can hold or observe; each receives the blob name, then the call's arguments. */
interface Hooks {
  flush?: (name: string) => unknown;
  readInto?: (name: string, pos: number, buf: Uint8Array) => unknown;
  write?: (name: string, pos: number, buf: Uint8Array) => unknown;
}
type Forward = (...args: unknown[]) => unknown;

const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'vfs020-'));
const stale = { code: 'PRECONDITION_FAILED', status: 412 };
async function outcome(fn: () => Promise<unknown>) {
  try {
    await fn();
    return 'ok';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code;
  }
}
const gate = () => Promise.withResolvers<void>();
function before<T>(p: Promise<T>, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), 2500);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
function hooked() {
  const base = createMemoryBackend(),
    storage = base.storage;
  const hooks: Hooks = {};
  const backend = {
    ...base,
    storage: {
      capabilities: storage.capabilities,
      list: () => storage.list(),
      remove: (k: string) => storage.remove(k),
      async open(k: string, o?: OpenOptions) {
        const f = await storage.open(k, o);
        if (!k.startsWith('vb-')) return f;
        return new Proxy(f, {
          get(t, method) {
            const value = t[method as keyof StorageFile];
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
              await (hooks as Record<string | symbol, Forward | undefined>)[
                method
              ]?.(k, ...args);
              return (value as Forward).apply(t, args);
            };
          },
        });
      },
    },
  };
  return {
    hooks,
    backend,
    blobs: async () =>
      (await storage.list()).filter((k) => k.startsWith('vb-')),
  };
}

test('cp differential for existing file, directory, symlink, hard link, held descriptor and force modes', async () => {
  const root = await temp(),
    v = await createVfs();
  async function trace(f: FS, root: string) {
    const rows = [];
    let seq = 0;
    for (const kind of ['hard', 'symlink', 'same', 'dangling', 'link-to-dir'])
      for (const options of [
        {},
        { dereference: true },
        { force: false },
        { force: false, errorOnExist: true },
        { filter: () => true },
        { preserveTimestamps: true },
        { mode: 1 },
      ]) {
        const p = root + '/' + seq++;
        await f.mkdir(p, { recursive: true });
        await f.writeFile(p + '/src', 'source');
        await f.writeFile(p + '/target', 'original');
        await f.mkdir(p + '/subdir');
        if (kind === 'hard' || kind === 'same')
          await f.link(
            p + '/' + (kind === 'hard' ? 'target' : 'src'),
            p + '/dest',
          );
        else
          await f.symlink(
            (
              {
                symlink: 'target',
                dangling: 'missing',
                'link-to-dir': 'subdir',
              } as Record<string, string>
            )[kind],
            p + '/dest',
          );
        const handle = await f.open(p + '/target');
        try {
          const code = await outcome(() =>
            f.cp(p + '/src', p + '/dest', options),
          );
          const current = await f.lstat(p + '/dest'),
            target = await f.stat(p + '/target');
          rows.push([
            kind,
            code,
            current.isSymbolicLink(),
            current.ino === target.ino,
            await handle.readFile('utf8'),
            await f.readFile(p + '/dest', 'utf8').catch((e: NodeJS.ErrnoException) => e.code),
            await f.readFile(p + '/target', 'utf8'),
          ]);
        } finally {
          await handle.close();
        }
      }
    return rows;
  }
  try {
    assert.deepEqual(await trace(v, ''), await trace(fs, root));
  } finally {
    await v.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('recursive mkdir differential for dangling links, nested links and genuine directory targets', async () => {
  const root = await temp(),
    v = await createVfs();
  async function trace(f: FS, p: string) {
    await f.mkdir(p + '/dir');
    await f.symlink('missing', p + '/dangling');
    await f.symlink('dangling', p + '/nested');
    await f.symlink('dir', p + '/live');
    const rows = [];
    for (const name of [
      'dangling',
      'dangling/child',
      'nested',
      'nested/deep',
      'live/new/child',
    ]) {
      rows.push([
        name,
        await outcome(() => f.mkdir(p + '/' + name, { recursive: true })),
        await outcome(() => f.stat(p + '/missing')),
        await outcome(() => f.stat(p + '/dir/new/child')),
      ]);
    }
    return rows;
  }
  try {
    assert.deepEqual(await trace(v, ''), await trace(fs, root));
  } finally {
    await v.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('snapshot reads finish while PUT flush is gated, including the old version of its own key', async () => {
  const { backend, hooks } = hooked(),
    v = await createVfs({ backend, chunkSize: 512 });
  const entered = gate(),
    resume = gate();
  let put;
  try {
    const old = await v.objects.put('busy', 'old');
    await v.objects.put('other', 'abc');
    const h = await v.open('other');
    hooks.flush = async () => {
      entered.resolve();
      await resume.promise;
    };
    put = v.objects.put('busy', Buffer.alloc(9500, 11));
    await before(entered.promise, 'PUT did not enter storage');
    const [head, range, own, stat, file, bun, descriptor, snap] = await before(
      Promise.all([
        v.objects.head('other'),
        v.objects.get('other', { offset: 1, length: 1 }),
        v.objects.getWithMetadata('busy'),
        v.stat('other'),
        v.readFile('other', 'utf8'),
        v.file('other').text(),
        h.readFile('utf8'),
        v.objects
          .getStream('busy')
          .then(async (s) => [
            s.metadata.revision,
            await new Response(s.stream).text(),
          ]),
      ]),
      'read waited for gated writer',
    );
    assert.deepEqual(
      [
        head.size,
        [...range],
        own.metadata.revision,
        Buffer.from(own.data).toString(),
        stat.size,
        file,
        bun,
        descriptor,
        snap,
      ],
      [
        3,
        [98],
        old.revision,
        'old',
        3,
        'abc',
        'abc',
        'abc',
        [old.revision, 'old'],
      ],
    );
    resume.resolve();
    assert.notEqual((await put).revision, old.revision);
    await h.close();
  } finally {
    resume.resolve();
    await put?.catch(() => {});
    await v.close();
  }
});

test('overlap ranged read, stream cancellation, unlink, overwrite and collection without losing pinned bytes', async () => {
  const { backend, hooks, blobs } = hooked(),
    v = await createVfs({ backend, chunkSize: 512 });
  const held = gate(),
    resume = gate();
  try {
    const old = await v.objects.put('x', Buffer.alloc(2048, 77));
    hooks.readInto = async () => {
      held.resolve();
      await resume.promise;
    };
    const range = v.objects.getWithMetadata('x', { offset: 510, length: 8 });
    const { stream } = await v.objects.getStream('x');
    const reader = stream.getReader();
    const pending = reader.read();
    await held.promise;
    const cancel = reader.cancel();
    await before(
      v.objects.delete('x', { ifMatch: old.revision }),
      'unlink waited for snapshot',
    );
    await v.objects.put('x', Buffer.alloc(550, 5));
    await v.collect();
    assert.ok((await blobs()).length > 2);
    resume.resolve();
    await cancel;
    await pending;
    const snap = await range;
    assert.equal(snap.metadata.revision, old.revision);
    assert.deepEqual([...snap.data], Array(8).fill(77));
    await v.collect();
    assert.equal((await blobs()).length, 2);
  } finally {
    resume.resolve();
    await v.close();
  }
});

test('close drains admitted reads and same-handle operations and releases idle stream pins', async () => {
  const { backend, hooks } = hooked();
  let v = await createVfs({ backend, chunkSize: 512 });
  const held = gate(),
    resume = gate();
  try {
    await v.objects.put('k', 'abcd');
    const h = await v.open('k', 'r+');
    const idle = await v.objects.getStream('k');
    hooks.readInto = async () => {
      held.resolve();
      await resume.promise;
    };
    const a = h.read(Buffer.alloc(1)),
      write = h.write('Z'),
      b = h.read(Buffer.alloc(1));
    await held.promise;
    let closed = false;
    const closing = v.close().then(() => (closed = true));
    await assert.rejects(v.objects.head('k'), { code: 'EBADF' });
    assert.equal(closed, false);
    resume.resolve();
    assert.equal((await a).buffer[0], 97);
    await write;
    assert.equal((await b).buffer[0], 99);
    await closing;
    await idle.stream.cancel();
    v = await createVfs({ backend });
    assert.equal(await v.readFile('k', 'utf8'), 'aZcd');
  } finally {
    resume.resolve();
    await v.close();
  }
});

test('conditional writers publish once, fail stale deletes and streamed commits, preserve aliases and prevent ABA', async () => {
  const backend = createMemoryBackend();
  let v = await createVfs({ backend, chunkSize: 512 });
  const list = () => backend.storage.list();
  try {
    let { revision } = await v.objects.put('key', 'base', { ifAbsent: true });
    await v.link('key', 'alias');
    await v.utimes('alias', 1, 1);
    await v.chmod('key', 0o666);
    assert.equal((await v.objects.head('alias')).revision, revision);
    const results = await Promise.allSettled(
      ['left', 'right'].map((data) =>
        v.objects.put('alias', data, { ifMatch: revision }),
      ),
    );
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(
      (results.find((x) => x.status === 'rejected') as PromiseRejectedResult)
        .reason.code,
      stale.code,
    );
    await assert.rejects(v.objects.delete('key', { ifMatch: revision }), stale);
    revision = (await v.objects.head('key')).revision;
    const beforeBlobs = (await list()).filter((k) =>
      k.startsWith('vb-'),
    ).length;
    async function* interleave() {
      yield Buffer.alloc(1200);
      await v.appendFile('alias', '!');
      yield 'end';
    }
    await assert.rejects(
      v.objects.putStream('key', interleave(), { ifMatch: revision }),
      stale,
    );
    await v.collect();
    assert.equal(
      (await list()).filter((k) => k.startsWith('vb-')).length,
      beforeBlobs,
    );
    await assert.rejects(
      v.objects.put('a/missing', 'x', { ifMatch: revision }),
      stale,
    );
    await assert.rejects(v.stat('a'), { code: 'ENOENT' });
    await assert.rejects(
      v.objects.put('key', 'x', {
        ifMatch: revision,
        ifAbsent: true,
      } as unknown as WriteCondition),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
    await assert.rejects(v.objects.put('key', 'x', { ifAbsent: true }), {
      code: 'EEXIST',
    });
    for (const mutate of [
      () => v.truncate('alias', 1),
      () => v.write('alias', 'bun'),
      async () => {
        const h = await v.open('alias', 'w');
        await h.close();
      },
      async () => {
        const h = await v.open('alias', 'r+');
        try {
          await h.write('fd');
        } finally {
          await h.close();
        }
      },
      async () => {
        await v.writeFile('source', 'copy');
        await v.copyFile('source', 'alias');
      },
    ]) {
      const old = (await v.objects.head('key')).revision;
      await mutate();
      const fresh = (await v.objects.head('key')).revision;
      assert.notEqual(fresh, old);
      assert.equal((await v.objects.head('alias')).revision, fresh);
    }
    revision = (await v.objects.head('key')).revision;
    await v.rename('key', 'renamed');
    await v.close();
    v = await createVfs({ backend });
    assert.equal((await v.objects.head('renamed')).revision, revision);
    assert.equal(
      await v.objects.delete('renamed', { ifMatch: revision }),
      true,
    );
    await assert.rejects(
      v.objects.delete('renamed', { ifMatch: revision }),
      stale,
    );
    await v.unlink('alias');
    await v.close();
    v = await createVfs({ backend });
    const fresh = await v.objects.put('renamed', 'copy');
    assert.notEqual(fresh.revision, revision);
    await assert.rejects(
      v.objects.put('renamed', 'bad', { ifMatch: revision }),
      stale,
    );
  } finally {
    await v.close();
  }
});

test('adaptive extents match native after sparse writes, partial pages, cloned ranges, truncation and remount', async () => {
  const root = await temp(),
    backend = createMemoryBackend();
  let v = await createVfs({ backend }),
    state = 93674;
  const rand = (n: number) =>
    ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const host = root + '/buf';
  try {
    const initial = Buffer.alloc(0);
    await fs.writeFile(host, initial);
    await v.writeFile('buf', initial);
    for (let i = 0; i < 110; i++) {
      if (i % 7 === 6) {
        const len = rand(640000);
        await fs.truncate(host, len);
        await v.truncate('buf', len);
      } else {
        const bytes = Buffer.alloc(1 + rand(48500), i + 1),
          pos = rand(600000);
        const targets: [FS, string][] = [
          [fs, host],
          [v, 'buf'],
        ];
        for (const [api, p] of targets) {
          const h = await api.open(p, 'r+');
          try {
            await h.write(bytes, 0, bytes.length, pos);
          } finally {
            await h.close();
          }
        }
      }
      if (i % 13 === 0) {
        await fs.copyFile(host, host + '.copy');
        await v.copyFile('buf', 'copy');
      }
      if (i % 19 === 0) {
        await v.close();
        v = await createVfs({ backend });
      }
      assert.deepEqual(await v.readFile('buf'), await fs.readFile(host));
      assert.deepEqual(
        await v.readFile('copy'),
        await fs.readFile(host + '.copy'),
      );
    }
    await v.unlink('buf');
    await v.unlink('copy');
    await v.collect();
    assert.equal(
      (await backend.storage.list()).filter((k) => k.startsWith('vb-')).length,
      0,
    );
  } finally {
    await v.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('opens genuine v0.1 disk volume, preserves blob identities, legacy revisions and hardlinks across upgrade', async () => {
  const root = await temp();
  let v;
  const fixture = fileURLToPath(new URL('./fixtures/format1', import.meta.url));
  // The v0.1 release wrote these inodes as uid/gid 1000 with mode 644; mount as that owner on any host.
  const owner = { root, uid: 1000, gid: 1000, groups: [1000] };
  const names = async () =>
    (await fs.readdir(root)).filter((x) => x.startsWith('vb-')).sort();
  try {
    await fs.cp(fixture, root, { recursive: true });
    const original = await names();
    v = await createVfs(owner);
    const base = await v.objects.head('data');
    assert.equal((await v.objects.head('alias')).revision, base.revision);
    const bytes = Buffer.alloc(40000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    assert.deepEqual(await v.readFile('link'), bytes);
    await v.compact();
    await v.close();
    assert.deepEqual(await names(), original);
    v = await createVfs(owner);
    assert.equal((await v.objects.head('data')).revision, base.revision);
    const h = await v.open('link', 'r+');
    try {
      await h.write(Buffer.from([7, 8]), 0, 2, 18000);
    } finally {
      await h.close();
    }
    bytes.set([7, 8], 18000);
    await v.close();
    v = await createVfs(owner);
    assert.deepEqual(await v.readFile('alias'), bytes);
    await assert.rejects(
      v.objects.put('data', 'bad', { ifMatch: base.revision }),
      stale,
    );
  } finally {
    await v?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('RPC reports conditional conflicts and carries the snapshot revision through streaming HTTP', async () => {
  const root = await temp(),
    server = await serve({ root, port: 0 });
  const baseUrl = server.url;
  try {
    const api = (await getRpcClient<Client>({ baseUrl })).Vfs;
    const first = await api.put('x', 'one');
    const match = (revision: string) => ({ 'If-Match': '"' + revision + '"' });
    const upload = (key: string, data: string, headers: Record<string, string>) =>
      uploadComplete('vfs', new TextEncoder().encode(data), {
        baseUrl,
        originalFilename: key,
        compression: 'none',
        progress: false,
        headers,
      });
    const [accepted, conflict] = await Promise.allSettled([
      upload('x', 'two', match(first.revision)),
      upload('absent', 'bad', match(first.revision)),
    ]);
    assert.equal(accepted.status, 'fulfilled');
    const rejected = (conflict as PromiseRejectedResult).reason;
    assert.equal(rejected.status, 412);
    assert.equal(JSON.parse(rejected.body).code, stale.code);
    const snap = await api.getWithMetadata('x');
    assert.equal(
      snap.metadata.revision,
      (
        (accepted as PromiseFulfilledResult<{ result: unknown }>).value
          .result as ObjectHead
      ).revision,
    );
    assert.equal(Buffer.from(snap.data).toString(), 'two');
    const resp = await fetch(
      baseUrl + '/rpc/download?handler=vfs&downloadId=x',
    );
    assert.equal(resp.headers.get('etag'), '"' + snap.metadata.revision + '"');
    await api.put('x', 'three', { ifMatch: snap.metadata.revision });
    assert.equal(await resp.text(), 'two');
    await assert.rejects(
      api.delete('x', { ifMatch: first.revision }),
      (e: { status?: number; body: string }) =>
        e.status === 412 && JSON.parse(e.body).code === stale.code,
    );
    await assert.rejects(upload('x', 'bad', { 'If-None-Match': '*' }), {
      status: 412,
    });
    await assert.rejects(upload('x', 'bad', { 'If-Match': 'invalid' }), {
      status: 400,
    });
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('bounded blob I/O for aligned and page-crossing 4 KiB overwrites, with byte-for-byte readback', async () => {
  const { backend, hooks } = hooked(),
    v = await createVfs({ backend });
  try {
    let read = 0,
      written = 0;
    const expected = Buffer.alloc(512 * 1024, 93),
      patch = Buffer.alloc(4096, 21);
    await v.objects.put('big', expected);
    const h = await v.open('big', 'r+');
    try {
      for (const [pos, r, w] of [
        [4096, 12288, 16384],
        [16383, 28672, 32768],
        [262143, 28672, 32768],
      ]) {
        read = written = 0;
        hooks.readInto = (_name: string, _pos: number, buf: Uint8Array) => {
          read += buf.length;
        };
        hooks.write = (_name: string, _pos: number, buf: Uint8Array) => {
          written += buf.length;
        };
        await h.write(patch, 0, patch.length, pos);
        assert.deepEqual([read, written], [r, w]);
        delete hooks.readInto;
        delete hooks.write;
        expected.set(patch, pos);
        assert.deepEqual(await v.readFile('big'), expected);
      }
    } finally {
      await h.close();
    }
  } finally {
    await v.close();
  }
});

test('empty publications advance revision while read, timestamp update and zero-byte fd write preserve it', async () => {
  const v = await createVfs();
  try {
    const a = await v.objects.put('x', '');
    const h = await v.open('x', 'r+');
    try {
      await h.write(Buffer.alloc(0), 0, 0, 0);
    } finally {
      await h.close();
    }
    await v.utimes('x', 10, 20);
    const b = await v.objects.getWithMetadata('x');
    assert.equal(b.data.length, 0);
    assert.equal(a.revision, b.metadata.revision);
    const c = await v.objects.put('x', '', { ifMatch: a.revision });
    assert.notEqual(c.revision, a.revision);
    const d = await v.objects.putStream('x', [], { ifMatch: c.revision });
    assert.notEqual(d.revision, c.revision);
  } finally {
    await v.close();
  }
});
test('cp of a symlink preserves an existing regular file and matches native replacement of existing links', async () => {
  const root = await temp(),
    v = await createVfs();
  async function trace(f: FS, base: string) {
    const rows = [];
    for (const src of ['file', 'directory', 'absent'])
      for (const dst of ['regular', 'file', 'directory', 'absent']) {
        const p = base + '/' + src + '-' + dst;
        await f.mkdir(p, { recursive: true });
        await f.mkdir(p + '/directory');
        await f.writeFile(p + '/file', 'original');
        await f.symlink(src, p + '/src');
        if (dst === 'regular') await f.writeFile(p + '/dest', 'keep');
        else await f.symlink(dst, p + '/dest');
        const code = await outcome(() => f.cp(p + '/src', p + '/dest'));
        const resolved = await f.readlink(p + '/dest').catch(() => undefined);
        rows.push([
          src,
          dst,
          code,
          resolved === undefined
            ? await f.readFile(p + '/dest', 'utf8')
            : resolved.replace(p + '/', '@'),
        ]);
      }
    return rows;
  }
  try {
    assert.deepEqual(await trace(v, ''), await trace(fs, root));
  } finally {
    await v.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('a failed fragmented read drains its sibling I/O before releasing the old blobs', async () => {
  const { backend, hooks, blobs } = hooked(),
    v = await createVfs({ backend });
  const held = gate(),
    resume = gate();
  try {
    await v.objects.put('x', Buffer.alloc(65536, 12));
    const h = await v.open('x', 'r+');
    try {
      await h.write(Buffer.alloc(512, 19), 0, 512, 17000);
    } finally {
      await h.close();
    }
    let count = 0,
      done = false;
    hooks.readInto = async () => {
      if (++count === 1)
        throw Object.assign(new Error('injected read'), { code: 'IO_ERROR' });
      held.resolve();
      await resume.promise;
    };
    const reading = v.objects.get('x').then(
      () => {
        throw Error('expected I/O failure');
      },
      (e) => {
        done = true;
        assert.equal(e.code, 'EIO');
      },
    );
    await before(held.promise, 'sibling read never started');
    await v.unlink('x');
    await v.collect();
    assert.equal(done, false);
    assert.ok((await blobs()).length);
    resume.resolve();
    await reading;
    assert.deepEqual(await blobs(), []);
  } finally {
    resume.resolve();
    await v.close();
  }
});
