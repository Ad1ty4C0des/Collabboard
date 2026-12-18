import { randomUUID } from 'node:crypto';
import type { LoginInput, RegisterInput, UserDTO } from '@collabboard/shared';
import { Prisma, type User } from '@prisma/client';
import { env } from '../../env';
import { AppError, Errors } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../../lib/password';
import { prisma } from '../../lib/prisma';
import { redis } from '../../lib/redis';
import { newOpaqueToken, sha256, signAccessToken, verifyAccessToken } from '../../lib/tokens';

const REFRESH_RACE_GRACE_MS = 10_000;
const AVATAR_COLORS = [
  '#6366f1',
  '#0ea5e9',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#a855f7',
  '#ec4899',
  '#14b8a6',
] as const;

export async function refreshSession(rawToken: string | undefined, userAgent: string | undefined) {
  if (!rawToken) throw Errors.unauthenticated();
  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(rawToken) } });
  if (!existing) throw Errors.unauthenticated();

  if (existing.revokedAt) {
    const age = Date.now() - existing.revokedAt.getTime();
    // Two tabs refreshed at once: the other tab already rotated this token and the browser
    // already holds the new cookie. Tell the client to retry instead of killing the session.
    if (existing.replacedById && age < REFRESH_RACE_GRACE_MS) {
      throw new AppError(409, 'REFRESH_RACE', 'Session was just refreshed; retry the request');
    }
    // A revoked token was presented again: assume it was stolen. Revoke the whole family.
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    logger.warn(
      { userId: existing.userId, familyId: existing.familyId },
      'refresh token reuse; family revoked',
    );
    throw Errors.unauthenticated('Session revoked');
  }
  if (existing.expiresAt.getTime() <= Date.now()) throw Errors.unauthenticated('Session expired');

  const raw = newOpaqueToken();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  await prisma.$transaction(async (tx) => {
    const created = await tx.refreshToken.create({
      data: {
        userId: existing.userId,
        familyId: existing.familyId,
        tokenHash: sha256(raw),
        expiresAt,
        userAgent,
      },
    });
    const revoked = await tx.refreshToken.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: new Date(), replacedById: created.id },
    });
    // Another request rotated the same token between our read and this write.
    if (revoked.count === 0)
      throw new AppError(409, 'REFRESH_RACE', 'Session was just refreshed; retry the request');
  });

  const user = await prisma.user.findUniqueOrThrow({ where: { id: existing.userId } });
  return {
    user: toUserDTO(user),
    tokens: {
      accessToken: signAccessToken(user.id).token,
      refreshToken: raw,
      refreshExpiresAt: expiresAt,
    },
  };
}

function pickAvatarColor(email: string): string {
  let sum = 0;
  for (let i = 0; i < email.length; i++) {
    sum = (sum + email.charCodeAt(i)) % AVATAR_COLORS.length;
  }
  return AVATAR_COLORS[sum] ?? '#6366f1';
}

export function toUserDTO(user: Pick<User, 'id' | 'email' | 'name' | 'avatarColor'>): UserDTO {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarColor: user.avatarColor,
  };
}

async function startSession(user: User, userAgent: string | undefined) {
  const rawRefresh = newOpaqueToken();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);

  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      familyId: randomUUID(),
      tokenHash: sha256(rawRefresh),
      expiresAt,
      userAgent,
    },
  });

  return {
    user: toUserDTO(user),
    tokens: {
      accessToken: signAccessToken(user.id).token,
      refreshToken: rawRefresh,
      refreshExpiresAt: expiresAt,
    },
  };
}

export async function register(input: RegisterInput, userAgent: string | undefined) {
  const passwordHash = await hashPassword(input.password);
  try {
    const user = await prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
        avatarColor: pickAvatarColor(input.email),
      },
    });
    return startSession(user, userAgent);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw Errors.conflict('Email is already registered');
    }
    throw err;
  }
}

export async function login(input: LoginInput, userAgent: string | undefined) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const valid = await verifyPassword(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !valid) {
    throw Errors.unauthenticated('Email or password is incorrect');
  }
  return startSession(user, userAgent);
}

export async function logout(
  rawRefreshToken: string | undefined,
  rawAccessToken: string | undefined,
): Promise<void> {
  if (rawRefreshToken) {
    const existing = await prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(rawRefreshToken) },
      select: { familyId: true },
    });
    if (existing) {
      await prisma.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
  }

  if (rawAccessToken) {
    try {
      const claims = verifyAccessToken(rawAccessToken);
      const ttl = claims.exp - Math.floor(Date.now() / 1000);
      if (ttl > 0) {
        await redis.set(`revoked:jti:${claims.jti}`, '1', 'EX', ttl);
      }
    } catch {
      // Expired or invalid access token should not prevent logout from succeeding.
    }
  }
}

export async function loginAsGuest(userAgent: string | undefined) {
  if (!env.DEMO_USER_EMAIL) {
    throw Errors.notFound('Demo user');
  }
  const user = await prisma.user.findUnique({
    where: { email: env.DEMO_USER_EMAIL.toLowerCase() },
  });
  if (!user) {
    throw Errors.notFound('Demo user');
  }
  return startSession(user, userAgent);
}
