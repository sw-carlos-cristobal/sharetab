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
const { auth, isAdmin } = vi.hoisted(() => ({ auth: vi.fn(), isAdmin: vi.fn() }));
vi.mock('@/server/auth', () => ({ auth }));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/lib/admin-email', () => ({ isAdmin }));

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

  describe("the admin's AI provider test, which sends its image in the call", () => {
    // The largest image the admin page and the procedure take, 5 MB, as base64 in JSON
    const image = JSON.stringify({ json: { imageBase64: 'A'.repeat(Math.ceil((5 * 1024 * 1024) / 3) * 4) } });
    const test5MB = (path: string) =>
      POST(new Request(`http://localhost/api/trpc/${path}`, { method: 'POST', body: image }));
    const ADMIN = { id: 'a1', email: 'admin@example.com' };

    test.each(['admin.testAIProvider', 'admin.testAIProvider?batch=1', 'admin.getStats,admin.testAIProvider?batch=1'])(
      'fits for the admin (%s)',
      async (path) => {
        auth.mockResolvedValue({ user: ADMIN });
        isAdmin.mockResolvedValue(true);
        expect((await test5MB(path)).status).toBe(200);
        expect(isAdmin).toHaveBeenCalledWith(expect.anything(), ADMIN);
      },
    );

    test('has the usual limit for anyone else', async () => {
      auth.mockResolvedValue(null);
      expect((await test5MB('admin.testAIProvider')).status).toBe(413);
      auth.mockResolvedValue({ user: { id: 'u1', email: 'bob@example.com' } });
      isAdmin.mockResolvedValue(false);
      expect((await test5MB('admin.testAIProvider')).status).toBe(413);
      expect(fetchRequestHandler).not.toHaveBeenCalled();
    });

    test("doesn't raise the limit of any other call, or look up who made it", async () => {
      auth.mockResolvedValue({ user: ADMIN });
      isAdmin.mockResolvedValue(true);
      expect((await test5MB('admin.testAIProviderX')).status).toBe(413);
      expect((await test5MB('guest.createSplit')).status).toBe(413);
      expect(auth).not.toHaveBeenCalled();
    });
  });
});
