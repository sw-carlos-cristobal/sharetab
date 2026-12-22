import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { appRouter } from '@/server/trpc/router';
import { createTRPCContext } from '@/server/trpc/init';
import { bodyTooLarge, readBodyUpTo } from '@/server/lib/request-body';
import { MAX_BATCH_SIZE } from '@/lib/trpc-batch';

// Far above any call a page makes (receipt images go to /api/upload)
const MAX_BODY_BYTES = 1024 * 1024;

const handle = (req: Request) =>
  fetchRequestHandler({
    endpoint: '/api/trpc',
    req,
    router: appRouter,
    createContext: () => createTRPCContext({ req }),
    maxBatchSize: MAX_BATCH_SIZE,
  });

export { handle as GET };

export async function POST(req: Request) {
  // tRPC parses the whole body before a procedure's input checks or rate limits run
  const body = await readBodyUpTo(req, MAX_BODY_BYTES);
  if (!body) return bodyTooLarge();
  return handle(new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal }));
}
