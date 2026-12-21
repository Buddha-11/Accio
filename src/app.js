import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { logger } from './config/logger.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { evalRoutes } from './modules/eval/eval.routes.js';

export function createApp() {
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url === '/health',
      },
    })
  );

  // Healthcheck
  app.get('/health', async (_req, res) => {
    try {
      await Promise.all([pool.query('SELECT 1'), redis.ping()]);
      res.status(200).json({ status: 'ok', postgres: 'up', redis: 'up' });
    } catch (err) {
      res.status(503).json({
        status: 'degraded',
        error: err.message,
      });
    }
  });

  // JSON parser for standard routes (payment webhook will mount express.raw before this in Phase 2)
  app.use(express.json({ limit: '1mb' }));

  app.use('/api/auth', authRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
