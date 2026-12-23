import { query } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import { findNearestOnlineRiders } from '../locations/locations.service.js';

const CELL_STEP_DEG = 0.05; // ~5.5 km geo cell

export function getGeoCell(lat, lng) {
  const cLat = (Math.round(lat / CELL_STEP_DEG) * CELL_STEP_DEG).toFixed(2);
  const cLng = (Math.round(lng / CELL_STEP_DEG) * CELL_STEP_DEG).toFixed(2);
  return `cell:${cLat}:${cLng}`;
}

export function surgeCacheKey(cell) {
  return `surge:${cell}`;
}

/**
 * Evaluates real-time demand (unassigned READY orders) vs. supply (free online rider capacity slots)
 * in the geo cell around (lat, lng) and caches the snapshot in Redis for 15s.
 */
export async function evaluateSurge({ lat, lng, radiusKm = 5, bypassCache = false }) {
  const cell = getGeoCell(lat, lng);
  const cacheKey = surgeCacheKey(cell);

  if (!bypassCache) {
    const cached = await redis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // recompute if malformed
      }
    }
  }

  // 1. Demand: unassigned READY orders whose restaurant is in this ~5.5km cell box
  const demandRes = await query(
    `SELECT COUNT(*)::int AS ready_count
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND r.lat BETWEEN $1 AND $2
       AND r.lng BETWEEN $3 AND $4`,
    [lat - CELL_STEP_DEG, lat + CELL_STEP_DEG, lng - CELL_STEP_DEG, lng + CELL_STEP_DEG]
  );
  const demandReadyOrders = demandRes.rows[0]?.ready_count ?? 0;

  // 2. Supply: online riders nearby and their remaining capacity slots
  const nearbyRiders = await findNearestOnlineRiders({ lat, lng, radiusKm, limit: 100 });
  const riderIds = nearbyRiders.map((r) => r.riderId);

  let supplyFreeSlots = 0;
  if (riderIds.length > 0) {
    const capRes = await query(
      `SELECT COALESCE(SUM(GREATEST(capacity - active_order_count, 0)), 0)::int AS free_slots
       FROM riders
       WHERE id = ANY($1::uuid[])`,
      [riderIds]
    );
    supplyFreeSlots = capRes.rows[0]?.free_slots ?? 0;
  }

  const ratio =
    supplyFreeSlots > 0
      ? Number((demandReadyOrders / supplyFreeSlots).toFixed(2))
      : demandReadyOrders > 0
        ? demandReadyOrders
        : 0;

  let surgeLevel = 'NORMAL';
  let surgeMultiplier = 1.0;
  let adjustments = {
    initial_radius_km: 3,
    batch_detour_km: 2.5,
    priority_boost: false,
  };

  if (demandReadyOrders >= 3 && (supplyFreeSlots === 0 || ratio >= 1.5)) {
    surgeLevel = 'HIGH';
    surgeMultiplier = 1.5;
    adjustments = {
      initial_radius_km: 12,
      batch_detour_km: 3.5,
      priority_boost: true,
    };
  } else if (demandReadyOrders >= 2 && ratio >= 0.8) {
    surgeLevel = 'ELEVATED';
    surgeMultiplier = 1.25;
    adjustments = {
      initial_radius_km: 6,
      batch_detour_km: 3.0,
      priority_boost: true,
    };
  }

  const snapshot = {
    cell,
    surge_level: surgeLevel,
    surge_multiplier: surgeMultiplier,
    demand_ready_orders: demandReadyOrders,
    supply_free_slots: supplyFreeSlots,
    online_riders_nearby: nearbyRiders.length,
    demand_supply_ratio: ratio,
    adjustments,
    evaluated_at: new Date().toISOString(),
  };

  await redis.set(cacheKey, JSON.stringify(snapshot), 'EX', 15);
  return snapshot;
}
