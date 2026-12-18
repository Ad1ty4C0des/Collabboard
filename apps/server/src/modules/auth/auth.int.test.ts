import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { env } from '../../env';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../../lib/cookies';
import { prisma } from '../../lib/prisma';
import { seedDemo } from '../../seed/demo';
import { agent, signUp } from '../../test/helpers';

function extractCookie(setCookieHeader: string[] | string | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = list.find((c) => c.startsWith(`${name}=`));
  if (!match) throw new Error(`Missing Set-Cookie header for ${name}`);
  return match.split(';')[0] ?? '';
}

describe('auth integration', () => {
  it('supports register -> me -> refresh -> me -> logout and rejects reused JWT', async () => {
    const app = createApp();
    const client = request.agent(app);

    const registerRes = await client.post('/api/auth/register').send({
      name: 'Alice Kumar',
      email: 'Alice@Demo.dev',
      password: 'password123',
    });
    expect(registerRes.status).toBe(201);
    const registered = (registerRes.body as { data: { user: { id: string; email: string } } }).data
      .user;
    expect(registered.email).toBe('alice@demo.dev');

    const initialAccessCookie = extractCookie(registerRes.headers['set-cookie'], ACCESS_COOKIE);

    const me1 = await client.get('/api/auth/me');
    expect(me1.status).toBe(200);
    expect(me1.body).toEqual({ data: { user: registered } });

    const refreshRes = await client.post('/api/auth/refresh').send({});
    expect(refreshRes.status).toBe(200);
    const refreshedAccessCookie = extractCookie(refreshRes.headers['set-cookie'], ACCESS_COOKIE);

    const me2 = await client.get('/api/auth/me');
    expect(me2.status).toBe(200);

    const logoutRes = await client.post('/api/auth/logout').send({});
    expect(logoutRes.status).toBe(204);

    // Agent cookie jar was cleared by logout.
    const meAfterLogout = await client.get('/api/auth/me');
    expect(meAfterLogout.status).toBe(401);

    // Presenting the pre-logout JWT directly is still rejected via Redis JTI blacklist.
    const reusedAccess = await request(app)
      .get('/api/auth/me')
      .set('Cookie', refreshedAccessCookie || initialAccessCookie);
    expect(reusedAccess.status).toBe(401);
    expect(reusedAccess.body).toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Session ended' },
    });
  });

  it('rejects duplicate email registration with 409 CONFLICT', async () => {
    const client1 = agent();
    await signUp(client1, { email: 'dup@test.dev' });

    const client2 = agent();
    const res = await client2.post('/api/auth/register').send({
      name: 'Other User',
      email: 'DUP@test.dev',
      password: 'password123',
    });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: { code: 'CONFLICT', message: 'Email is already registered' },
    });
  });

  it('returns identical 401 errors for wrong password and unknown email', async () => {
    const client = agent();
    await signUp(client, { email: 'real@test.dev', password: 'password123' });

    const app = createApp();
    const wrongPass = await request(app).post('/api/auth/login').send({
      email: 'real@test.dev',
      password: 'wrong-password',
    });
    const unknownEmail = await request(app).post('/api/auth/login').send({
      email: 'nobody@test.dev',
      password: 'wrong-password',
    });

    expect(wrongPass.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPass.body).toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Email or password is incorrect' },
    });
    expect(unknownEmail.body).toEqual(wrongPass.body);
  });

  it('returns TOKEN_EXPIRED for an expired access token', async () => {
    const client = agent();
    const user = await signUp(client);

    const expiredJwt = jwt.sign({ jti: 'expired-jti' }, env.JWT_SECRET, {
      subject: user.id,
      expiresIn: -1,
      algorithm: 'HS256',
    });

    const res = await request(createApp())
      .get('/api/auth/me')
      .set('Cookie', `${ACCESS_COOKIE}=${expiredJwt}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: { code: 'TOKEN_EXPIRED', message: 'Access token expired' },
    });
  });

  it('revokes the whole token family when a rotated refresh token is reused after 10s', async () => {
    const app = createApp();
    const client = request.agent(app);

    const regRes = await client.post('/api/auth/register').send({
      name: 'Bob',
      email: 'bob@test.dev',
      password: 'password123',
    });
    expect(regRes.status).toBe(201);
    const oldRefreshCookie = extractCookie(regRes.headers['set-cookie'], REFRESH_COOKIE);

    const refreshRes = await client.post('/api/auth/refresh').send({});
    expect(refreshRes.status).toBe(200);

    // Move the revoked token outside the 10-second REFRESH_RACE grace window.
    await prisma.refreshToken.updateMany({
      where: { revokedAt: { not: null } },
      data: { revokedAt: new Date(Date.now() - 20_000) },
    });

    const replayOld = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', oldRefreshCookie)
      .send({});
    expect(replayOld.status).toBe(401);
    expect(replayOld.body).toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Session revoked' },
    });

    // The legitimate newest token in the same family must now fail too.
    const useNewest = await client.post('/api/auth/refresh').send({});
    expect(useNewest.status).toBe(401);
  });

  it('returns 409 REFRESH_RACE within 10s without killing the token family', async () => {
    const app = createApp();
    const client = request.agent(app);

    const regRes = await client.post('/api/auth/register').send({
      name: 'Carol',
      email: 'carol@test.dev',
      password: 'password123',
    });
    expect(regRes.status).toBe(201);
    const oldRefreshCookie = extractCookie(regRes.headers['set-cookie'], REFRESH_COOKIE);

    const firstRefresh = await client.post('/api/auth/refresh').send({});
    expect(firstRefresh.status).toBe(200);

    const concurrentRefresh = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', oldRefreshCookie)
      .send({});
    expect(concurrentRefresh.status).toBe(409);
    expect(concurrentRefresh.body).toEqual({
      error: { code: 'REFRESH_RACE', message: 'Session was just refreshed; retry the request' },
    });
    expect(concurrentRefresh.headers['set-cookie']).toBeUndefined();

    // Legitimate newest token in the family still works.
    const nextRefresh = await client.post('/api/auth/refresh').send({});
    expect(nextRefresh.status).toBe(200);
  });

  it('rate-limits repeated login attempts with 429 RATE_LIMITED', async () => {
    const app = createApp();
    const client = request.agent(app);
    await signUp(client, { email: 'ratelimit@test.dev', password: 'password123' });

    for (let i = 0; i < env.AUTH_LOGIN_LIMIT_PER_MIN; i++) {
      const res = await request(app).post('/api/auth/login').send({
        email: 'ratelimit@test.dev',
        password: 'wrong-password',
      });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app).post('/api/auth/login').send({
      email: 'ratelimit@test.dev',
      password: 'wrong-password',
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body).toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again shortly.' },
    });
  });

  it('supports guest login only when DEMO_USER_EMAIL is configured', async () => {
    const app = createApp();
    const disabledRes = await request(app).post('/api/auth/guest').send({});
    expect(disabledRes.status).toBe(404);

    await seedDemo(prisma);
    const prevDemoEmail = env.DEMO_USER_EMAIL;
    env.DEMO_USER_EMAIL = 'guest@collabboard.dev';
    try {
      const guestClient = request.agent(app);
      const guestRes = await guestClient.post('/api/auth/guest').send({});
      expect(guestRes.status).toBe(200);
      expect(
        (guestRes.body as { data: { user: { email: string } } }).data.user.email,
      ).toBe('guest@collabboard.dev');

      const meRes = await guestClient.get('/api/auth/me');
      expect(meRes.status).toBe(200);
    } finally {
      env.DEMO_USER_EMAIL = prevDemoEmail;
    }
  });
});
