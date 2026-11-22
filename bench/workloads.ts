// Optional VFS_MODULE selects a second checked-out release for an apples-to-apples comparison.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createFileBackend } from 'defuss-dbsonl/server';
import type { OpenOptions, StorageFile } from 'defuss-storage';
import type { Vfs } from '../src/index.ts';

const { createVfs } = (await import(
  process.env.VFS_MODULE || '../src/index.ts'
)) as typeof import('../src/index.ts');
const kib = 1024,
  mib = kib * kib;
async function run(chunkSize: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfs-workload-'));
  let v: Vfs | undefined;
  try {
    const base = await createFileBackend(root, { scanWorkers: 0 }),
      s = base.storage;
    let read = 0,
      written = 0,
      writerEntered: (() => void) | undefined;
    const backend = {
      ...base,
      storage: {
        capabilities: s.capabilities,
        list: () => s.list(),
        remove: (k: string) => s.remove(k),
        async open(k: string, o?: OpenOptions) {
          const f = await s.open(k, o);
          if (!k.startsWith('vb-')) return f;
          return new Proxy(f, {
            get(t, p) {
              if (p === 'readInto')
                return async (pos: number, b: Uint8Array) => {
                  const n = await t.readInto(pos, b);
                  read += n;
                  return n;
                };
              if (p === 'write')
                return async (pos: number, b: Uint8Array) => {
                  writerEntered?.();
                  writerEntered = undefined;
                  await t.write(pos, b);
                  written += b.length;
                };
              const value = t[p as keyof StorageFile];
              return typeof value === 'function' ? value.bind(t) : value;
            },
          });
        },
      },
    };
    const vfs = (v = await createVfs({ backend, chunkSize }));
    const b = Buffer.alloc(4 * mib, 77),
      small = Buffer.alloc(4096, 46),
      rows: Record<string, number | string>[] = [];
    async function measure(
      name: string,
      n: number,
      logicalBytes: number,
      fn: (i: number) => Promise<unknown>,
    ) {
      const samples: number[] = [];
      read = written = 0;
      for (let i = 0; i < n; i++) {
        const start = performance.now();
        await fn(i);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      rows.push({
        name,
        n,
        logicalBytes,
        readBytes: read,
        writtenBytes: written,
        medianMs: +samples[Math.ceil(n * 0.5) - 1].toFixed(3),
        p95Ms: +samples[Math.ceil(n * 0.95) - 1].toFixed(3),
      });
    }
    await vfs.objects.put('warmup', small);
    await measure('stream PUT 4 MiB', 8, b.length, () =>
      vfs.objects.putStream('seq', [b]),
    );
    await measure('stream GET 4 MiB', 12, b.length, async () => {
      const { stream } = await vfs.objects.getStream('seq');
      for await (const _part of stream) {
      }
    });
    const h = await vfs.open('seq', 'r+');
    try {
      let state = 19073;
      await measure('random 4 KiB overwrite', 64, small.length, () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return h.write(small, 0, small.length, ((state >>> 12) % 1024) * 4096);
      });
    } finally {
      await h.close();
    }
    await measure(
      'stream GET 4 MiB after 64 overwrites',
      12,
      b.length,
      async () => {
        const { stream } = await vfs.objects.getStream('seq');
        for await (const _part of stream) {
        }
      },
    );
    await measure('append 4 KiB', 96, small.length, () =>
      vfs.appendFile('append', small),
    );
    async function latency(fn: () => Promise<unknown>) {
      const start = performance.now();
      await fn();
      return performance.now() - start;
    }
    const head = () => vfs.objects.head('warmup'),
      get = () => vfs.objects.get('warmup', { offset: 512, length: 1024 });
    const idle: number[] = [],
      heads: number[] = [],
      gets: number[] = [];
    for (let i = 0; i < 9; i++) {
      idle.push(await latency(head));
      const started = Promise.withResolvers<void>();
      writerEntered = started.resolve;
      const put = vfs.objects.put('queued', Buffer.alloc(16 * mib, 7));
      await started.promise;
      const [headMs, getMs] = await Promise.all([latency(head), latency(get)]);
      heads.push(headMs);
      gets.push(getMs);
      await put;
    }
    function percentiles(samples: number[]) {
      samples.sort((a, b) => a - b);
      return {
        n: samples.length,
        medianMs: +samples[4].toFixed(3),
        p95Ms: +samples[8].toFixed(3),
      };
    }
    return {
      chunkSize,
      rows,
      idleHead: percentiles(idle),
      headDuring16MiBPut: percentiles(heads),
      rangeDuring16MiBPut: percentiles(gets),
    };
  } finally {
    await v?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
const runs: unknown[] = [];
for (const k of [16, 64, 256]) runs.push(await run(k * kib));
console.log(
  JSON.stringify(
    {
      runtime: process.versions.bun
        ? 'Bun ' + process.versions.bun
        : 'Node ' + process.version,
      platform: os.platform() + ' ' + os.arch(),
      backend: 'file',
      runs,
    },
    null,
    2,
  ),
);
