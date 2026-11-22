// VERIFIED: The page: a memory volume runs on the main thread, an OPFS root does not (sync access handles exist only in
// workers), and the OPFS flow runs in a dedicated worker. The result lands on window.vfsResult for the driver.
import { createVfs } from 'defuss-vfs/browser';

type Result = { checks?: Record<string, unknown>; error?: string };
const page = globalThis as unknown as { vfsResult?: Result };

async function mainThread(): Promise<Record<string, unknown>> {
  const memory = await createVfs();
  await memory.writeFile('/x', 'main thread');
  const text = await memory.readFile('/x', 'utf8');
  await memory.close();
  const opfs = await createVfs({ root: 'main' }).then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );
  return { 'main.memory': text, 'main.opfs': opfs };
}

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const fromWorker = new Promise<Result>((resolve) => {
  worker.onmessage = (e: MessageEvent<Result>) => resolve(e.data);
  worker.onerror = (e: ErrorEvent) => resolve({ error: 'worker: ' + e.message });
});
Promise.all([mainThread(), fromWorker]).then(
  ([main, result]) => {
    page.vfsResult = result.error ? result : { checks: { ...main, ...result.checks } };
  },
  (e: Error) => {
    page.vfsResult = { error: String(e?.stack ?? e) };
  },
);
