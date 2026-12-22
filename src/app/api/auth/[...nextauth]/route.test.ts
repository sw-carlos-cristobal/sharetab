import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { handlers } = vi.hoisted(() => ({
  handlers: {
    GET: vi.fn(async () => Response.json({})),
    POST: vi.fn(async (req: Request) => Response.json({ url: req.url, form: await req.text() })),
  },
}));
vi.mock('@/server/auth', () => ({ handlers }));
vi.mock('@/server/lib/auth-url-check', () => ({ warnOnAuthUrlSchemeMismatch: vi.fn() }));

const { POST } = await import('./route');
const url = 'http://localhost/api/auth/callback/credentials?x=1';
const post = (body: string) =>
  POST(
    new NextRequest(url, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'a=b' },
    }),
  );

beforeEach(() => vi.clearAllMocks());

describe('POST /api/auth', () => {
  test('hands Auth.js the same request', async () => {
    expect(await (await post('email=a%40b.c')).json()).toEqual({ url, form: 'email=a%40b.c' });
    const passed = handlers.POST.mock.calls[0]![0] as NextRequest;
    expect(passed.nextUrl.pathname).toBe('/api/auth/callback/credentials');
    expect(passed.cookies.get('a')?.value).toBe('b');
    expect(passed.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  });

  test('refuses a body no sign-in form sends before Auth.js reads it', async () => {
    const res = await post(`email=${'a'.repeat(64 * 1024)}`);
    expect(res.status).toBe(413);
    expect(handlers.POST).not.toHaveBeenCalled();
  });
});
