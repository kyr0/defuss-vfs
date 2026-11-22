// VERIFIED: Node.js and Bun host: the runtime's own primitives. package.json#imports maps #host here under the `node` condition.
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import native, {
  constants,
  Dirent,
  ReadStream,
  Stats,
  WriteStream,
  type StatFsOptions,
  type Utf8Stream,
} from 'node:fs';
import { statfs } from 'node:fs/promises';
import { constants as osConstants, freemem, totalmem } from 'node:os';
import posix from 'node:path/posix';
import { createInterface as readline } from 'node:readline';
import { fileURLToPath as nodeFileURLToPath } from 'node:url';
import { callbackify } from 'node:util';

export { Buffer, EventEmitter, callbackify, constants, posix };
/** Callers pass URL objects only; the browser host implements that form. */
export const fileURLToPath: (url: URL) => string = nodeFileURLToPath;
/** readline's line interface; undefined where the host has no readline. */
export const createInterface: typeof readline | undefined = readline;
/** Text to bytes and back in a Node encoding; the browser host adds the encodings its Buffer lacks. */
export const encode = (text: string, encoding: BufferEncoding = 'utf8'): Buffer =>
  Buffer.from(text, encoding);
export const decode = (bytes: Buffer, encoding: BufferEncoding = 'utf8'): string =>
  bytes.toString(encoding);
/** Host errno numbers, so error objects carry the values this platform's fs uses. */
export const errnoNumbers: Record<string, number | undefined> = osConstants.errno;
/** The host classes mounts extend, so `instanceof fs.Stats` and `instanceof fs.Dirent` hold. */
export const NativeStats: typeof Stats | undefined = Stats;
// @types/node declares no public Dirent constructor; the runtime one takes (name, type, parentPath).
export const DirentBase = Dirent as unknown as new <Name extends string | Buffer>(
  name: Name,
  type: number | undefined,
  parentPath: string,
) => Dirent<Name>;
/** Node's stream classes for the callback facade; undefined where the host has none. */
export const streams:
  | {
      ReadStream: typeof ReadStream;
      WriteStream: typeof WriteStream;
      Utf8Stream: typeof Utf8Stream | undefined;
    }
  // Read from the module object: a runtime without Utf8Stream must still load this host.
  | undefined = { ReadStream, WriteStream, Utf8Stream: native.Utf8Stream };
const versions = process.versions;
export const runtime = {
  bun: !!versions.bun,
  // Node 25 removed fs.rmdir's recursive option; Bun keeps it.
  rejectsRecursiveRmdir: !versions.bun && Number(versions.node.split('.')[0]) >= 25,
};
/** Process credentials a mount inherits unless its options name others. */
export function credentials(): {
  uid: number;
  gid: number;
  groups: number[] | undefined;
  umask: number;
} {
  return {
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    groups: process.getgroups?.(),
    umask: process.umask(),
  };
}
/** statfs of a native volume root; memory volumes report host RAM through capacity(). */
export const statfsRoot: ((root: string, o?: StatFsOptions) => Promise<object>) | undefined =
  (root, o) => statfs(root, o);
export async function capacity(): Promise<{ total: number; free: number }> {
  return { total: totalmem(), free: freemem() };
}
