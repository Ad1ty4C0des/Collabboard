import { Router } from 'express';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { redis } from '../../lib/redis';

export const healthRouter = Router();

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Readiness check timed out')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

healthRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

healthRouter.get('/ready', async (req, res) => {
  try {
    await Promise.all([
      withTimeout(prisma.$queryRaw`SELECT 1`, 1500),
      withTimeout(redis.ping(), 1500),
    ]);
    res.status(200).json({ status: 'ok' });
  } catch (err) {
    (req.log ?? logger).warn({ err }, 'readiness check failed');
    res.status(503).json({ status: 'not_ready' });
  }
});
