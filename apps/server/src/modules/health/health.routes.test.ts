import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { prisma } from '../../lib/prisma';
import { redis } from '../../lib/redis';

describe('health routes', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('GET /api/ready returns 200 when Postgres and Redis succeed', async () => {
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ '?column?': 1 }]);
    vi.spyOn(redis, 'ping').mockResolvedValue('PONG');

    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /api/ready returns 503 when Redis fails', async () => {
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ '?column?': 1 }]);
    vi.spyOn(redis, 'ping').mockRejectedValue(new Error('redis down'));

    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready' });
  });

  it('GET /api/ready returns 503 when Postgres fails', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('postgres down'));
    vi.spyOn(redis, 'ping').mockResolvedValue('PONG');

    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready' });
  });
});
