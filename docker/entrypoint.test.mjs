import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

// Only the entrypoint's secret checks run here, up to the next section: the rest starts a database.
// scripts/docker-smoke.sh runs the whole script in the image.
const entrypoint = readFileSync(new URL('./entrypoint.sh', import.meta.url), 'utf8');
const secretChecks = entrypoint.slice(0, entrypoint.indexOf('# ── Machine ID'));

const GOOD = 'Zk3v0m1Q9s7H2xJ4c6B8n5L1p0R3t7Y9w2E4u6I8o1A=';

function start(env) {
  const { status, stdout, stderr } = spawnSync('sh', ['-c', `${secretChecks}\necho started`], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr };
}

/** The value .env.example ships for a variable, as Compose reads it. */
function exampleValue(name) {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  return new RegExp(`^${name}="(.*)"$`, 'm').exec(example)?.[1];
}

describe('entrypoint secret checks', () => {
  test('the slice under test is a whole script', () => {
    expect(secretChecks).toContain('AUTH_SECRET');
    expect(() => execFileSync('sh', ['-n', '-c', secretChecks])).not.toThrow();
  });

  test('starts with generated secrets', () => {
    const { status, output } = start({ AUTH_SECRET: GOOD, NEXTAUTH_SECRET: GOOD });
    expect(output).toBe('started\n');
    expect(status).toBe(0);
  });

  describe.each(['AUTH_SECRET', 'NEXTAUTH_SECRET'])('%s', (name) => {
    test.each([
      ['unset', undefined],
      ['empty', ''],
      ['the old placeholder', 'change-me-in-production'],
      ['the text .env.example ships', exampleValue(name)],
      ['a variant of that text', 'generate-with: openssl rand -hex 32'],
    ])('refuses to start when it is %s', (_label, value) => {
      const env = { AUTH_SECRET: GOOD, NEXTAUTH_SECRET: GOOD };
      if (value === undefined) delete env[name];
      else env[name] = value;
      const { status, output } = start(env);
      expect(status).toBe(1);
      expect(output).toContain(`ERROR: ${name} must be set to a generated secret`);
      expect(output).not.toContain('started');
    });

    test('warns about a short one, but starts', () => {
      const { status, output } = start({ AUTH_SECRET: GOOD, NEXTAUTH_SECRET: GOOD, [name]: 'hunter2' });
      expect(status).toBe(0);
      expect(output).toContain(`WARNING: ${name} is shorter than 32 characters`);
      expect(output).not.toContain('hunter2');
    });
  });

  test('.env.example still ships the text this checks', () => {
    expect(exampleValue('AUTH_SECRET')).toMatch(/^generate-with/);
    expect(exampleValue('NEXTAUTH_SECRET')).toMatch(/^generate-with/);
  });
});
