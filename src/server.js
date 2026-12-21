import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { closeDb } from './config/db.js';
import { closeRedis } from './config/redis.js';
import { runMigrations } from './db/migrate.js';

async function start() {
  await runMigrations();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Tomato backend listening');
  });

  async function shutdown(signal) {
    logger.info({ signal }, 'Shutting down Tomato backend');
    server.close(async () => {
      await closeRedis();
      await closeDb();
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
