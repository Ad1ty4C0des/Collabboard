import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../env';
import { AppError } from './errors';

export function signAccessToken(userId: string): { token: string; jti: string } {
  const jti = randomUUID();
  const token = jwt.sign({ jti }, env.JWT_SECRET, {
    subject: userId,
    expiresIn: env.ACCESS_TOKEN_TTL_SEC,
    algorithm: 'HS256',
  });
  return { token, jti };
}

export function verifyAccessToken(token: string): { userId: string; jti: string; exp: number } {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (
      typeof payload === 'string' ||
      !payload.sub ||
      typeof payload.jti !== 'string' ||
      !payload.exp
    ) {
      throw new Error('bad claims');
    }
    return { userId: payload.sub, jti: payload.jti, exp: payload.exp };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError)
      throw new AppError(401, 'TOKEN_EXPIRED', 'Access token expired');
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid access token');
  }
}

export const newOpaqueToken = (): string => randomBytes(32).toString('base64url');
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
