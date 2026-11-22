// VERIFIED: Node.js and Bun entry: `root` names a dedicated native directory.
import { mountVfs } from './vfs.ts';
import type { MountOptions, Vfs } from './types.ts';

export type {
  BunIO,
  FileSink,
  MountOptions,
  ObjectAPI,
  ObjectHead,
  ObjectPage,
  RpcAPI,
  VirtualBunFile,
  Vfs,
  WriteCondition,
} from './types.ts';

/** Mount one independent POSIX namespace. All relative paths start at the virtual root. */
export function createVfs(options: MountOptions = {}): Promise<Vfs> {
  return mountVfs(options, async (root) =>
    // Loaded only for a root, so memory mounts never import the file backend.
    (await import('defuss-dbsonl/server')).createFileBackend(root, {
      scanWorkers: 0,
    }),
  );
}
export default createVfs;
export { createMemoryBackend } from 'defuss-dbsonl';
