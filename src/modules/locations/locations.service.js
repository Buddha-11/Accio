import { redis, redisPub, REDIS_KEYS } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { calculateEtaMinutes, haversineKm } from '../../common/geo.js';

/**
 * 100% Redis-only high-frequency location ingestion (zero PostgreSQL reads or writes).
 * Updates GEO index, 60s online TTL heartbeat, last_seen sorted set, and fans out
 * live rider coordinates + dynamic ETA to any active assigned orders cached in Redis.
 */
export async function recordRiderLocation({ riderId, lat, lng, speedKmh }) {
  const nowMs = Date.now();
  const onlineKey = REDIS_KEYS.riderOnline(riderId);
  const activeOrdersKey = REDIS_KEYS.riderActiveOrders(riderId);

  // 1. Single read pipeline: previous state (for speed smoothing) + cached active orders
  const [[, prevRaw], [, activeOrdersMap]] = await redis
    .pipeline()
    .get(onlineKey)
    .hgetall(activeOrdersKey)
    .exec();

  let effectiveSpeed = typeof speedKmh === 'number' && Number.isFinite(speedKmh) ? speedKmh : null;

  if (effectiveSpeed === null && prevRaw) {
    try {
      const prev = JSON.parse(prevRaw);
      const dtHours = (nowMs - prev.updatedAt) / 3_600_000;
      if (dtHours > 0.0005 && dtHours < 0.05) {
        const distKm = haversineKm(prev.lat, prev.lng, lat, lng);
        const instantSpeed = distKm / dtHours;
        if (instantSpeed >= 3 && instantSpeed <= 80) {
          effectiveSpeed = prev.speedKmh
            ? Number((prev.speedKmh * 0.6 + instantSpeed * 0.4).toFixed(1))
            : Number(instantSpeed.toFixed(1));
        } else if (prev.speedKmh) {
          effectiveSpeed = prev.speedKmh;
        }
      }
    } catch {
      // ignore malformed previous payload
    }
  }

  if (effectiveSpeed === null) {
    effectiveSpeed = 25;
  }

  const onlinePayload = JSON.stringify({
    lat,
    lng,
    speedKmh: effectiveSpeed,
    updatedAt: nowMs,
  });

  // 2. Single write pipeline: GEO + 60s TTL + last_seen
  await redis
    .pipeline()
    .geoadd(REDIS_KEYS.RIDERS_GEO, lng, lat, riderId)
    .set(onlineKey, onlinePayload, 'EX', env.RIDER_OFFLINE_SECONDS)
    .zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, riderId)
    .exec();

  // 3. Publish live location + updated ETA to SSE channels for rider's active orders
  if (activeOrdersMap && Object.keys(activeOrdersMap).length > 0) {
    const pubPipeline = redisPub.pipeline();
    const timestamp = new Date(nowMs).toISOString();

    for (const rawOrder of Object.values(activeOrdersMap)) {
      try {
        const activeOrder = JSON.parse(rawOrder);
        const etaMinutes = calculateEtaMinutes({
          status: activeOrder.status,
          riderLat: lat,
          riderLng: lng,
          restaurantLat: activeOrder.restaurant_lat,
          restaurantLng: activeOrder.restaurant_lng,
          deliveryLat: activeOrder.delivery_lat,
          deliveryLng: activeOrder.delivery_lng,
          speedKmh: effectiveSpeed,
        });

        pubPipeline.publish(
          REDIS_KEYS.orderTrackChannel(activeOrder.order_id),
          JSON.stringify({
            type: 'location',
            order_id: activeOrder.order_id,
            status: activeOrder.status,
            assigned_rider_id: riderId,
            rider_location: { lat, lng },
            eta_minutes: etaMinutes,
            timestamp,
          })
        );
      } catch {
        // skip corrupted cache entry
      }
    }

    await pubPipeline.exec();
  }

  return {
    ok: true,
    rider_id: riderId,
    lat,
    lng,
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Finds nearest currently online riders within `radiusKm` of `(lat, lng)`.
 * Double-checks each candidate's `rider:online:<id>` TTL key via MGET so riders
 * silent for >60s are immediately excluded even between cleanup sweeps.
 */
export async function findNearestOnlineRiders({ lat, lng, radiusKm, limit = 50 }) {
  const results = await redis.geosearch(
    REDIS_KEYS.RIDERS_GEO,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST'
  );

  if (!results || results.length === 0) {
    return [];
  }

  const keys = results.map(([riderId]) => REDIS_KEYS.riderOnline(riderId));
  const onlineValues = await redis.mget(...keys);

  const onlineRiders = [];
  for (let i = 0; i < results.length; i++) {
    const raw = onlineValues[i];
    if (!raw) continue; // TTL expired -> offline
    const [riderId, distStr] = results[i];
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    onlineRiders.push({
      riderId,
      distanceKm: Number(distStr),
      location: parsed,
    });
  }

  return onlineRiders;
}

export async function getRiderOnlineState(riderId) {
  if (!riderId) return null;
  const raw = await redis.get(REDIS_KEYS.riderOnline(riderId));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Periodically prunes riders silent for > RIDER_OFFLINE_SECONDS from `riders:geo`
 * so GEOSEARCH stays fast and compact.
 */
export async function pruneOfflineRiders() {
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
  const staleRiderIds = await redis.zrangebyscore(REDIS_KEYS.RIDERS_LAST_SEEN, '-inf', cutoffMs);
  if (!staleRiderIds || staleRiderIds.length === 0) return 0;

  await redis
    .pipeline()
    .zrem(REDIS_KEYS.RIDERS_GEO, ...staleRiderIds)
    .zrem(REDIS_KEYS.RIDERS_LAST_SEEN, ...staleRiderIds)
    .exec();

  logger.debug({ count: staleRiderIds.length }, 'Pruned offline riders from GEO index');
  return staleRiderIds.length;
}

export function startOfflineRiderPruner(intervalMs = 10_000) {
  const timer = setInterval(() => {
    pruneOfflineRiders().catch((err) => {
      logger.warn({ err }, 'Offline rider pruner sweep failed');
    });
  }, intervalMs);
  timer.unref?.();
  return timer;
}
