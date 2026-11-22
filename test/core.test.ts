import test from 'node:test';
import assert from 'node:assert/strict';
import native from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createVfs, createMemoryBackend, type Vfs } from '../src/index.ts';

// Native fs/promises and a mount both satisfy the promise surface a differential test drives.
type FS = Vfs['promises'];
// The VFS implements Linux semantics; macOS native fs differs (unlink(dir) EPERM, 32-link limit, UTF-8-only names, /private temp paths).
const linuxOracle =
  process.platform !== 'linux' && 'native oracle requires Linux fs semantics';

async function paired<T>(fn: (f: FS, p: string) => Promise<T>) {
  const temp = await native.mkdtemp(path.join(tmpdir(), 'vfs-native-')),
    v = await createVfs({ chunkSize: 512 });
  try {
    const actual = await fn(v, '/t');
    const expected = await fn(native, temp + '/t');
    assert.deepEqual(actual, expected);
  } finally {
    await v.close();
    await native.rm(temp, { recursive: true, force: true });
  }
}
const code = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return 'OK';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code;
  }
};
test('Node promise method inventory', async () => {
  const v = await createVfs();
  try {
    assert.deepEqual(
      Object.keys(native).filter((k) => !(k in v.promises)),
      [],
    );
  } finally {
    await v.close();
  }
});
test(
  'native differential: tree, link traversal, timestamps, copies, modes, directory entries',
  { skip: linuxOracle },
  async () =>
    paired(async (f: FS, p: string) => {
      await f.mkdir(p);
      await f.mkdir(p + '/a/b', { recursive: true });
      await f.writeFile(p + '/a/x', 'one');
      await f.chmod(p + '/a/x', 0o640);
      await f.link(p + '/a/x', p + '/other');
      await f.symlink('a/b', p + '/relative');
      await f.symlink('relative/../x', p + '/indirect');
      const results: unknown[] = [
        await f.readFile(p + '/indirect', 'utf8'),
        await f.readlink(p + '/relative'),
        (await f.realpath(p + '/relative/../x')).slice(p.length),
      ];
      await f.utimes(p + '/a/x', 1234, 5678);
      const st = await f.stat(p + '/other', { bigint: true });
      results.push([
        st.mode,
        st.nlink,
        st.size,
        st.mtimeMs,
        st.isFile(),
        (await f.lstat(p + '/indirect')).isSymbolicLink(),
      ]);
      await f.copyFile(p + '/a/x', p + '/copy');
      await f.appendFile(p + '/other', '!');
      results.push(
        await f.readFile(p + '/copy', 'utf8'),
        await f.readFile(p + '/a/x', 'utf8'),
      );
      await f.rename(p + '/a', p + '/moved');
      const children = await f.readdir(p, { withFileTypes: true });
      results.push(
        children.map((e) => [e.name, e.isDirectory(), e.isSymbolicLink()]).sort(),
      );
      results.push(
        await code(() => f.readFile(p + '/indirect')),
        await code(() => f.unlink(p + '/moved')),
        await code(() => f.rmdir(p + '/moved')),
      );
      return results;
    }),
);
test('native differential: holes, overwrite, truncate and shrink/regrow across chunk boundaries', async () =>
  paired(async (f: FS, p: string) => {
    const h = await f.open(p, 'w+');
    try {
      const source = Buffer.alloc(1800);
      for (let i = 0; i < source.length; i++) source[i] = i % 251;
      await h.write(source);
      await h.write('hello', 510, 'utf8');
      await h.truncate(769);
      await h.truncate(2300);
      await h.writev([Buffer.from('ab'), Buffer.from('cd')], 2047);
      const dst = [Buffer.alloc(3), Buffer.alloc(9)];
      const r = await h.readv(dst, 2045);
      return [
        r.bytesRead,
        Buffer.concat(dst).toString('hex'),
        (await f.readFile(p)).toString('hex'),
      ];
    } finally {
      await h.close();
    }
  }));
