// The browser host against the runtime's own modules as oracle: browsers cannot run this suite, so the pure parts of
// src/host.browser.ts are compared here with the Node built-ins they stand in for.
import assert from 'node:assert/strict';
import { Buffer as NativeBuffer } from 'node:buffer';
import { constants as fsConstants, Dirent } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callbackify } from 'node:util';
import * as browser from '../src/host.browser.ts';

const encodings = [
  'utf8',
  'utf-8',
  'utf16le',
  'ucs2',
  'latin1',
  'binary',
  'base64',
  'base64url',
  'hex',
  'ascii',
  'UTF8',
  'HEX',
  'Base64Url',
  // Node accepts encoding names in any case at runtime; BufferEncoding lists the lowercase spellings only.
] as readonly string[] as readonly BufferEncoding[];
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

test('browser host encodes and decodes every Node encoding like the native Buffer', () => {
  const texts = ['', 'aGk_-w', 'aGk/+w==', 'hé ✓ 😀', '\u0000ÿĀ', 'ff00zz', 'abc', 'A0g1', '_-', ' \t', '\ud800x', '\udc00', '\ufeffbom'];
  for (const encoding of encodings)
    for (const text of texts)
      assert.deepEqual(
        [...browser.encode(text, encoding)],
        [...NativeBuffer.from(text, encoding)],
        `encode ${encoding} ${JSON.stringify(text)}`,
      );
  for (const bytes of [
    [0, 1, 62, 63, 127, 128, 0xc3, 0xa9, 0xf0, 0x9f, 250, 255],
    [0xef, 0xbb, 0xbf, 0x41, 0xe2, 0x82],
    [0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xf4, 0x90, 0x80, 0x80, 0x41],
  ])
    for (const encoding of encodings)
      assert.equal(
        browser.decode(browser.Buffer.from(bytes), encoding),
        NativeBuffer.from(bytes).toString(encoding),
        `decode ${encoding} ${bytes}`,
      );
});

test('browser host callbackify settles callbacks like util.callbackify', async () => {
  // The message is left out: Bun's own callbackify words the falsy-rejection message differently from Node.
  type Settled = [unknown, unknown, unknown];
  const settle = (wrap: typeof callbackify, fn: (...a: unknown[]) => Promise<unknown>) =>
    new Promise<Settled>((resolve) =>
      (wrap(fn) as (this: unknown, ...a: unknown[]) => void).call(
        { factor: 3 },
        7,
        (e: { code?: string; reason?: unknown } | null, value: unknown) =>
          resolve([e?.code, e?.reason, value]),
      ),
    );
  const cases: ((...a: unknown[]) => Promise<unknown>)[] = [
    async function (this: { factor: number }, n) {
      return (n as number) * this.factor;
    },
    async () => {
      throw Object.assign(new Error('failed'), { code: 'EFAIL' });
    },
    () => Promise.reject(null),
    () => Promise.reject(0),
  ];
  for (const fn of cases)
    assert.deepEqual(await settle(browser.callbackify, fn), await settle(callbackify, fn));
  const noCallback = (wrap: typeof callbackify) =>
    codeOf(() => (wrap(async () => 1) as (...a: unknown[]) => void)(1));
  assert.equal(noCallback(browser.callbackify), noCallback(callbackify));
});

test('browser host fileURLToPath matches url.fileURLToPath for POSIX file URLs', () => {
  for (const href of [
    'file:///a/b%20c',
    'file:///%E2%9C%93',
    'file://localhost/x',
    pathToFileURL('/tmp/ä #?%').href,
  ])
    assert.equal(browser.fileURLToPath(new URL(href)), fileURLToPath(new URL(href)), href);
  for (const href of ['http://x/a', 'file://host/a', 'file:///a%2Fb'])
    assert.equal(
      codeOf(() => browser.fileURLToPath(new URL(href))),
      codeOf(() => fileURLToPath(new URL(href))),
      href,
    );
});

test('browser host posix paths match path.posix', () => {
  const p = browser.posix;
  for (const s of ['/', '/a/b/', 'a//b/../c', '/a/./b/.', '..', '/x.tar.gz', '.hidden', 'a/b.', ''])
    for (const f of ['normalize', 'dirname', 'basename', 'extname', 'isAbsolute'] as const)
      assert.equal(p[f](s), path.posix[f](s), `${f}(${JSON.stringify(s)})`);
  for (const [a, b] of [
    ['a', '../b'],
    ['/x/y', 'z/..'],
    ['/', '/'],
    ['/a/b', '/a/c/d'],
  ]) {
    assert.equal(p.join(a, b), path.posix.join(a, b));
    assert.equal(p.resolve('/', a, b), path.posix.resolve('/', a, b));
    assert.equal(p.relative('/' + a, '/' + b), path.posix.relative('/' + a, '/' + b));
  }
});

test('browser host Dirent predicates match the native Dirent for every type code', () => {
  const Native = Dirent as unknown as new (name: string, type: number, parentPath: string) => Dirent;
  const predicates = [
    'isFile',
    'isDirectory',
    'isSymbolicLink',
    'isFIFO',
    'isSocket',
    'isCharacterDevice',
    'isBlockDevice',
  ] as const;
  for (let type = 0; type <= 7; type++) {
    const native = new Native('n', type, '/p'),
      virtual = new browser.DirentBase('n', type, '/p');
    assert.deepEqual(
      [virtual.name, virtual.parentPath, ...predicates.map((m) => virtual[m]())],
      [native.name, native.parentPath, ...predicates.map((m) => native[m]())],
      `type ${type}`,
    );
  }
});

test(
  'browser host fs constants and errno numbers equal the native Linux values',
  { skip: process.platform !== 'linux' && 'the tables describe Linux' },
  () => {
    const native: Record<string, unknown> = { ...fsConstants };
    // The tables are Node's. Bun 1.4.5 omits Node's Windows-only UV_FS_O_* flags (0 on Linux), so under Bun only the
    // constants it defines are compared.
    for (const [k, v] of Object.entries(browser.constants))
      if (!process.versions.bun || k in native) assert.equal(v, native[k], k);
    const errno: Record<string, unknown> = { ...osConstants.errno };
    for (const [k, v] of Object.entries(browser.errnoNumbers)) assert.equal(v, errno[k], k);
  },
);
