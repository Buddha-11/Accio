import { query, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../common/errors.js';
import { calculateEtaMinutes, evaluateBatchRoute } from '../../common/geo.js';
import { findNearestOnlineRiders, getRiderOnlineState } from '../locations/locations.service.js';
import { getRiderActiveOrders, setRiderActiveOrder } from '../locations/rider-cache.js';
import { publishOrderEvent } from '../realtime/realtime.bus.js';
import { formatOrder } from '../orders/orders.service.js';
import {
  cancelOfferTimeoutJob,
  enqueueOfferTimeout,
  enqueueOrderDispatch,
} from './dispatch.queue.js';
import { evaluateSurge } from './surge.service.js';

const SEARCH_RADII_KM = [3, 6, 12, 25, 50];
const MAX_DISPATCH_ATTEMPTS = 60;
const RETRY_DELAY_MS = 5000;

/**
 * Core async dispatch logic executed by the BullMQ worker.
 * Finds the nearest online rider with available capacity and creates a single
 * PENDING offer with a 30-second expiry.
 */
export async function processOrderDispatch(orderId, attempt = 1, options = {}) {
  const orderRes = await query(
    `SELECT o.id, o.status, o.assigned_rider_id, o.delivery_lat, o.delivery_lng, o.ready_at,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (orderRes.rowCount === 0) return { skipped: 'order_not_found' };
  const order = orderRes.rows[0];

  if (order.status !== 'READY' || order.assigned_rider_id !== null) {
    return { skipped: 'not_dispatchable', status: order.status };
  }

  // Expire any stale PENDING offers whose timer hasn't fired yet
  await query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
    [orderId]
  );

  // If a valid PENDING offer already exists, do not create another
  const activeOfferRes = await query(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
    [orderId]
  );
  if (activeOfferRes.rowCount > 0) {
    return { skipped: 'pending_offer_exists', offerId: activeOfferRes.rows[0].id };
  }

  // Riders already offered this order in previous attempts
  const priorOffersRes = await query(
    'SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1',
    [orderId]
  );
  const triedRiderIds = new Set(priorOffersRes.rows.map((r) => r.rider_id));

  // Surge-aware dispatch tuning: widen initial search radius, relax batch detour, boost retry priority
  const surge = await evaluateSurge({
    lat: order.restaurant_lat,
    lng: order.restaurant_lng,
  });

  const searchRadii =
    options.searchRadii ||
    SEARCH_RADII_KM.filter((r) => r >= surge.adjustments.initial_radius_km);
  const maxDetourKm = options.maxDetourKm ?? surge.adjustments.batch_detour_km;
  const maxPickupKm = options.maxPickupKm ?? 1.5;
  const waitSeconds = order.ready_at
    ? (Date.now() - new Date(order.ready_at).getTime()) / 1000
    : 0;
  const retryPriority =
    options.retryPriority ??
    (surge.adjustments.priority_boost && waitSeconds >= 20 ? 1 : surge.adjustments.priority_boost ? 3 : 5);
  const surgeLevel = options.surgeLevel || surge.surge_level;

  let bestCandidate = null;

  for (const radiusKm of searchRadii) {
    const nearby = await findNearestOnlineRiders({
      lat: order.restaurant_lat,
      lng: order.restaurant_lng,
      radiusKm,
      limit: 50,
    });

    const untried = nearby.filter((r) => !triedRiderIds.has(r.riderId));
    if (untried.length === 0) continue;

    const untriedIds = untried.map((r) => r.riderId);

    // Filter to riders with free capacity in PostgreSQL and count their in-flight PENDING offers
    const capRes = await query(
      `SELECT r.id, r.capacity, r.active_order_count,
              COALESCE(p.pending_count, 0)::int AS pending_count
       FROM riders r
       LEFT JOIN (
         SELECT rider_id, COUNT(*)::int AS pending_count
         FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at > NOW()
         GROUP BY rider_id
       ) p ON p.rider_id = r.id
       WHERE r.id = ANY($1::uuid[])
         AND r.active_order_count < r.capacity`,
      [untriedIds]
    );
    const riderCapMap = new Map(capRes.rows.map((r) => [r.id, r]));

    const scoredCandidates = [];
    for (const candidate of untried) {
      const capRow = riderCapMap.get(candidate.riderId);
      if (!capRow) continue;

      // Strongly penalize riders whose active + in-flight pending offers already fill capacity
      // so orders fan out evenly across free riders instead of piling onto one rider
      const pendingPenalty =
        capRow.active_order_count + capRow.pending_count >= capRow.capacity
          ? 100 + capRow.pending_count * 10
          : capRow.pending_count * 3;

      if (capRow.active_order_count === 0) {
        scoredCandidates.push({
          riderId: candidate.riderId,
          score: candidate.distanceKm + pendingPenalty,
          metadata: {
            is_batched: false,
            distance_km: Number(candidate.distanceKm.toFixed(2)),
          },
        });
      } else if (capRow.active_order_count === 1 && capRow.capacity >= 2) {
        const activeOrders = await getRiderActiveOrders(candidate.riderId);
        const existingOrder = activeOrders[0];
        const riderPos = candidate.location || {
          lat: order.restaurant_lat,
          lng: order.restaurant_lng,
        };

        if (existingOrder) {
          const batchEval = evaluateBatchRoute({
            riderPos,
            existingOrder,
            newOrder: order,
            maxPickupKm,
            maxDetourKm,
          });

          if (batchEval.eligible) {
            // Route-aligned 2-order batching bonus: prefer matching active rider over farther idle riders
            scoredCandidates.push({
              riderId: candidate.riderId,
              score: candidate.distanceKm - 2.0 + batchEval.detourKm * 0.25 + pendingPenalty,
              metadata: {
                is_batched: true,
                batch_detour_km: batchEval.detourKm,
                batch_cosine: batchEval.cosineSimilarity,
                pickup_proximity_km: batchEval.pickupProximityKm,
                batched_with_order_id: existingOrder.order_id,
              },
            });
            continue;
          }
        }

        // Active rider without route match: still usable if no closer idle rider exists
        scoredCandidates.push({
          riderId: candidate.riderId,
          score: candidate.distanceKm + 2.0 + pendingPenalty,
          metadata: {
            is_batched: true,
            batch_route_aligned: false,
            distance_km: Number(candidate.distanceKm.toFixed(2)),
          },
        });
      } else {
        scoredCandidates.push({
          riderId: candidate.riderId,
          score: candidate.distanceKm + 2.5 + pendingPenalty,
          metadata: {
            is_batched: true,
            distance_km: Number(candidate.distanceKm.toFixed(2)),
          },
        });
      }
    }

    if (scoredCandidates.length > 0) {
      scoredCandidates.sort((a, b) => a.score - b.score);
      bestCandidate = scoredCandidates[0];
      break;
    }
  }

  if (!bestCandidate) {
    if (attempt < MAX_DISPATCH_ATTEMPTS) {
      logger.info(
        { orderId, attempt },
        'No eligible online riders found; scheduling dispatch retry'
      );
      await enqueueOrderDispatch(orderId, {
        delayMs: RETRY_DELAY_MS,
        attempt: attempt + 1,
        priority: retryPriority,
      });
    } else {
      logger.warn({ orderId, attempt }, 'Dispatch exhausted max retry attempts');
    }
    return { offered: false, reason: 'no_eligible_riders' };
  }

  const offerMetadata = {
    ...bestCandidate.metadata,
    surge_level: surgeLevel,
  };

  // Create PENDING offer protected by partial unique index uq_dispatch_offers_one_pending_per_order
  try {
    const offerRes = await query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at, metadata)
       VALUES ($1, $2, 'PENDING', NOW() + ($3 || ' seconds')::interval, $4::jsonb)
       RETURNING id, order_id, rider_id, expires_at`,
      [orderId, bestCandidate.riderId, String(env.OFFER_TIMEOUT_SECONDS), JSON.stringify(offerMetadata)]
    );
    const offer = offerRes.rows[0];

    await enqueueOfferTimeout(offer.id, orderId);

    logger.info(
      {
        orderId,
        offerId: offer.id,
        riderId: bestCandidate.riderId,
        isBatched: offerMetadata.is_batched,
        expiresAt: offer.expires_at,
      },
      'Created dispatch offer for rider'
    );

    return {
      offered: true,
      offerId: offer.id,
      riderId: bestCandidate.riderId,
      isBatched: Boolean(offerMetadata.is_batched),
    };
  } catch (err) {
    // 23505 = unique_violation on partial index (another worker beat us to offering/accepting)
    if (err.code === '23505') {
      return { skipped: 'concurrent_offer_exists' };
    }
    throw err;
  }
}

