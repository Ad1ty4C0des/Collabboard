import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

/** Values from .env.test; real environment variables (CI) override them. */
export function loadTestEnv(): Record<string, string> {
  const file = parseEnv(readFileSync(path.resolve(process.cwd(), '.env.test'), 'utf8')) as Record<
    string,
    string
  >;
  const merged: Record<string, string> = { ...file };
  for (const key of Object.keys(file)) {
    const fromProcess = process.env[key];
    if (fromProcess !== undefined) merged[key] = fromProcess;
  }
  return merged;
}
