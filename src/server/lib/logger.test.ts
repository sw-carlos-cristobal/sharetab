import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function loggerWith(level: string | undefined, nodeEnv = 'production') {
  vi.stubEnv('LOG_LEVEL', level);
  vi.stubEnv('NODE_ENV', nodeEnv as 'production');
  return import('./logger');
}

/** The levels that reach the log, in order */
async function loggedLevels(level: string | undefined, nodeEnv?: string) {
  const { logger, getRecentLogs } = await loggerWith(level, nodeEnv);
  for (const method of ['debug', 'info', 'warn', 'error'] as const) logger[method]('test');
  return getRecentLogs().entries.map((entry) => entry.level);
}

// #418: a blank or unknown LOG_LEVEL turned off every log line, errors included
describe('LOG_LEVEL', () => {
  test.each([undefined, '', '  ', 'warning', 'verbose', 'constructor'])(
    '%j logs at the default level',
    async (level) => {
      expect(await loggedLevels(level)).toEqual(['info', 'warn', 'error']);
      expect(console.error).toHaveBeenCalledOnce();
    },
  );

  test('the default outside production includes debug', async () => {
    expect(await loggedLevels('', 'development')).toEqual(['debug', 'info', 'warn', 'error']);
  });

  test.each([
    ['debug', ['debug', 'info', 'warn', 'error']],
    ['INFO', ['info', 'warn', 'error']],
    [' Warn ', ['warn', 'error']],
    ['error', ['error']],
  ])('%j is honored, whatever its case', async (level, expected) => {
    expect(await loggedLevels(level)).toEqual(expected);
  });

  test('warns about a value it does not know, and only then', async () => {
    for (const level of [undefined, '', 'INFO', 'debug']) {
      vi.resetModules();
      const { warnAboutUnknownLogLevel } = await loggerWith(level);
      warnAboutUnknownLogLevel();
    }
    expect(console.warn).not.toHaveBeenCalled();

    vi.resetModules();
    const { warnAboutUnknownLogLevel } = await loggerWith('warning');
    warnAboutUnknownLogLevel();
    expect(console.warn).toHaveBeenCalledOnce();
    expect(vi.mocked(console.warn).mock.calls[0]![0]).toContain('"value":"warning","using":"info"');
  });
});
