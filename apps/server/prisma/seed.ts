import { logger } from '../src/lib/logger';
import { prisma } from '../src/lib/prisma';
import { seedDemo } from '../src/seed/demo';

async function main(): Promise<void> {
  const existingUsers = await prisma.user.count();
  if (existingUsers > 0) {
    logger.info({ existingUsers }, 'database already seeded, skipping');
    return;
  }
  await seedDemo(prisma);
  logger.info('demo seed complete');
}

main()
  .catch((err: unknown) => {
    logger.error({ err }, 'seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
