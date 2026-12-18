import type { RequestHandler } from 'express';
import { ACCESS_COOKIE } from '../lib/cookies';
import { Errors } from '../lib/errors';
import { verifyAccessToken } from '../lib/tokens';
import { redis } from '../lib/redis';
import { prisma } from '../lib/prisma';

export const requireAuth: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[ACCESS_COOKIE];
  if (typeof token !== 'string' || token.length === 0) throw Errors.unauthenticated();
  const claims = verifyAccessToken(token); // throws TOKEN_EXPIRED or UNAUTHENTICATED
  if (await redis.exists(`revoked:jti:${claims.jti}`))
    throw Errors.unauthenticated('Session ended');
  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, email: true, name: true, avatarColor: true },
  });
  if (!user) throw Errors.unauthenticated();
  req.user = { ...user, jti: claims.jti, tokenExp: claims.exp };
  next();
};
