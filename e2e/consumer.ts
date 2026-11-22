// VERIFIED: Consumes the packed defuss-vfs tarball like an application: the README flow on a disk volume, every entry point,
// and the packaged example service over loopback HTTP. Usage: consumer.ts <input file> <report.json>
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { download, getRpcClient, uploadComplete } from 'defuss-rpc/client';
import { createMemoryBackend, createVfs, type ObjectHead, type Vfs } from 'defuss-vfs';

const [input, report] = process.argv.slice(2);
if (!input || !report) throw new Error('usage: consumer.ts <input file> <report.json>');
const runtime = process.versions.bun ? 'bun ' + process.versions.bun : 'node ' + process.version;
const log = (level: string, message: string) =>
  console.log(`${new Date().toISOString()} ${level} ${message} runtime="${runtime}"`);
const checks: Record<string, unknown> = {};
function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual),
    e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${name}: expected ${e}, got ${a}`);
  checks[name] = actual;
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

const sample = new Uint8Array(await fs.readFile(input));
if (sample.length < 3) throw new Error('input needs at least 3 bytes');
const patched = [sample[0], 42, ...sample.slice(2)];
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfs-e2e-'));
try {
  {
    await using vfs = await createVfs({ root });
    await vfs.mkdir('/audio', { recursive: true });
    await vfs.writeFile('/audio/take.raw', sample);
    {
      await using handle = await vfs.open('/audio/take.raw', 'r+');
      await handle.write(Buffer.from([42]), 0, 1, 1);
    }
    await vfs.rename('/audio/take.raw', '/audio/final.raw');
    check('bun.bytes', [...(await vfs.file('/audio/final.raw').bytes())], patched);
    check(
      'objects.range',
      [...(await vfs.objects.get('audio/final.raw', { offset: 1, length: 2 }))],
      patched.slice(1, 3),
    );
    check(
      'fs.callback',
      [...(await promisify(vfs.fs.readFile)('/audio/final.raw'))],
      patched,
    );
    check('stat.size', (await vfs.stat('/audio/final.raw')).size, sample.length);

    const { data, metadata } = await vfs.objects.getWithMetadata('audio/final.raw');
    data[0] = 99;
    const updated = await vfs.objects.put(metadata.key, data, { ifMatch: metadata.revision });
    check(
      'objects.stale',
      await code(vfs.objects.put(metadata.key, data, { ifMatch: metadata.revision })),
      'PRECONDITION_FAILED',
    );
    check('objects.exclusive', await code(vfs.objects.put('audio/final.raw', 'x', { ifAbsent: true })), 'EEXIST');
    await vfs.objects.putStream('stream/blob.bin', [sample, 'tail']);
    const { stream } = await vfs.objects.getStream('stream/blob.bin');
    check(
      'objects.stream',
      [...new Uint8Array(await new Response(stream).arrayBuffer())],
      [...sample, ...new TextEncoder().encode('tail')],
    );
    const page = await vfs.rpc.list({ prefix: 'audio/', limit: 1 });
    check('rpc.list', [page.objects.map((o: ObjectHead) => o.key), page.nextAfter], [['audio/final.raw'], null]);
    check('glob', await Array.fromAsync(vfs.glob('**/*.raw')), ['audio/final.raw']);
    check('objects.delete', await vfs.objects.delete(updated.key, { ifMatch: updated.revision }), true);
    await vfs.writeFile('kept', sample);
    check('compact', (await vfs.compact()).afterBytes > 0, true);
  }
  {
    await using reopened = await createVfs({ root });
    check('reopen', [...(await reopened.readFile('kept'))], [...sample]);
    check('reopen.deleted', await code(reopened.stat('audio/final.raw')), 'ENOENT');
  }
  const memory: Vfs = await createVfs({ backend: createMemoryBackend(), chunkSize: 512 });
  await memory.writeFile('x', 'memory');
  check('memory', await memory.readFile('x', 'utf8'), 'memory');
  await memory.close();
  // CommonJS consumers load the require build of the same entry.
  const required = createRequire(import.meta.url)('defuss-vfs') as typeof import('defuss-vfs');
  const cjs = await required.createVfs();
  await cjs.writeFile('x', 'commonjs');
  check('require', [await cjs.readFile('x', 'utf8'), required.default === required.createVfs], ['commonjs', true]);
  await cjs.close();
  log('INFO', 'library checks passed');

  // The packaged example service, started the way the README documents.
  const service = path.join(root, 'service');
  const serveJs = fileURLToPath(
    new URL('node_modules/defuss-vfs/dist/examples/serve.mjs', import.meta.url),
  );
  const child = spawn(process.execPath, [serveJs, service, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  try {
    const lines = createInterface({ input: child.stdout });
    let url = '';
    for await (const line of lines) {
      const m = / INFO listening url=(\S+)/.exec(line);
      if (m) {
        url = m[1];
        break;
      }
    }
    check('serve.log', /^http:\/\/127\.0\.0\.1:\d+$/.test(url), true);
    const { Vfs: api } = await getRpcClient<{ Vfs: Vfs['rpc'] }>({ baseUrl: url });
    await api.put('models/weights.bin', sample, { ifAbsent: true });
    check('rpc.get', [...(await api.get('models/weights.bin', { offset: 1, length: 2 }))], Array.from(sample.subarray(1, 3)));
    const token = await api.open('models/weights.bin', 'r+');
    check('rpc.write', await api.write(token, new Uint8Array([42]), 1), 1);
    check('rpc.read', [...(await api.read(token, 3, 0))], patched.slice(0, 3));
    await api.close(token);
    const big = Uint8Array.from({ length: 300000 }, (_, i) => i % 251);
    const uploaded = await uploadComplete('vfs', big, {
      baseUrl: url,
      originalFilename: 'uploads/big.bin',
      compression: 'none',
      progress: false,
    });
    check('upload', (uploaded.result as ObjectHead).size, big.length);
    const fetched = await download('vfs', url, { downloadId: 'uploads/big.bin' });
    check('download', Buffer.compare(Buffer.from(fetched.data), Buffer.from(big)), 0);
    check('rpc.stat', (await api.stat('uploads/big.bin')).type, 'file');
  } finally {
    child.kill('SIGTERM');
  }
  const [exitCode] = await exited;
  check('serve.exit', exitCode, 0);
  log('INFO', 'service checks passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
await fs.mkdir(path.dirname(report), { recursive: true });
await fs.writeFile(
  report,
  JSON.stringify({ runtime, at: new Date().toISOString(), input, checks }, null, 2) + '\n',
);
log('INFO', 'report written path=' + report);
