import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRpcClient } from 'defuss-rpc/client';
import { serve } from '../examples/serve.ts';
import {
  createVfs,
  type BunIO,
  type ObjectHead,
  type Vfs,
} from '../src/index.ts';

type Client = { Vfs: Vfs['rpc'] };
// Bun's fd overloads join Vfs['promises'] only where Bun's global type exists; this suite runs them under Bun.
type BunFdPromises = {
  write(fd: number, b: Buffer, o: number, l: number, p: number): Promise<number>;
  read(fd: number, b: Buffer, o: number, l: number, p: number): Promise<number>;
  close(fd: number): Promise<void>;
};
const bunGlobal = (globalThis as { Bun?: BunIO }).Bun;
test('Bun file: lazy reference, nested writes, JSON, slices, response bodies, sink and MIME', async () => {
  const v = await createVfs();
  try {
    const missing = v.file('a/b/c.json');
    assert.equal(await missing.exists(), false);
    assert.equal(missing.size, 0);
    const data = '{"ü":1}';
    assert.equal(
      await v.write(missing, new Response(data)),
      Buffer.byteLength(data),
    );
    const f = v.file('a/b/c.json');
    assert.deepEqual(await f.json(), { ü: 1 });
    assert.equal(f.type, 'application/json;charset=utf-8');
    assert.equal(f.size, Buffer.byteLength(data));
    assert.equal(await f.slice(-3, -1).text(), ':1');
    // Fetch bodies accept the lazy file through its Blob tag and methods.
    assert.equal(await new Response(f as unknown as Blob).text(), data);
    assert.equal(await new Response(f.stream(2)).text(), data);
    assert.equal(await v.write('copy', f), f.size);
    assert.equal(await v.file('copy').text(), data);
    const sink = v.file('sink').writer();
    assert.equal(sink.write('one'), 3);
    assert.equal(await sink.flush(), 3);
    assert.equal(sink.write('two'), 3);
    assert.equal(await sink.end(), 3);
    assert.equal(await v.file('sink').text(), 'onetwo');
    await f.delete();
    assert.equal(await v.file('a/b/c.json').exists(), false);
    await assert.rejects(v.write('absent/file', 'x', { createPath: false }), {
      code: 'ENOENT',
    });
  } finally {
    await v.close();
  }
});
test('RPC HTTP client: schema discovery, binary payload, range, prefix pages, stat DTO and remote handle', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfs-rpc-'));
  const srv = await serve({ root, port: 0 });
  try {
    const { Vfs: api } = await getRpcClient<Client>({ baseUrl: srv.url });
    const input = new Uint8Array([0, 255, 4, 0, 6]);
    for (const k of ['ab/c', 'a/q', 'a', 'a.x', 'a/z', 'b']) {
      if (k === 'a') continue;
      await api.put(k, input);
    }
    assert.deepEqual(
      await api.get('ab/c', { offset: 1, length: 3 }),
      input.slice(1, 4),
    );
    assert.equal((await api.head('a/q')).size, 5);
    const first = await api.list({ prefix: 'a', limit: 2 }),
      second = await api.list({
        prefix: 'a',
        after: first.nextAfter,
        limit: 2,
      });
    assert.deepEqual(
      [...first.objects, ...second.objects].map((x) => x.key),
      ['a.x', 'a/q', 'a/z', 'ab/c'],
    );
    assert.equal(second.nextAfter, null);
    const h = await api.open('a/q', 'r+');
    assert.equal(await api.write(h, new Uint8Array([42]), 1), 1);
    await api.rename('a/q', 'b2');
    assert.deepEqual(await api.read(h, 3, 0), new Uint8Array([0, 42, 4]));
    await api.close(h);
    assert.equal((await api.stat('b2')).type, 'file');
    assert.equal(await api.delete('b2'), true);
    assert.equal(await api.delete('b2'), false);
    assert.equal(
      (
        await fetch(srv.url + '/rpc/schema', {
          headers: { Origin: 'https://example.com' },
        })
      ).status,
      403,
    );
  } finally {
    await srv.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
if (bunGlobal)
  test('native Bun differential: lazy slice formats, writer flush, createPath and file descriptor overloads', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfs-bun-')),
      v = await createVfs();
    async function run(b: BunIO, p: string) {
      const f = b.file(p + '/nested/file.txt');
      const before = [await f.exists(), f.size, f.type];
      const wrote = await b.write(f, 'ABCÜ12345');
      const s = f.slice(2, -2);
      const result = [
        ...before,
        wrote,
        await s.text(),
        s.size,
        await new Response(f.stream()).text(),
      ];
      const sink = f.writer();
      result.push(
        sink.write('hi'),
        await sink.flush(),
        sink.write('X'),
        await sink.end(),
        await f.text(),
      );
      return result;
    }
    try {
      assert.deepEqual(
        await run(v.bun, '/r'),
        await run(bunGlobal as BunIO, root),
      );
      const h = await v.promises.open('fd', 'w+');
      const fd = v.promises as unknown as BunFdPromises;
      assert.equal(await fd.write(h.fd, Buffer.from('xy'), 0, 2, 0), 2);
      const b = Buffer.alloc(2);
      assert.equal(await fd.read(h.fd, b, 0, 2, 0), 2);
      assert.equal(b.toString(), 'xy');
      await fd.close(h.fd);
    } finally {
      await v.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
test('RPC streaming upload/download endpoints preserve multi-chunk binary data', async () => {
  const { uploadComplete, download } = await import('defuss-rpc/client');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfs-transfer-')),
    srv = await serve({ root, port: 0 });
  try {
    const b = Uint8Array.from({ length: 810239 }, (_, i) => i % 239);
    const result = await uploadComplete('vfs', b, {
      baseUrl: srv.url,
      progress: false,
      compression: 'none',
      originalFilename: 'stream/ümlaut.bin',
    });
    assert.equal((result.result as ObjectHead).size, b.length);
    const output = await download('vfs', srv.url, {
      downloadId: 'stream/ümlaut.bin',
    });
    assert.equal(output.filename, 'ümlaut.bin');
    assert.deepEqual(output.data, b);
  } finally {
    await srv.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('streamed writes publish atomically; readers keep a consistent version through overwrite and GC', async () => {
  const v = await createVfs({ chunkSize: 512 });
  try {
    const source = Buffer.alloc(2500, 77);
    await v.objects.put('version', source);
    const { stream } = await v.objects.getStream('version');
    async function* failed() {
      yield Buffer.alloc(600);
      assert.equal((await v.objects.head('version')).size, 2500);
      throw Error('source interrupted');
    }
    await assert.rejects(
      v.objects.putStream('version', failed()),
      /source interrupted/,
    );
    assert.deepEqual(await v.objects.get('version'), new Uint8Array(source));
    await v.objects.putStream('version', [new Uint8Array(1500).fill(255)]);
    await v.collect();
    assert.deepEqual(
      new Uint8Array(await new Response(stream).arrayBuffer()),
      new Uint8Array(source),
    );
    assert.equal((await v.objects.get('version')).length, 1500);
    const compact = await v.compact();
    assert.ok(compact.afterBytes > 0);
    assert.equal((await v.objects.get('version'))[1499], 255);
  } finally {
    await v.close();
  }
});
test('object listing returns addressable UTF-8 keys alongside byte-only POSIX filenames', async () => {
  const v = await createVfs();
  try {
    await v.writeFile(Buffer.from([47, 128]), 'raw');
    await v.objects.put('�', 'valid');
    const page = await v.objects.list();
    assert.deepEqual(
      page.objects.map((o) => o.key),
      ['�'],
    );
    assert.equal(page.nextAfter, null);
    assert.equal(await v.readFile(Buffer.from([47, 128]), 'utf8'), 'raw');
    await assert.rejects(v.objects.get('\ud800'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  } finally {
    await v.close();
  }
});
