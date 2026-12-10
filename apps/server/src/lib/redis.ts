import { Redis } from 'ioredis';
import { env } from '../env';
import { logger } from './logger';

export function createRedis(): Redis {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  // Without an error listener, Node crashes with an unhandled error if Redis stops
  client.on('error', (err) => {
    logger.error({ err }, 'redis error');
  });
  return client;
}

export const redis = createRedis();
