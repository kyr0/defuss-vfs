// VERIFIED: Bundles the browser consumer from the installed package with esbuild (browser conditions, as an application
// bundler resolves them), serves it on loopback and runs it in Chromium, Firefox and WebKit through Playwright.
// Usage: browser.ts <input file> <report.json>
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const [input, report] = process.argv.slice(2);
if (!input || !report) throw new Error('usage: browser.ts <input file> <report.json>');
const log = (level: string, message: string) =>
  console.log(`${new Date().toISOString()} ${level} ${message}`);
const out = path.resolve('web');
const bundle = await build({
  entryPoints: { main: 'browser-main.ts', worker: 'browser-worker.ts' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  outdir: out,
  metafile: true,
  logLevel: 'warning',
});
const files: Record<string, [string, Buffer]> = {
  '/': ['text/html', Buffer.from('<!doctype html><meta charset="utf-8"><script type="module" src="/main.js"></script>')],
  '/main.js': ['text/javascript', await fs.readFile(path.join(out, 'main.js'))],
  '/worker.js': ['text/javascript', await fs.readFile(path.join(out, 'worker.js'))],
  '/sample.bin': ['application/octet-stream', await fs.readFile(input)],
};
const server = createServer((req, res) => {
  const file = files[new URL(req.url ?? '/', 'http://127.0.0.1').pathname];
  res.writeHead(file ? 200 : 404, file ? { 'content-type': file[0] } : {}).end(file?.[1]);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
// 127.0.0.1 is a potentially trustworthy origin, so OPFS and Web Locks are available without TLS.
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const engines: Record<string, unknown> = {};
try {
  for (const engine of [chromium, firefox, webkit]) {
    // A fresh persistent profile per engine starts with an empty origin-private file system. Not an ephemeral
    // context: WebKit rejects OPFS in those, like private browsing (UnknownError, reported as IO_ERROR).
    const context = await engine.launchPersistentContext(await fs.mkdtemp(path.resolve('profile-')));
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(url);
      const handle = await page.waitForFunction(
        () => (globalThis as { vfsResult?: unknown }).vfsResult,
        null,
        { timeout: 60000 },
      );
      const result = (await handle.jsonValue()) as { checks?: object; error?: string };
      if (result.error || errors.length)
        throw new Error(`${engine.name()}: ${result.error ?? errors.join('; ')}`);
      const agent = await page.evaluate(() => navigator.userAgent);
      engines[engine.name()] = { userAgent: agent, checks: result.checks };
      log('INFO', `browser checks passed engine=${engine.name()} userAgent="${agent}"`);
    } finally {
      await context.close();
    }
  }
} finally {
  server.close();
}
const bytes = Object.fromEntries(
  Object.entries(bundle.metafile.outputs).map(([name, o]) => [path.basename(name), o.bytes]),
);
await fs.mkdir(path.dirname(report), { recursive: true });
await fs.writeFile(
  report,
  JSON.stringify({ at: new Date().toISOString(), input, bundleBytes: bytes, engines }, null, 2) + '\n',
);
log('INFO', 'report written path=' + report);