test('native differential: handle survives replacement, unlink, and positional reads leave cursor alone', async () =>
  paired(async (f: FS, p: string) => {
    await f.mkdir(p);
    await f.writeFile(p + '/old', 'abcdef');
    const h = await f.open(p + '/old', 'r+');
    try {
      await f.writeFile(p + '/new', 'new');
      await f.rename(p + '/new', p + '/old');
      const a = await h.read({ length: 2 }),
        b = await h.read({ position: 3, length: 2 });
      await h.write('XY');
      await f.unlink(p + '/old');
      const rest = await h.readFile('utf8');
      const st = await h.stat();
      return [
        a.buffer.toString('utf8', 0, 2),
        b.buffer.toString('utf8', 0, 2),
        rest,
        st.nlink,
        st.size,
      ];
    } finally {
      await h.close();
    }
  }));
test(
  'native differential: exclusive flags, cyclic links, missing components and directories',
  { skip: linuxOracle },
  async () =>
    paired(async (f: FS, p: string) => {
      await f.mkdir(p);
      await f.writeFile(p + '/f', 'x');
      await f.symlink('b', p + '/a');
      await f.symlink('a', p + '/b');
      await f.symlink('absent', p + '/dangling');
      await f.symlink('.', p + '/dirlink');
      const ops = [
        () => f.stat(p + '/a'),
        () => f.stat(p + '/f/../f'),
        () => f.stat(p + '/none/../f'),
        () => f.writeFile(p + '/dangling', 'x', { flag: 'wx' }),
        () => f.readFile(p),
        () => f.rename(p, p + '/sub'),
        () => f.unlink(p + '/dirlink/'),
        () => f.rmdir(p + '/dirlink/'),
        () => f.readFile(p + '/f/'),
        () => f.writeFile(p + '/new/', 'x'),
      ];
      return Promise.all(ops.map(code));
    }),
);
test(
  'native differential: raw byte names including invalid UTF-8, file URLs and Dir async iteration',
  { skip: linuxOracle },
  async () =>
    paired(async (f: FS, p: string) => {
      await f.mkdir(p);
      const name = Buffer.concat([
        Buffer.from(p + '/'),
        Buffer.from([0x81, 0xff]),
      ]);
      await f.writeFile(name, Buffer.from([0, 255]));
      await f.writeFile(new URL('file://' + p + '/ascii'), 'url');
      // Node types omit the runtime's buffer encoding for opendir; Bun then yields Buffers, Node Dirents.
      const d = await f.opendir(p, { encoding: 'buffer' as BufferEncoding }),
        names: string[] = [];
      for await (const entry of d as AsyncIterable<{ name?: Buffer }>) {
        assert.equal(Buffer.isBuffer(entry), !!process.versions.bun);
        names.push(Buffer.from(entry.name ?? (entry as Buffer)).toString('hex'));
      }
      return [names.sort(), (await f.readFile(name)).toString('hex')];
    }),
);
test('native differential: recursive cp, glob, dir cleanup and create/dispose temporary directory', async () =>
  paired(async (f: FS, p: string) => {
    await f.mkdir(p + '/src/a', { recursive: true });
    await f.writeFile(p + '/src/a/x.ts', 'a');
    await f.writeFile(p + '/src/y.md', 'y');
    await f.cp(p + '/src', p + '/dest', {
      recursive: true,
      filter: async (x: string) => !String(x).endsWith('.md'),
    });
    const hits: string[] = [];
    for await (const s of f.glob('**/*.ts', { cwd: p })) hits.push(s);
    const temp = await f.mkdtempDisposable(p + '/temp-');
    await f.writeFile(temp.path + '/f', 'x');
    await temp.remove();
    return [
      hits.sort(),
      await code(() => f.stat(temp.path)),
      (await f.readdir(p + '/dest', { recursive: true })).sort(),
    ];
  }));
