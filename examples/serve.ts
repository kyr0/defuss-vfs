// VERIFIED: Example loopback service: mounts one volume and serves vfs.rpc over defuss-rpc on 127.0.0.1, rejecting requests
// whose Host or Origin names another host. Usage: serve.ts <root> <port>. Logs one ISO-8601 line per lifecycle event and
// exits cleanly on SIGTERM.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pathToFileURL } from 'node:url';
import {
  createRpcServer,
  rpcRoute,
  addStreamingUploadHandler,
  addStreamingDownloadHandler,
} from 'defuss-rpc/server';
import { createVfs, type Vfs, type WriteCondition } from '../src/index.ts';

interface Failure {
  code: string;
  message: string;
  status: number;
}
interface RequestContext {
  vfs: Vfs;
  conditions?: WriteCondition;
  failure?: Failure;
  revision?: string;
}
// The RPC facade forwards variadic overloads; RpcAPI states each method's types.
type Method = (...args: unknown[]) => unknown;

// defuss-rpc keeps a process-wide registry. Resolve the mount and response metadata per request.
const requests = new AsyncLocalStorage<RequestContext>();
const context = () => requests.getStore() as RequestContext;
const statusFor: Record<string, number> = {
  PRECONDITION_FAILED: 412,
  ENOENT: 404,
  EEXIST: 409,
  EBUSY: 409,
  ENOTEMPTY: 409,
  EACCES: 403,
  EPERM: 403,
  ENOSPC: 507,
  EBADF: 400,
  EINVAL: 400,
  ERR_INVALID_ARG_TYPE: 400,
  ERR_INVALID_ARG_VALUE: 400,
  ERR_OUT_OF_RANGE: 400,
  EISDIR: 409,
  ENOTDIR: 409,
};
function capture(ctx: RequestContext, error: unknown): Failure {
  const e = error as { code?: string; message?: string };
  const code =
    e.code ??
    (error instanceof TypeError || error instanceof RangeError
      ? 'EINVAL'
      : 'EIO');
  ctx.failure = {
    code,
    message: e.message as string,
    status: statusFor[code] ?? 500,
  };
  return ctx.failure;
}
function uploadConditions(headers: Headers): WriteCondition {
  const match = headers.get('if-match'),
    absent = headers.get('if-none-match');
  if (match === null && absent === null) return {};
  if (match === null && absent === '*') return { ifAbsent: true };
  if (absent === null && match !== null && /^"[A-Za-z0-9-]+"$/.test(match))
    return { ifMatch: match.slice(1, -1) };
  throw new TypeError(
    'Supply one quoted VFS revision in If-Match or * in If-None-Match',
  );
}
function register(api: Vfs['rpc']) {
  const methods: Record<string, Method> = {};
  for (const [name, method] of Object.entries(api)) {
    const call = (...args: unknown[]) =>
      (context().vfs.rpc as unknown as Record<string, Method>)[name](...args);
    methods[name] =
      method.constructor.name === 'AsyncGeneratorFunction'
        ? async function* (...args: unknown[]) {
            yield* call(...args) as AsyncIterable<unknown>;
          }
        : async (...args: unknown[]) => {
            const ctx = context();
            try {
              return await call(...args);
            } catch (error) {
              capture(ctx, error);
              throw error;
            }
          };
  }
  createRpcServer({ Vfs: methods });
  addStreamingUploadHandler('vfs', async (stream, meta) => {
    const ctx = context();
    try {
      const result = await ctx.vfs.objects.putStream(
        meta.originalFilename as string,
        stream,
        ctx.conditions,
      );
      ctx.revision = result.revision;
      return result;
    } catch (error) {
      // Let the transfer layer dispose of its spool. The HTTP adapter publishes the error status.
      const failure = capture(ctx, error);
      if (ctx.conditions?.ifAbsent && failure.code === 'EEXIST')
        failure.status = 412;
      return { error: failure };
    }
  });
  addStreamingDownloadHandler('vfs', async ({ downloadId }) => {
    const ctx = context();
    try {
      const { metadata, stream } = await ctx.vfs.objects.getStream(downloadId);
      ctx.revision = metadata.revision;
      return {
        stream,
        fileMeta: {
          size: metadata.size,
          filename: downloadId.split('/').at(-1),
          contentType: 'application/octet-stream',
          lastModified: metadata.mtimeMs,
        },
      };
    } catch (error) {
      capture(ctx, error);
      throw error;
    }
  });
}
const log = (level: string, message: string, fields = '') =>
  console[level === 'ERROR' ? 'error' : 'log'](
    `${new Date().toISOString()} ${level} ${message}${fields && ' ' + fields}`,
  );

/** Starts a loopback-only binary RPC service on Node or Bun. */
export async function serve({ root = './vfs-data', port = 63921 } = {}) {
  const vfs = await createVfs({ root });
  register(vfs.rpc);
  const address = () => '127.0.0.1:' + (server.address() as AddressInfo).port;
  const server = createServer(async (req, res) => {
    try {
      const host = address();
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)
      ) {
        res.writeHead(403).end();
        return;
      }
      const method = req.method as string;
      const input = new Request('http://' + host + req.url, {
        method,
        headers: req.headers as IncomingHttpHeaders & HeadersInit,
        ...(!['GET', 'HEAD'].includes(method) && {
          body: Readable.toWeb(req) as ReadableStream,
          duplex: 'half',
        }),
      } as RequestInit);
      const ctx: RequestContext = { vfs };
      if (method === 'POST' && new URL(input.url).pathname === '/rpc/upload') {
        try {
          ctx.conditions = uploadConditions(input.headers);
        } catch (error) {
          capture(ctx, error);
          res
            .writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify(ctx.failure));
          return;
        }
      }
      const response = await requests.run(ctx, () =>
        rpcRoute({ request: input }),
      );
      if (ctx.failure) {
        await response.body?.cancel();
        res
          .writeHead(ctx.failure.status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(ctx.failure));
        return;
      }
      const headers = Object.fromEntries(response.headers);
      if (ctx.revision) headers.etag = '"' + ctx.revision + '"';
      res.writeHead(response.status, headers);
      if (response.body) {
        const body = Readable.fromWeb(
          response.body as unknown as WebReadableStream,
        );
        res.once('close', () => body.destroy());
        body.on('error', () => res.destroy());
        body.pipe(res);
      } else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (e) {
    await vfs.close();
    throw e;
  }
  return {
    url: 'http://' + address(),
    async close() {
      const pending = new Promise((r) => server.close(r));
      server.closeAllConnections();
      await pending;
      await vfs.close();
    },
  };
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const service = await serve({
    root: process.argv[2],
    port: Number(process.argv[3] ?? 63921),
  });
  log('INFO', 'listening', 'url=' + service.url);
  for (const sig of ['SIGINT', 'SIGTERM'])
    process.once(sig, () =>
      service.close().then(
        () => log('INFO', 'stopped', 'signal=' + sig),
        (e: unknown) => {
          log('ERROR', 'close failed', 'error=' + JSON.stringify(String(e)));
          process.exitCode = 1;
        },
      ),
    );
}
