// VERIFIED: Sequential in-process latency of common operations on a native file-backed volume with a warm page cache; prints
// medians and p95 per operation as JSON. It measures no concurrency, HTTP or cold start.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createVfs } from '../src/index.ts';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'defuss-vfs-bench-'));
const v = await createVfs({ root });
const rows: { operation: string; n: number; medianMs: number; p95Ms: number }[] =
  [];
async function measure(
  operation: string,
  fn: (i: number) => Promise<unknown>,
  n: number,
) {
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn(i);
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const pct = (p: number) => +samples[Math.ceil(samples.length * p) - 1].toFixed(3);
  rows.push({ operation, n, medianMs: pct(0.5), p95Ms: pct(0.95) });
}
try {
  const large = Buffer.alloc(4 * 1024 * 1024, 77),
    small = Buffer.alloc(4096, 99);
  await v.objects.put('warmup', small);
  await measure('overwrite 4 MiB', () => v.objects.put('large', large), 20);
  await measure('read 4 MiB', () => v.objects.get('large'), 40);
  await measure(
    'read 4 KiB range',
    (i: number) =>
      v.objects.get('large', {
        offset: (i * 7951) % large.length,
        length: 4096,
      }),
    150,
  );
  await measure(
    'put new 4 KiB key',
    (i) => v.objects.put('many/' + i, small),
    100,
  );
  await measure(
    'list prefix (100 keys)',
    () => v.objects.list({ prefix: 'many/' }),
    100,
  );
  await measure(
    'copy 4 MiB using shared chunks',
    (i) => v.copyFile('large', 'copy' + i),
    25,
  );
  console.log(
    JSON.stringify(
      {
        runtime: process.versions.bun
          ? 'Bun ' + process.versions.bun
          : 'Node ' + process.version,
        os: os.platform() + ' ' + os.arch(),
        chunkBytes: 262144,
        backend: 'createFileBackend',
        warmPageCache: true,
        rows,
      },
      null,
      2,
    ),
  );
} finally {
  await v.close();
  await fs.rm(root, { recursive: true, force: true });
}
