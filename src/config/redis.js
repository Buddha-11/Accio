import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

function createRedisClient(name, extraOptions = {}) {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...extraOptions,
  });
  client.on('error', (err) => {
    logger.error({ err, redisClient: name }, 'Redis client error');
  });
  return client;
}

export const redis = createRedisClient('main');
export const redisPub = createRedisClient('pub');
export const redisSub = createRedisClient('sub');

export function getBullConnection() {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}

export const REDIS_KEYS = {
  RIDERS_GEO: 'riders:geo',
  RIDERS_LAST_SEEN: 'riders:last_seen',
  riderOnline: (riderId) => `rider:online:${riderId}`,
  riderActiveOrders: (riderId) => `rider:active_orders:${riderId}`,
  orderTrackChannel: (orderId) => `order:track:${orderId}`,
};

export async function closeRedis() {
  await Promise.allSettled([redis.quit(), redisPub.quit(), redisSub.quit()]);
}
