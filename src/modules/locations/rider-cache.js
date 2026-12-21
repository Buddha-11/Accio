import { redis, REDIS_KEYS } from '../../config/redis.js';

/**
 * Caches active order metadata for a rider in Redis Hash `rider:active_orders:<riderId>`
 * so POST /api/riders/:id/location stays 100% Redis-only with zero PostgreSQL reads/writes.
 */
export async function setRiderActiveOrder(riderId, orderData) {
  if (!riderId || !orderData?.order_id) return;
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  await redis.hset(key, orderData.order_id, JSON.stringify(orderData));
}

export async function updateRiderActiveOrderStatus(riderId, orderId, status) {
  if (!riderId || !orderId) return;
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  const raw = await redis.hget(key, orderId);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    parsed.status = status;
    await redis.hset(key, orderId, JSON.stringify(parsed));
  } catch {
    // ignore malformed cache entry
  }
}

export async function removeRiderActiveOrder(riderId, orderId) {
  if (!riderId || !orderId) return;
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  await redis.hdel(key, orderId);
}

export async function getRiderActiveOrders(riderId) {
  const key = REDIS_KEYS.riderActiveOrders(riderId);
  const entries = await redis.hgetall(key);
  const orders = [];
  for (const raw of Object.values(entries || {})) {
    try {
      orders.push(JSON.parse(raw));
    } catch {
      // skip corrupted entry
    }
  }
  return orders;
}
