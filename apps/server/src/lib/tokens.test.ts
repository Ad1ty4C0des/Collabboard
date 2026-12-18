import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { env } from '../env';
import { AppError } from './errors';
import { newOpaqueToken, sha256, signAccessToken, verifyAccessToken } from './tokens';

describe('tokens', () => {
  it('signs and verifies an access token', () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const { token, jti } = signAccessToken(userId);
    const claims = verifyAccessToken(token);

    expect(claims.userId).toBe(userId);
    expect(claims.jti).toBe(jti);
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it('throws UNAUTHENTICATED for invalid or tampered tokens', () => {
    expect(() => verifyAccessToken('not-a-jwt')).toThrowError(AppError);
    try {
      verifyAccessToken('not-a-jwt');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(401);
      expect((err as AppError).code).toBe('UNAUTHENTICATED');
    }

    const wrongSecretToken = jwt.sign({ jti: 'j1' }, 'wrong-secret-wrong-secret-wrong-secret', {
      subject: 'user-1',
      expiresIn: 60,
      algorithm: 'HS256',
    });
    expect(() => verifyAccessToken(wrongSecretToken)).toThrowError(AppError);
  });

  it('throws TOKEN_EXPIRED for an expired access token', () => {
    const expired = jwt.sign({ jti: 'j1' }, env.JWT_SECRET, {
      subject: 'user-1',
      expiresIn: -1,
      algorithm: 'HS256',
    });

    try {
      verifyAccessToken(expired);
      throw new Error('Expected verifyAccessToken to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(401);
      expect((err as AppError).code).toBe('TOKEN_EXPIRED');
    }
  });

  it('hashes deterministically with sha256 and generates unique opaque tokens', () => {
    expect(sha256('abc')).toBe(sha256('abc'));
    expect(sha256('abc')).not.toBe(sha256('abcd'));
    expect(sha256('abc')).toHaveLength(64);

    const a = newOpaqueToken();
    const b = newOpaqueToken();
    expect(a).toHaveLength(43);
    expect(a).not.toBe(b);
  });
});
