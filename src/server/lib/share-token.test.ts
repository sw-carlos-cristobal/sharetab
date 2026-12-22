import { describe, expect, test } from 'vitest';
import { newShareToken } from './share-token';

describe('newShareToken', () => {
  test('is 256 random bits, safe in a URL and within the 64 characters the routers accept', () => {
    const tokens = Array.from({ length: 200 }, newShareToken);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(tokens).size).toBe(200);
  });
});
