import { afterEach, describe, expect, test, vi } from 'vitest';
import { envString } from './env';

afterEach(() => {
  vi.unstubAllEnvs();
});

// #418: docker-compose and the Unraid template pass an empty string for a setting left empty
describe('envString', () => {
  test.each([undefined, '', '   '])('falls back when the variable is %j', (value) => {
    vi.stubEnv('SOME_SETTING', value);
    expect(envString('SOME_SETTING', 'default')).toBe('default');
  });

  test('returns the value that is set, without spaces around it', () => {
    vi.stubEnv('SOME_SETTING', ' llava:13b ');
    expect(envString('SOME_SETTING', 'default')).toBe('llava:13b');
  });
});
