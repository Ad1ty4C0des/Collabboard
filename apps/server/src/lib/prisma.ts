import { PrismaClient, type Prisma } from '@prisma/client';
import { env } from '../env';
import { logger } from './logger';

const logQueries = env.LOG_LEVEL === 'debug' || env.LOG_LEVEL === 'trace';

const log: Prisma.LogDefinition[] = [
  { emit: 'event', level: 'warn' },
  { emit: 'event', level: 'error' },
];
if (logQueries) {
  log.push({ emit: 'event', level: 'query' });
}

export const prisma = new PrismaClient({ log });

if (logQueries) {
  prisma.$on('query', (event) => {
    logger.debug(
      { query: event.query, params: event.params, durationMs: event.duration },
      'prisma query',
    );
  });
}

prisma.$on('warn', (event) => {
  logger.warn({ target: event.target }, event.message);
});

prisma.$on('error', (event) => {
  logger.error({ target: event.target }, event.message);
});
