const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

/** Parses a boolean env value (true/1/yes/on, false/0/no/off); null when empty or unrecognized. */
export function parseBooleanValue(raw: string | undefined): boolean | null {
  const value = raw?.trim().toLowerCase() ?? '';
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;
  return null;
}

/**
 * A setting's value, or `fallback` when it's unset or blank. Use this for a string setting with a
 * default, not `process.env.X ?? 'default'`: docker-compose and the Unraid template pass an empty
 * string for a setting left empty, and `??` keeps it (#418).
 */
export function envString(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}