/**
 * Executed by BullMQ delayed job after OFFER_TIMEOUT_SECONDS (30s).
 * Atomically expires the offer if still PENDING and re-dispatches to the next nearest rider.
 */
export async function processOfferTimeout(offerId, orderId) {
  const res = await query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE id = $1 AND status = 'PENDING'
     RETURNING id, order_id, rider_id`,
    [offerId]
  );

  if (res.rowCount === 0) {
    return { expired: false };
  }

  logger.info(
    { offerId, orderId, riderId: res.rows[0].rider_id },
    'Dispatch offer timed out; re-dispatching to next nearest rider'
  );

  await enqueueOrderDispatch(orderId, { delayMs: 0, attempt: 1 });
  return { expired: true };
}

/**
 * Exact test hook contract: GET /api/riders/:id/offers
 * Response: { "offers": [{ "offer_id", "order_id" }] }
 */
export async function listRiderPendingOffers(riderId) {
  const res = await query(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return { offers: res.rows };
}

/**
 * Concurrency-safe offer acceptance.
 * Locks rows in deterministic order (orders -> riders -> dispatch_offers) inside
 * a single PostgreSQL transaction to guarantee:
 * - Zero double assignments
 * - Zero rider capacity overflows
 * - Safe rejection of late accepts after the 30s timeout
 */
export async function acceptRiderOffer({ riderId, offerId }) {
  const lookup = await query(
    'SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1',
    [offerId]
  );
  if (lookup.rowCount === 0) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found');
  }
  const meta = lookup.rows[0];
  if (meta.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to the specified rider');
  }

  const result = await withTx(async (client) => {
    // Lock 1: Order row
    const orderRes = await client.query(
      `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [meta.order_id]
    );
    if (orderRes.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = orderRes.rows[0];

    // Lock 2: Rider row
    const riderRes = await client.query(
      'SELECT id, capacity, active_order_count FROM riders WHERE id = $1 FOR UPDATE',
      [riderId]
    );
    if (riderRes.rowCount === 0) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
    const rider = riderRes.rows[0];

    // Lock 3: Offer row (with DB-clock expiration check)
    const offerRes = await client.query(
      `SELECT id, status, expires_at, metadata, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];

    if (offer.status === 'EXPIRED' || offer.is_expired) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(
        409,
        'OFFER_NOT_PENDING',
        `Dispatch offer is no longer pending (status: ${offer.status})`
      );
    }
    if (order.status !== 'READY' || order.assigned_rider_id !== null) {
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order is already assigned or no longer ready for pickup'
      );
    }
    if (rider.active_order_count >= rider.capacity) {
      throw new AppError(
        409,
        'RIDER_CAPACITY_EXCEEDED',
        `Rider is already at maximum capacity (${rider.capacity})`
      );
    }

    // Atomic state updates
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1`,
      [offerId]
    );

    const updatedOrderRes = await client.query(
      `UPDATE orders
       SET assigned_rider_id = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [riderId, order.id]
    );

    await client.query(
      `UPDATE riders
       SET active_order_count = active_order_count + 1
       WHERE id = $1`,
      [riderId]
    );

    const eventMeta = {
      event: 'rider_assigned',
      offer_id: offerId,
      ...(offer.metadata?.is_batched !== undefined ? { is_batched: offer.metadata.is_batched } : {}),
      ...(offer.metadata?.batch_detour_km !== undefined
        ? { batch_detour_km: offer.metadata.batch_detour_km }
        : {}),
      ...(offer.metadata?.surge_level ? { surge_level: offer.metadata.surge_level } : {}),
    };

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'READY', 'READY', $2, 'rider', $3::jsonb)`,
      [order.id, riderId, JSON.stringify(eventMeta)]
    );

    return {
      offer_id: offerId,
      order: formatOrder({
        ...updatedOrderRes.rows[0],
        restaurant_lat: order.restaurant_lat,
        restaurant_lng: order.restaurant_lng,
      }),
      restaurantLat: order.restaurant_lat,
      restaurantLng: order.restaurant_lng,
    };
  });

  // Post-commit: cancel pending timeout job
  await cancelOfferTimeoutJob(offerId);

  // Post-commit: cache active order in Redis so rider location pings stay 100% Redis-only
  await setRiderActiveOrder(riderId, {
    order_id: result.order.id,
    status: result.order.status,
    restaurant_lat: result.restaurantLat,
    restaurant_lng: result.restaurantLng,
    delivery_lat: result.order.delivery_lat,
    delivery_lng: result.order.delivery_lng,
  });

  // Post-commit: publish assignment + live ETA to SSE subscribers
  const riderState = await getRiderOnlineState(riderId);
  const etaMinutes = calculateEtaMinutes({
    status: result.order.status,
    riderLat: riderState?.lat,
    riderLng: riderState?.lng,
    restaurantLat: result.restaurantLat,
    restaurantLng: result.restaurantLng,
    deliveryLat: result.order.delivery_lat,
    deliveryLng: result.order.delivery_lng,
    speedKmh: riderState?.speedKmh,
  });

  await publishOrderEvent(result.order.id, {
    type: 'assigned',
    status: result.order.status,
    assigned_rider_id: riderId,
    rider_location: riderState ? { lat: riderState.lat, lng: riderState.lng } : null,
    eta_minutes: etaMinutes,
  });

  return {
    accepted: true,
    offer_id: offerId,
    order: result.order,
  };
}
