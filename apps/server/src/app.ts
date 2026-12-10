import path from 'node:path';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { env } from './env';
import { httpLogger } from './lib/logger';
import { requireJson } from './middleware/requireJson';
import { apiNotFound } from './middleware/notFound';
import { errorHandler } from './middleware/errorHandler';
import { apiRouter } from './routes';

export function createApp(): Express {
  const app = express();
  app.set('trust proxy', 1); // behind Nginx / Render: req.ip is the client IP
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(httpLogger);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use('/api', requireJson, apiRouter, apiNotFound);

  if (env.SERVE_STATIC_DIR) {
    const dir = path.resolve(env.SERVE_STATIC_DIR);
    app.use(
      express.static(dir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    // SPA fallback for every non-API path (Express 5 accepts a RegExp path).
    app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) =>
      res.sendFile(path.join(dir, 'index.html')),
    );
  }

  app.use(errorHandler);
  return app;
}