test('concurrent append, mutually exclusive create, hardlink identity and unlink with open writer', async () => {
  const v = await createVfs();
  try {
    const creates = await Promise.all(
      Array.from({ length: 12 }, () =>
        code(() => v.writeFile('log', '', { flag: 'wx' })),
      ),
    );
    assert.equal(creates.filter((x) => x === 'OK').length, 1);
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        v.appendFile('log', Buffer.from([i])),
      ),
    );
    assert.deepEqual(
      [...(await v.readFile('log'))].sort((a, b) => a - b),
      Array.from({ length: 48 }, (_, i) => i),
    );
    await v.link('log', 'copy');
    assert.equal((await v.stat('log')).ino, (await v.stat('copy')).ino);
    const h = await v.open('log', 'a+');
    await v.unlink('log');
    await v.unlink('copy');
    await h.write('tail');
    assert.equal((await h.stat()).size, 52);
    await h.close();
    assert.equal(await code(() => h.stat()), 'EBADF');
  } finally {
    await v.close();
  }
});
test('callback fds, numeric read/write, streams and WHATWG BYOB reader', async () => {
  const v = await createVfs();
  try {
    const fs = v.fs,
      fd = await promisify(fs.open)('x', 'w+');
    const result = await new Promise((res, rej) =>
      fs.write(fd, 'abcdef', 0, 'utf8', (e, n, s) =>
        e ? rej(e) : res([n, s]),
      ),
    );
    assert.deepEqual(result, [6, 'abcdef']);
    await promisify(fs.close)(fd);
    const w = fs.createWriteStream('w');
    const done = once(w, 'close');
    w.end('abc');
    await done;
    let text = '';
    for await (const b of fs.createReadStream('x', {
      start: 1,
      end: 3,
      highWaterMark: 2,
    }))
      text += String(b);
    assert.equal(text, 'bcd');
    const h = await v.open('w', 'r');
    const reader = h.readableWebStream().getReader({ mode: 'byob' });
    let out = '';
    for (;;) {
      const r = await reader.read(new Uint8Array(2));
      if (r.done) break;
      out += Buffer.from(r.value).toString();
    }
    assert.equal(out, 'abc');
    await h.close();
  } finally {
    await v.close();
  }
});
test('watch iterator observes committed writes and aborts pending reads', async () => {
  const v = await createVfs();
  try {
    const a = new AbortController(),
      w = v.watch('/', { signal: a.signal });
    const pending = w.next();
    await v.writeFile('x', 'hi');
    assert.deepEqual((await pending).value, {
      eventType: 'rename',
      filename: 'x',
    });
    a.abort();
    await assert.rejects(w.next(), { code: 'ABORT_ERR' });
    await w.return!();
  } finally {
    await v.close();
  }
});
test('permissions, no access through non-searchable parents, distinct mounted volumes', async () => {
  const backend = createMemoryBackend(),
    v = await createVfs({ backend, uid: 123, gid: 321, umask: 0o027 });
  try {
    await v.mkdir('/d');
    await v.writeFile('/d/x', 'x');
    assert.equal((await v.stat('d/x')).mode & 0o777, 0o640);
    await v.chmod('d', 0o600);
    await assert.rejects(v.readFile('d/x'), { code: 'EACCES' });
    await assert.rejects(createVfs({ backend }), { code: 'EBUSY' });
  } finally {
    await v.close();
  }
});
test('foreign descriptors cannot cross mount boundaries', async () => {
  const a = await createVfs(),
    b = await createVfs();
  try {
    const h1 = await a.open('x', 'w+'),
      h2 = await b.open('x', 'w+');
    assert.notEqual(h1.fd, h2.fd);
    await assert.rejects(promisify(b.fs.fstat)(h1.fd), { code: 'EBADF' });
    // Node accepts a null path when the descriptor option names the file.
    assert.throws(() => b.fs.createWriteStream(null as unknown as string, { fd: h1 }), {
      code: 'EBADF',
    });
    assert.equal((await h1.stat()).size, 0);
    await h1.close();
    await h2.close();
  } finally {
    await a.close();
    await b.close();
  }
});
test('runtime stream classes use mounted fds for buffered UTF-8 writes and FileHandle.readLines', async () => {
  const v = await createVfs();
  try {
    const handle = await v.open('log', 'a+');
    const stream = new v.fs.Utf8Stream({ fd: handle.fd });
    const closed = once(stream, 'close');
    stream.write('one\ntwo\n');
    stream.end();
    await closed;
    const r = await v.open('log');
    try {
      assert.deepEqual(await Array.fromAsync(r.readLines()), ['one', 'two']);
    } finally {
      await r.close();
    }
  } finally {
    await v.close();
  }
});
