import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { closeDb } from './config/db.js';
import { closeRedis } from './config/redis.js';
import { runMigrations } from './db/migrate.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { startOfflineRiderPruner } from './modules/locations/locations.service.js';

async function start() {
  await runMigrations();

  const dispatchWorker = startDispatchWorker();
  const prunerTimer = startOfflineRiderPruner(10_000);

  const app = createApp();
  const server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info({ host: '0.0.0.0', port: env.PORT, env: env.NODE_ENV }, 'Tomato backend listening');
  });

  async function shutdown(signal) {
    logger.info({ signal }, 'Shutting down Tomato backend');
    clearInterval(prunerTimer);
    server.close(async () => {
      await Promise.allSettled([
        dispatchWorker.close(),
        closeDispatchQueue(),
        closeRedis(),
        closeDb(),
      ]);
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  logger.error({ err }, 'Failed to start Tomato backend');
  process.exit(1);
});
