import { redisPub, REDIS_KEYS } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

/**
 * Publishes a tracking update to Redis Pub/Sub for SSE subscribers.
 * Non-fatal on publish error so HTTP requests never fail due to pubsub hiccups.
 */
export async function publishOrderEvent(orderId, event) {
  const payload = JSON.stringify({
    order_id: orderId,
    timestamp: new Date().toISOString(),
    ...event,
  });
  try {
    await redisPub.publish(REDIS_KEYS.orderTrackChannel(orderId), payload);
  } catch (err) {
    logger.warn({ err, orderId }, 'Failed to publish order tracking event');
  }
}
