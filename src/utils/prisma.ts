import { PrismaClient } from '@prisma/client';
import config from '../config';

// Declare global type to handle hot reloading in development
declare global {
  var prismaGlobal: PrismaClient | undefined;
}

const prismaLogLevels: ('query' | 'info' | 'warn' | 'error')[] =
  process.env.PRISMA_LOG_QUERIES === 'true'
    ? ['query', 'error', 'warn']
    : ['error', 'warn'];

export const prisma =
  globalThis.prismaGlobal ??
  new PrismaClient({
    log: prismaLogLevels,
  });

if (config.NODE_ENV !== 'production') {
  globalThis.prismaGlobal = prisma;
}

export default prisma;
