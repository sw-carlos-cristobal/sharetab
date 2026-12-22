import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { appRouter } from '@/server/trpc/router';
import { createTRPCContext } from '@/server/trpc/init';
import { auth } from '@/server/auth';
import { db } from '@/server/db';
import { isAdmin } from '@/server/lib/admin-email';
import { bodyTooLarge, readBodyUpTo } from '@/server/lib/request-body';
import { MAX_BATCH_SIZE } from '@/lib/trpc-batch';

// Far above any call a page makes but one (receipt images go to /api/upload)
const MAX_BODY_BYTES = 1024 * 1024;
// The admin's AI provider test sends its image in the call: up to 5 MB, a third more in base64
const IMAGE_CALL = 'admin.testAIProvider';
const MAX_IMAGE_CALL_BYTES = 8 * 1024 * 1024;

/** The larger limit is only for the admin, so it's checked before the body is read. */
async function maxBodyBytes(req: Request): Promise<number> {
  const calls = new URL(req.url).pathname.replace(/^.*\/api\/trpc\//, '').split(',');
  if (!calls.includes(IMAGE_CALL)) return MAX_BODY_BYTES;
  const user = (await auth())?.user;
  return user?.id && (await isAdmin(db, { id: user.id, email: user.email })) ? MAX_IMAGE_CALL_BYTES : MAX_BODY_BYTES;
}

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
  const body = await readBodyUpTo(req, await maxBodyBytes(req));
  if (!body) return bodyTooLarge();
  return handle(new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal }));
}
