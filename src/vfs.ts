// VERIFIED: The mount shared by both entries: index.ts (Node.js and Bun) and browser.ts (OPFS) differ only in how a root opens.
import type { Backend } from 'defuss-dbsonl';
import { runtime } from '#host';
import { Volume } from './engine.ts';
import { IO } from './io.ts';
import { namespace, type Namespace } from './namespace.ts';
import { bunFacade } from './bun.ts';
import { callbacks } from './callbacks.ts';
import { streamObjects } from './object-streams.ts';
import { rpcFacade, objectApi } from './rpc.ts';
import type { MountOptions, Vfs } from './types.ts';

type FdMethod = (...args: unknown[]) => Promise<unknown>;

/** Mounts one namespace; openRoot opens `options.root` on the entry's platform. Both entries return this object. */
export async function mountVfs(
  options: MountOptions,
  openRoot: (root: string) => Promise<Backend>,
): Promise<Vfs> {
  const volume = await Volume.mount(options, openRoot);
  try {
    const io = new IO(volume),
      promises: Namespace & Record<string, unknown> = namespace(
        volume,
        io,
        options.root,
      );
    if (runtime.bun) {
      const handle = (fd: number) =>
        io.get(fd) as unknown as Record<string, FdMethod>;
      for (const [name, m] of Object.entries({
        close: 'close',
        fsync: 'sync',
        fdatasync: 'datasync',
        fstat: 'stat',
        fchown: 'chown',
        fchmod: 'chmod',
        ftruncate: 'truncate',
        futimes: 'utimes',
        readv: 'readv',
        writev: 'writev',
      }))
        promises[name] = async (fd: number, ...args: unknown[]) =>
          handle(fd)[m](...args);
      promises.read = async (fd: number, ...args: unknown[]) =>
        (await io.get(fd).read(...args)).bytesRead;
      promises.write = async (fd: number, ...args: unknown[]) =>
        (await io.get(fd).write(...(args as [unknown]))).bytesWritten;
      promises.exists = async (p: unknown) => {
        try {
          await promises.access(p);
          return true;
        } catch {
          return false;
        }
      };
    }
    Object.freeze(promises);
    const bun = bunFacade(promises, io),
      fs = callbacks(promises, io),
      methods = objectApi(volume),
      rpc = rpcFacade(volume, promises, methods),
      objects = Object.freeze({ ...methods, ...streamObjects(volume) });
    const close = () => volume.close();
    return Object.freeze({
      ...promises,
      ...bun,
      bun,
      fs,
      promises,
      rpc,
      objects,
      compact: () =>
        volume.run('compact', async () => {
          const result = await volume.db.compact({ mode: 'exclusive' });
          await volume.db.collect();
          await volume.collect();
          return result;
        }),
      collect: () => volume.run('collect', () => volume.collect()),
      close,
      [Symbol.asyncDispose]: close,
    }) as unknown as Vfs;
  } catch (e) {
    await volume.close();
    throw e;
  }
}
