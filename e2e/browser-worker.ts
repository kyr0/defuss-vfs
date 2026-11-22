// VERIFIED: Runs in a dedicated module worker, bundled from the installed package like an application would: the README flow
// on an OPFS volume and every entry point of defuss-vfs/browser. Posts { checks } or { error } to the page.
import { createMemoryBackend, createVfs, type BrowserVfs, type ObjectHead } from 'defuss-vfs/browser';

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
const thrown = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};
const post = (message: unknown) =>
  (globalThis as unknown as { postMessage(m: unknown): void }).postMessage(message);

async function run(): Promise<void> {
  const sample = new Uint8Array(await (await fetch('/sample.bin')).arrayBuffer());
  if (sample.length < 3) throw new Error('input needs at least 3 bytes');
  const patched = [sample[0], 42, ...sample.slice(2)];
  const root = 'e2e-' + crypto.randomUUID();
  {
    await using vfs: BrowserVfs = await createVfs({ root });
    check('busy', await code(createVfs({ root })), 'EBUSY');
    await vfs.mkdir('/audio', { recursive: true });
    await vfs.writeFile('/audio/take.raw', sample);
    {
      await using handle = await vfs.open('/audio/take.raw', 'r+');
      await handle.write(new Uint8Array([42]), 0, 1, 1);
      check('readLines', thrown(() => handle.readLines()), 'ENOTSUP');
      check('handle.createReadStream', thrown(() => handle.createReadStream()), 'ENOTSUP');
    }
    await vfs.rename('/audio/take.raw', '/audio/final.raw');
    check('bun.bytes', [...(await vfs.file('/audio/final.raw').bytes())], patched);
    check('bun.type', vfs.file('/notes.json').type, 'application/json;charset=utf-8');
    const streamed: number[] = [];
    for await (const chunk of vfs.file('/audio/final.raw')) streamed.push(...chunk);
    check('bun.iterate', streamed, patched);
    check(
      'bun.stream',
      [...new Uint8Array(await new Response(vfs.file('/audio/final.raw').stream(2)).arrayBuffer())],
      patched,
    );
    {
      await using handle = await vfs.open('/audio/final.raw');
      check(
        'handle.webStream',
        // FileHandle is typed by @types/node, whose web ReadableStream differs from DOM's in declarations only.
        [...new Uint8Array(await new Response(handle.readableWebStream() as ReadableStream).arrayBuffer())],
        patched,
      );
    }
    check(
      'objects.range',
      [...(await vfs.objects.get('audio/final.raw', { offset: 1, length: 2 }))],
      patched.slice(1, 3),
    );
    const viaCallback = await new Promise<Uint8Array>((resolve, reject) =>
      vfs.fs.readFile('/audio/final.raw', (e, data) => (e ? reject(e) : resolve(data))),
    );
    check('fs.callback', [...viaCallback], patched);
    check('fs.createReadStream', thrown(() => (vfs.fs as unknown as { createReadStream(p: string): unknown }).createReadStream('/audio/final.raw')), 'ENOTSUP');
    check('fs.ReadStream', typeof (vfs.fs as unknown as { ReadStream?: unknown }).ReadStream, 'undefined');
    const stats = await vfs.stat('/audio/final.raw');
    check('stat', [stats.size, stats.isFile(), stats instanceof vfs.fs.Stats], [sample.length, true, true]);
    const [entry] = await vfs.readdir('/audio', { withFileTypes: true });
    check('dirent', [entry.name, entry.isFile(), entry instanceof vfs.fs.Dirent], ['final.raw', true, true]);
    await vfs.writeFile('/b64', 'aGk_-w', 'base64url');
    check('base64url', [await vfs.readFile('/b64', 'base64url'), await vfs.readFile('/b64', 'hex')], ['aGk_-w', '68693ffb']);
    check('buffer', (await vfs.readFile('/b64')).toString('base64'), 'aGk/+w==');
    await vfs.writeFile('/hex', 'ab0g', 'hex');
    check('hex.invalid', [...(await vfs.readFile('/hex'))], [0xab]);
    await vfs.writeFile('/utf8', Uint8Array.of(0xf0, 0x9f, 0x41, 0xef, 0xbb, 0xbf));
    check('utf8.invalid', await vfs.readFile('/utf8', 'utf8'), '�A﻿');
    check('mkdtemp', /^\/tmp-[\w-]{6}$/.test(await vfs.mkdtemp('/tmp-')), true);
    check('statfs', (await vfs.statfs('/')).bsize, 4096);
    await vfs.symlink('/audio/final.raw', '/link');
    check('symlink', [await vfs.readlink('/link'), await vfs.realpath('/link')], ['/audio/final.raw', '/audio/final.raw']);
    await vfs.cp('/audio', '/copy', { recursive: true });
    check('cp', await vfs.readdir('/copy'), ['final.raw']);
    await vfs.rm('/copy', { recursive: true });
    check('rm', await code(vfs.stat('/copy')), 'ENOENT');
    const changed = new Promise<string>((resolve) => {
      const watcher = vfs.fs.watch('/audio', (_event, filename) => {
        watcher.close();
        resolve(String(filename));
      });
    });
    await vfs.writeFile('/audio/new.raw', 'x');
    check('watch', await changed, 'new.raw');
    vfs.fs.watchFile('/audio/new.raw', { persistent: false, interval: 5 }, () => {});
    vfs.fs.unwatchFile('/audio/new.raw');
    check('bun.write', await vfs.write('/audio/new.raw', 'written'), 7);
    check('bun.text', await vfs.file('/audio/new.raw').text(), 'written');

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
    check('rpc.list', [page.objects.map((o: ObjectHead) => o.key), page.nextAfter], [['audio/final.raw'], 'audio/final.raw']);
    const token = await vfs.rpc.open('audio/final.raw', 'r+');
    check('rpc.write', await vfs.rpc.write(token, new Uint8Array([7]), 2), 1);
    check('rpc.read', [...(await vfs.rpc.read(token, 3, 0))], [99, 42, 7]);
    await vfs.rpc.close(token);
    check('glob', await Array.fromAsync(vfs.glob('**/*.raw')), ['audio/final.raw', 'audio/new.raw']);
    check('objects.delete', await vfs.objects.delete(updated.key, { ifMatch: (await vfs.objects.head(updated.key)).revision }), true);
    await vfs.writeFile('kept', sample);
    check('compact', (await vfs.compact()).afterBytes > 0, true);
  }
  {
    await using reopened = await createVfs({ root });
    check('reopen', [...(await reopened.readFile('kept'))], [...sample]);
    check('reopen.deleted', await code(reopened.stat('audio/final.raw')), 'ENOENT');
  }
  const memory = await createVfs({ backend: createMemoryBackend(), chunkSize: 512 });
  await memory.writeFile('x', 'memory');
  check('memory', await memory.readFile('x', 'utf8'), 'memory');
  await memory.close();
}

run().then(
  () => post({ checks }),
  // WebKit stacks omit the message, so name, code and message lead.
  (e: Error & { code?: string; cause?: unknown }) =>
    post({ error: `${e?.name} ${e?.code ?? ''}: ${e?.message} cause=${String(e?.cause)}\n${e?.stack}` }),
);
