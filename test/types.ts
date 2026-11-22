import { createVfs } from '../src/index.ts';
import { createRpcServer } from 'defuss-rpc/server';
import type { getRpcClient } from 'defuss-rpc/client';
async function exercise() {
  await using v = await createVfs({ chunkSize: 4096 });
  const h = await v.open('x', 'w+');
  await h.write('one');
  const text: string = await v.readFile('x', 'utf8');
  await h.close();
  const remote = { Vfs: v.rpc };
  createRpcServer(remote);
  type Client = Awaited<ReturnType<typeof getRpcClient<typeof remote>>>;
  const call = async (client: Client) => client.Vfs.get('x', { length: 2 });
  const page = await v.rpc.list({ prefix: 'x' });
  const { data, metadata } = await v.rpc.getWithMetadata('x', {
    offset: 1,
    length: 1,
  });
  const updated = await v.rpc.put('x', data, { ifMatch: metadata.revision });
  await v.rpc.delete('x', { ifMatch: updated.revision });
  const blob = data.buffer;
  await v.objects.putStream('copy', [new Uint8Array(blob)]);
  return { text, page, call };
}
void exercise;
// The core type-checks against host.node.ts only; this keeps the browser host's exports assignable to it.
import type * as NodeHost from '../src/host.node.ts';
import type * as BrowserHost from '../src/host.browser.ts';
export const browserHostMatches = (h: typeof BrowserHost): typeof NodeHost => h;
export const nodeHostMatches = (h: typeof NodeHost): typeof BrowserHost => h;
