import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import { logger } from './config/logger.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { evalRoutes } from './modules/eval/eval.routes.js';
import { paymentRoutes } from './modules/payments/payments.routes.js';
import { orderRoutes } from './modules/orders/orders.routes.js';
import { riderRoutes } from './modules/dispatch/riders.routes.js';
import { dispatchRoutes } from './modules/dispatch/dispatch.routes.js';
import { realtimeRoutes } from './modules/realtime/realtime.routes.js';
import { supportRoutes } from './modules/support/support.routes.js';
import { registerDispatchOrderHook } from './modules/orders/orders.service.js';
import { enqueueOrderDispatch } from './modules/dispatch/dispatch.queue.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const openApiSpec = YAML.load(path.join(__dirname, 'docs', 'openapi.yaml'));

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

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

  // Root landing route (exempt from auth and rate limiting)
  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'Tomato Backend API',
      status: 'ok',
      docs: '/docs',
      openapi: '/docs/openapi.json',
      health: '/health',
      surge: '/api/dispatch/surge',
    });
  });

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

  // OpenAPI docs
  app.get('/docs/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Mount payment webhook before express.json() to preserve exact raw request bytes for HMAC verification
  app.use('/api/payments', paymentRoutes);

  // JSON parser for standard routes
  app.use(express.json({ limit: '1mb' }));

  registerDispatchOrderHook(enqueueOrderDispatch);

  app.use('/api/auth', authRoutes);
  app.use('/api/orders', realtimeRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/dispatch', dispatchRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
