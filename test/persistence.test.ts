import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDbsonl } from 'defuss-dbsonl';
import type { OpenOptions, StorageFile } from 'defuss-storage';
import { createVfs, createMemoryBackend, type Vfs } from '../src/index.ts';
import type { Inode } from '../src/engine.ts';

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}

function child(
  root: string,
  action: string,
  runtime = process.execPath,
): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const cp = spawn(
      runtime,
      [
        // The child loads src/ like this suite: #host resolves to source only under this condition.
        '--conditions=vfs-source',
        fileURLToPath(new URL('./fixtures/child.ts', import.meta.url)),
        root,
        action,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    cp.stdout.on('data', (b) => (output += b));
    cp.stderr.on('data', (b) => (output += b));
    cp.on('error', reject);
    cp.on('close', (code, signal) =>
      resolve({ code, signal, output: output.trim() }),
    );
  });
}
test('real backend: second-process exclusion, SIGKILL before and after publication, orphan cleanup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'defuss-kill-'));
  let v: Vfs | undefined;
  try {
    v = await createVfs({ root });
    await v.writeFile('key', 'previous');
    assert.equal((await child(root, 'busy')).code, 0);
    await v.close();
    const before = await child(root, 'before');
    assert.equal(before.signal, 'SIGKILL', before.output);
    assert.equal(
      (await fs.readdir(root)).filter((x) => x.startsWith('vb-')).length,
      2,
    );
    v = await createVfs({ root });
    assert.equal(await v.readFile('key', 'utf8'), 'previous');
    assert.equal(
      (await fs.readdir(root)).filter((x) => x.startsWith('vb-')).length,
      1,
    );
    await v.close();
    const after = await child(root, 'after');
    assert.equal(after.signal, 'SIGKILL', after.output);
    assert.equal((await child(root, 'verify')).output, 'committed');
    if (process.env.OTHER_RUNTIME)
      assert.equal(
        (await child(root, 'verify', process.env.OTHER_RUNTIME)).output,
        'committed',
      );
  } finally {
    await v?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('disk format: metadata contains chunk references, copy-on-write shares chunks, last link frees them', async () => {
  const backend = createMemoryBackend(),
    data = Buffer.alloc(1800, 77);
  let v = await createVfs({ backend, chunkSize: 512 });
  const blobs = async () =>
    (await backend.storage.list()).filter((k) => k.startsWith('vb-'));
  try {
    await v.writeFile('x', data);
    assert.equal((await blobs()).length, 4);
    await v.copyFile('x', 'y');
    assert.equal((await blobs()).length, 4);
    const f = await v.open('y', 'r+');
    await f.write('!', 600);
    await f.close();
    assert.equal((await blobs()).length, 5);
    assert.deepEqual(await v.readFile('x'), data);
    await v.close();
    const db = await openDbsonl(backend, 'vfs'),
      s = await db.beginRead();
    try {
      for await (const { key, value: row } of s.scan()) {
        const value = row as Inode;
        if (key.startsWith('i:') && value.kind === 'file') {
          for (const ref of Object.values(value.blocks))
            assert.deepEqual(Object.keys(ref).sort(), ['length', 'name']);
          assert.ok(!JSON.stringify(value).includes(data.toString('base64')));
        }
      }
    } finally {
      await s.close();
      await db.close();
    }
    v = await createVfs({ backend });
    await v.unlink('x');
    assert.equal((await blobs()).length, 4);
    await v.unlink('y');
    assert.deepEqual(await blobs(), []);
  } finally {
    await v.close();
  }
});
test('storage faults leave old data visible; interrupted cleanup is recoverable', async () => {
  const base = createMemoryBackend(),
    storage = base.storage;
  let fault: 'flush' | 'remove' | undefined;
  const backend = {
    ...base,
    storage: {
      ...storage,
      capabilities: storage.capabilities,
      list: () => storage.list(),
      remove: async (name: string) => {
        if (fault === 'remove' && name.startsWith('vb-')) throw Error('remove');
        return storage.remove(name);
      },
      open: async (name: string, opts?: OpenOptions) => {
        const f = await storage.open(name, opts);
        if (!name.startsWith('vb-') || !opts?.create) return f;
        return new Proxy(f, {
          get(target, k) {
            if (k === 'flush' && fault === 'flush')
              return async () => {
                throw Error('flush fault');
              };
            const val = target[k as keyof StorageFile];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    },
  };
  let v = await createVfs({ backend, chunkSize: 512 });
  try {
    await v.writeFile('x', 'old');
    fault = 'flush';
    await assert.rejects(v.writeFile('x', Buffer.alloc(2000)), /flush fault/);
    assert.equal(await v.readFile('x', 'utf8'), 'old');
    assert.equal(
      (await storage.list()).filter((x) => x.startsWith('vb-')).length,
      1,
    );
    fault = 'remove';
    await v.writeFile('x', 'new');
    assert.equal(
      (await storage.list()).filter((x) => x.startsWith('vb-')).length,
      2,
    );
    await v.close();
    fault = undefined;
    v = await createVfs({ backend });
    assert.equal(await v.readFile('x', 'utf8'), 'new');
    assert.equal(
      (await storage.list()).filter((x) => x.startsWith('vb-')).length,
      1,
    );
  } finally {
    await v.close();
  }
});
test('range read requests only requested bytes from defuss-storage', async () => {
  const base = createMemoryBackend(),
    storage = base.storage;
  let bytes = 0;
  const backend = {
    ...base,
    storage: {
      list: () => storage.list(),
      remove: (name: string) => storage.remove(name),
      capabilities: storage.capabilities,
      open: async (name: string, o?: OpenOptions) => {
        const f = await storage.open(name, o);
        if (!name.startsWith('vb-') || !o?.readOnly) return f;
        // The engine's range reads use only these members of a read-only file.
        return {
          maxReadBytes: f.maxReadBytes,
          readInto: async (pos: number, b: Uint8Array) => {
            bytes += b.length;
            return f.readInto(pos, b);
          },
          close: () => f.close(),
        } as StorageFile;
      },
    },
  };
  const v = await createVfs({ backend });
  try {
    await v.rpc.put('x', Buffer.alloc(2 * 262144, 1));
    assert.equal(
      (await v.rpc.get('x', { offset: 262142, length: 8 })).length,
      8,
    );
    assert.equal(bytes, 8);
  } finally {
    await v.close();
  }
});
test('uncertain metadata publication fences further work and retains both possible generations for remount', async () => {
  const base = createMemoryBackend();
  let v = await createVfs({ backend: base });
  await v.writeFile('x', 'old');
  // Inject at the DB publication boundary after a real successful batch. Lost acknowledgment is the hard case.
  const { Volume } = await import('../src/engine.ts');
  await v.close();
  const volume = await Volume.mount({ backend: base }, () =>
    Promise.reject(new Error('backend mounts open no root')),
  );
  const original = volume.db.batch.bind(volume.db);
  let inject = true;
  volume.db.batch = async (ops) => {
    const result = await original(ops);
    if (inject) {
      inject = false;
      throw Object.assign(Error('receipt lost'), { code: 'COMMIT_UNCERTAIN' });
    }
    return result;
  };
  try {
    await assert.rejects(
      volume.run('replace', async (tx) => {
        const n = tx.edit(tx.resolve('x').id);
        n.blocks = {};
        n.size = 0;
        await tx.write(n, 0, Buffer.from('new'));
      }),
      { code: 'COMMIT_UNCERTAIN' },
    );
    await assert.rejects(
      volume.run('read', () => {}),
      { code: 'EIO' },
    );
    assert.equal(
      (await base.storage.list()).filter((x) => x.startsWith('vb-')).length,
      2,
    );
  } finally {
    await volume.close();
  }
  v = await createVfs({ backend: base });
  try {
    assert.equal(await v.readFile('x', 'utf8'), 'new');
    assert.equal(
      (await base.storage.list()).filter((x) => x.startsWith('vb-')).length,
      1,
    );
  } finally {
    await v.close();
  }
});
