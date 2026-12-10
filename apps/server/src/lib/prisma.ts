import { PrismaClient, type Prisma } from '@prisma/client';
import { env } from '../env';

const log: Prisma.LogLevel[] =
  env.LOG_LEVEL === 'debug' || env.LOG_LEVEL === 'trace'
    ? ['query', 'warn', 'error']
    : ['warn', 'error'];

export const prisma = new PrismaClient({ log });
