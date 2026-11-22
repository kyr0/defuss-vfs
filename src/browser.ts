// VERIFIED: Browser entry: `root` names an OPFS namespace. The same API as index.ts, without Node's stream classes.
import { createOPFSStorage } from 'defuss-storage/opfs';
import { createBrowserBackend, type WebLockManager } from 'defuss-dbsonl/browser';
import { mountVfs } from './vfs.ts';
import type { BrowserVfs, MountOptions } from './types.ts';

export type {
  BrowserVfs,
  BunIO,
  FileSink,
  MountOptions,
  ObjectAPI,
  ObjectHead,
  ObjectPage,
  RpcAPI,
  VirtualBunFile,
  WriteCondition,
} from './types.ts';

/**
 * Mount one independent POSIX namespace. With a root, call it in a secure dedicated worker: OPFS sync access
 * handles exist only there. The mount lock is a Web Lock named after the root, so a second mount of an open root
 * fails with EBUSY as on Node.js.
 */
export async function createVfs(options: MountOptions = {}): Promise<BrowserVfs> {
  return (await mountVfs(options, async (root) => {
    const locks = (globalThis as unknown as { navigator: { locks: WebLockManager } })
      .navigator.locks;
    return createBrowserBackend(await createOPFSStorage({ name: root }), root, locks);
  })) as BrowserVfs;
}
export default createVfs;
export { createMemoryBackend } from 'defuss-dbsonl';
