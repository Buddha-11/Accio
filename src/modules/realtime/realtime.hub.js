import { redisSub, REDIS_KEYS } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

const channelListeners = new Map();
let initialized = false;

function ensureInitialized() {
  if (initialized) return;
  initialized = true;

  redisSub.on('message', (channel, message) => {
    const listeners = channelListeners.get(channel);
    if (!listeners || listeners.size === 0) return;

    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }

    for (const listener of listeners) {
      try {
        listener(parsed);
      } catch (err) {
        logger.warn({ err, channel }, 'SSE listener error');
      }
    }
  });
}

/**
 * Subscribes a listener to `order:track:<orderId>` using ref-counted Redis Pub/Sub.
 * Returns an unsubscribe function to be called when the SSE client disconnects.
 */
export async function subscribeOrderTrack(orderId, listener) {
  ensureInitialized();
  const channel = REDIS_KEYS.orderTrackChannel(orderId);

  let listeners = channelListeners.get(channel);
  const isFirst = !listeners;
  if (!listeners) {
    listeners = new Set();
    channelListeners.set(channel, listeners);
  }
  listeners.add(listener);

  if (isFirst) {
    await redisSub.subscribe(channel);
  }

  return async () => {
    const set = channelListeners.get(channel);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      channelListeners.delete(channel);
      try {
        await redisSub.unsubscribe(channel);
      } catch (err) {
        logger.warn({ err, channel }, 'Failed to unsubscribe Redis channel');
      }
    }
  };
}
