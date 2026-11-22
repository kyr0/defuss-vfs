import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createVfs, type Vfs } from '../src/index.ts';

// Native fs/promises and a mount both satisfy the promise surface a differential test drives.
type FS = Vfs['promises'];
// The VFS implements Linux semantics; macOS native fs differs (unlink(dir) EPERM, 32-link limit, UTF-8-only names, /private temp paths).
const linuxOracle =
  process.platform !== 'linux' && 'native oracle requires Linux fs semantics';
function sequence(seed: number) {
  let state = seed;
  return (max: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % max;
  };
}
const run = async (f: () => Promise<unknown>) => {
  try {
    return { v: await f() };
  } catch (e) {
    return { code: (e as NodeJS.ErrnoException).code };
  }
};
test(
  'seeded native differential: 400 namespace and file mutations, byte and inode-link state after every operation',
  { skip: linuxOracle },
  async () => {
    const rnd = sequence(0xbadc0de),
      v = await createVfs({ chunkSize: 512 });
    const host = await fs.mkdtemp(path.join(tmpdir(), 'defuss-trace-'));
    const names = ['x', 'y', 'z', 'd/a', 'd/b', 'd/c', 'k', 'j'];
    await v.mkdir('/d');
    await fs.mkdir(host + '/d');
    try {
      for (let step = 0; step < 400; step++) {
        const a = names[rnd(names.length)],
          b = names[rnd(names.length)],
          action = rnd(11),
          n = rnd(1100),
          text = 'x' + rnd(999);
        const ops = (api: FS, root: string) => [
          () => api.writeFile(root + a, text),
          () => api.appendFile(root + a, text),
          () => api.rename(root + a, root + b),
          () => api.link(root + a, root + b),
          () => api.unlink(root + a),
          () => api.truncate(root + a, n),
          () => api.copyFile(root + a, root + b),
          () => api.writeFile(root + a, text, { flag: 'wx' }),
          () => api.readFile(root + a, 'hex'),
          () => api.symlink(path.posix.basename(a), root + b),
          async () => {
            const h = await api.open(root + a, 'r+');
            try {
              await h.write(text, n, 'utf8');
            } finally {
              await h.close();
            }
          },
        ];
        const got = await run(ops(v, '/')[action]),
          expected = await run(ops(fs, host + '/')[action]);
        assert.deepEqual(
          got,
          expected,
          JSON.stringify({ step, a, b, action, n }),
        );
        async function state(api: FS, base: string) {
          return Promise.all(
            names.map(async (name) => {
              const s = await api.lstat(base + name).catch((e: NodeJS.ErrnoException) => {
                if (e.code !== 'ENOENT') throw e;
              });
              if (!s) return null;
              if (s.isSymbolicLink())
                return ['link', await api.readlink(base + name), s.nlink];
              return [s.nlink, (await api.readFile(base + name)).toString('hex')];
            }),
          );
        }
        assert.deepEqual(
          await state(v, '/'),
          await state(fs, host + '/'),
          'state after step ' + step,
        );
      }
    } finally {
      await v.close();
      await fs.rm(host, { recursive: true, force: true });
    }
  },
);
test('glob native differential: globstars, braces, literal subpaths, dotfiles, exclusions, and Dirent results', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'defuss-glob-')),
    v = await createVfs();
  async function suite(f: FS, p: string) {
    await f.mkdir(p + '/s/sub', { recursive: true });
    for (const k of ['.hidden', 'a.js', 'a.ts', 's/sub/x.ts', 's/sub/y.js'])
      await f.writeFile(p + '/' + k, 'x');
    let out = [];
    for (const pattern of [
      '**',
      '**/*',
      './**/*',
      's/',
      '{s,other}/**',
      '**/*.{ts,js}',
      '.*',
    ]) {
      const found = [];
      for await (const value of f.glob(pattern, { cwd: p })) found.push(value);
      out.push(found.sort());
    }
    const typed = [];
    for await (const e of f.glob('**/*.js', {
      cwd: p,
      withFileTypes: true,
      exclude: ['s/sub/**'],
    }))
      typed.push([e.name, e.isFile()]);
    return [...out, typed.sort()];
  }
  try {
    assert.deepEqual(
      await suite(v, '/sample'),
      await suite(fs, root + '/sample'),
    );
  } finally {
    await v.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
