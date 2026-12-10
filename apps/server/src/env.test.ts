import { describe, expect, it } from 'vitest';
import { parseEnv } from './env';

const validBase = {
  DATABASE_URL: 'postgresql://collab:collab@localhost:5432/collabboard_test',
  DIRECT_URL: 'postgresql://collab:collab@localhost:5432/collabboard_test',
  REDIS_URL: 'redis://localhost:6379/1',
  JWT_SECRET: 'a-secret-key-that-is-at-least-32-chars',
};

describe('parseEnv', () => {
  it('applies defaults for valid minimal env', () => {
    const parsed = parseEnv(validBase);
    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(5000);
    expect(parsed.BCRYPT_COST).toBe(12);
    expect(parsed.COOKIE_SECURE).toBe(false);
  });

  it('rejects a missing DATABASE_URL', () => {
    const { DATABASE_URL: _removed, ...withoutDb } = validBase;
    expect(() => parseEnv(withoutDb)).toThrow(/DATABASE_URL/);
  });

  it('rejects a short JWT_SECRET', () => {
    expect(() => parseEnv({ ...validBase, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET/);
  });

  it('treats empty strings as unset', () => {
    const parsed = parseEnv({
      ...validBase,
      PORT: '',
      SERVE_STATIC_DIR: '',
      SENTRY_DSN: '',
    });
    expect(parsed.PORT).toBe(5000);
    expect(parsed.SERVE_STATIC_DIR).toBeUndefined();
    expect(parsed.SENTRY_DSN).toBeUndefined();
  });
});
