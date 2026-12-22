import { beforeEach, describe, expect, test, vi } from 'vitest';
import { MAX_BATCH_SIZE } from '@/lib/trpc-batch';

const { fetchRequestHandler } = vi.hoisted(() => ({
  fetchRequestHandler: vi.fn(async ({ req }: { req: Request }) =>
    Response.json({ method: req.method, body: await req.text(), locale: req.headers.get('x-locale') }),
  ),
}));
vi.mock('@trpc/server/adapters/fetch', () => ({ fetchRequestHandler }));
vi.mock('@/server/trpc/router', () => ({ appRouter: {} }));
vi.mock('@/server/trpc/init', () => ({ createTRPCContext: vi.fn() }));

const { GET, POST } = await import('./route');
const url = 'http://localhost/api/trpc/guest.createSplit';

beforeEach(() => vi.clearAllMocks());

describe('/api/trpc', () => {
  test('passes a call on unchanged, with the batch limit the client keeps to', async () => {
    const res = await POST(new Request(url, { method: 'POST', body: '{"json":1}', headers: { 'x-locale': 'de' } }));
    expect(await res.json()).toEqual({ method: 'POST', body: '{"json":1}', locale: 'de' });
    expect(fetchRequestHandler).toHaveBeenCalledWith(expect.objectContaining({ maxBatchSize: MAX_BATCH_SIZE }));
  });

  test('passes a query on, which has no body', async () => {
    expect(await (await GET(new Request(url))).json()).toMatchObject({ method: 'GET', body: '' });
  });

  test('refuses a body over 1 MB before any procedure runs', async () => {
    const res = await POST(new Request(url, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }));
    expect(res.status).toBe(413);
    expect(fetchRequestHandler).not.toHaveBeenCalled();
  });
});
