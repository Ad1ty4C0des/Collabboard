import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { env } from '../env';

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
  ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
});

export const httpLogger = pinoHttp({
  logger,
  genReqId(req) {
    const header = req.headers['x-request-id'];
    return typeof header === 'string' && header.length > 0 ? header : randomUUID();
  },
  autoLogging: {
    ignore: (req) => (req.url ?? '').split('?')[0] === '/api/health',
  },
});
