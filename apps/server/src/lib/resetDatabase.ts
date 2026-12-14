import { env } from '../env';
import { prisma } from './prisma';
import { redis } from './redis';

export async function resetDatabase(): Promise<void> {
  if (env.NODE_ENV !== 'test') {
    throw new Error('resetDatabase can only run when NODE_ENV=test');
  }

  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  `;

  if (tables.length > 0) {
    const names = tables.map(({ tablename }) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tablename)) {
        throw new Error(`Unexpected table name: ${tablename}`);
      }
      return `"public"."${tablename}"`;
    });
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${names.join(', ')} RESTART IDENTITY CASCADE`);
  }

  await redis.flushdb();
}
