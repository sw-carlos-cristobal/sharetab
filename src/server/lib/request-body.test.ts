import { describe, expect, test, vi } from 'vitest';
import { readBodyUpTo } from './request-body';

const LIMIT = 10;

function post(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api', {
    method: 'POST',
    body,
    headers,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

/** A body sent in chunks with no length, which counts the chunks taken from it. */
function chunked(sizes: number[]) {
  const cancel = vi.fn();
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = sizes[pulled];
        if (size === undefined) return controller.close();
        pulled += 1;
        controller.enqueue(new Uint8Array(size).fill(pulled));
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return { stream, cancel, pulled: () => pulled };
}

describe('readBodyUpTo', () => {
  test('returns the whole body up to the limit', async () => {
    expect(await readBodyUpTo(post('0123456789'), LIMIT)).toEqual(new TextEncoder().encode('0123456789'));
    expect(await readBodyUpTo(post(chunked([4, 6]).stream), LIMIT)).toEqual(
      new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 2, 2]),
    );
  });

  test('a request without a body reads as empty', async () => {
    expect(await readBodyUpTo(post(null), LIMIT)).toEqual(new Uint8Array());
  });

  test('refuses a declared length over the limit without reading', async () => {
    const { stream, pulled } = chunked([1]);
    expect(await readBodyUpTo(post(stream, { 'content-length': '11' }), LIMIT)).toBeNull();
    expect(pulled()).toBe(0);
  });

  test.each([{}, { 'content-length': '3' }, { 'content-length': 'nonsense' }])(
    'stops reading once a body passes the limit, whatever length it declares (%j)',
    async (headers) => {
      const { stream, cancel, pulled } = chunked([6, 6, 6, 6, 6]);
      expect(await readBodyUpTo(post(stream, headers), LIMIT)).toBeNull();
      expect(pulled()).toBe(2);
      expect(cancel).toHaveBeenCalled();
    },
  );
});
