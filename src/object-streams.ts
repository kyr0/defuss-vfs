// VERIFIED: putStream and getStream. A streamed PUT pins its staged chunks while waiting for input and publishes one inode update
// at the end, so no reader sees a partial object; a streamed GET pins one version while the consumer reads it.
import { Buffer } from '#host';
import type { Change, Volume } from './engine.ts';
import { destination, head, key, type Conditions } from './rpc.ts';
import { abort, view } from './posix.ts';
import type { ObjectHead } from './types.ts';

type Source =
  | Iterable<ArrayBufferView | string>
  | AsyncIterable<ArrayBufferView | string>
  | ReadableStream<Uint8Array>;

export function streamObjects(v: Volume) {
  return {
    async putStream(
      name: string,
      source: Source,
      { signal, ...conditions }: Conditions & { signal?: AbortSignal } = {},
    ): Promise<ObjectHead> {
      const k = key(name),
        refs: { name: string; length: number }[] = [];
      const pending = Buffer.alloc(v.chunk);
      let used = 0,
        size = 0;
      async function stage() {
        const ref = await v.run('stage', async (tx) => {
          const r = await tx.save(pending.subarray(0, used));
          tx.after.push(() => v.ref(r.name, 1));
          return r;
        });
        refs.push(ref);
        used = 0;
      }
      try {
        abort(signal);
        for await (const piece of source as AsyncIterable<
          ArrayBufferView | string
        >) {
          const b =
            typeof piece === 'string' ? Buffer.from(piece) : view(piece);
          for (let at = 0; at < b.length; ) {
            abort(signal);
            const n = Math.min(b.length - at, v.chunk - used);
            b.copy(pending, used, at, at + n);
            at += n;
            used += n;
            size += n;
            if (used === v.chunk) await stage();
          }
        }
        if (used) await stage();
        return await v.run('put', (tx) => {
          abort(signal);
          const { n, l } = destination(tx, k, conditions);
          n.size = size;
          n.blocks = Object.fromEntries(refs.map((r, i) => [i, r]));
          tx.touchContent(n);
          tx.changes.push(['change', l.path, n.id]);
          return head(k, n);
        });
      } finally {
        // An uncertain publication fences the mount. Recovery reconstructs references from the committed head.
        if (refs.length && !v.closing && !v.uncertain)
          await v.unpin(refs.map((r) => r.name));
      }
    },
    async getStream(
      name: string,
    ): Promise<{ metadata: ObjectHead; stream: ReadableStream<Uint8Array> }> {
      const k = key(name);
      return v.inspect('snapshot', (tx: Change) => {
        const n = tx.node(tx.resolve(k).id);
        if (n.kind !== 'file') tx.err('EISDIR', k);
        tx.allow(n, 4, k);
        const pins = v.pin(n);
        let position = 0,
          done = false,
          pending: Promise<Buffer> | undefined;
        function finish() {
          if (done) return;
          done = true;
          v.events.off('unmount', finish);
          return v.track(
            Promise.resolve(pending)
              .catch(() => {})
              .then(() => v.unpin(pins)),
          );
        }
        v.events.once('unmount', finish);
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              v.inspect('read', () => {});
              if (position === n.size) {
                await finish();
                controller.close();
                return;
              }
              pending = v.track(
                tx.read(n, position, Math.min(v.chunk, n.size - position)),
              );
              const bytes = await pending;
              if (!done) {
                position += bytes.length;
                controller.enqueue(bytes);
              } else controller.error(new Error('snapshot closed'));
            } catch (error) {
              await finish();
              controller.error(error);
            }
          },
          cancel: finish,
        });
        return { metadata: head(k, n), stream };
      });
    },
  };
}
