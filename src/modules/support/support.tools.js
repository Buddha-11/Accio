import { query } from '../../config/db.js';
import { calculateEtaMinutes } from '../../common/geo.js';
import { getRiderOnlineState } from '../locations/locations.service.js';

export async function getOrderDetails(orderId) {
  const res = await query(
    `SELECT o.id, o.status, o.payment_status, o.total, o.assigned_rider_id,
            o.delivery_lat, o.delivery_lng,
            o.placed_at, o.accepted_at, o.ready_at, o.picked_up_at, o.delivered_at, o.cancelled_at,
            r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  return {
    id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    assigned_rider_id: row.assigned_rider_id,
    restaurant_name: row.restaurant_name,
    restaurant_lat: row.restaurant_lat,
    restaurant_lng: row.restaurant_lng,
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
  };
}

export async function getOrderTimeline(orderId) {
  const res = await query(
    `SELECT from_status, to_status, actor_role, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );
  return res.rows;
}

export async function getDispatchStatus(orderId) {
  const res = await query(
    `SELECT status, COUNT(*)::int AS count
     FROM dispatch_offers
     WHERE order_id = $1
     GROUP BY status`,
    [orderId]
  );

  const counts = {
    total_offers: 0,
    pending_offers: 0,
    accepted_offers: 0,
    expired_offers: 0,
    declined_offers: 0,
    cancelled_offers: 0,
  };

  for (const row of res.rows) {
    counts.total_offers += row.count;
    if (row.status === 'PENDING') counts.pending_offers = row.count;
    if (row.status === 'ACCEPTED') counts.accepted_offers = row.count;
    if (row.status === 'EXPIRED') counts.expired_offers = row.count;
    if (row.status === 'DECLINED') counts.declined_offers = row.count;
    if (row.status === 'CANCELLED') counts.cancelled_offers = row.count;
  }

  return counts;
}

export async function getRiderLocationAndEta(orderId) {
  const details = await getOrderDetails(orderId);
  if (!details) return null;

  const riderState = details.assigned_rider_id
    ? await getRiderOnlineState(details.assigned_rider_id)
    : null;

  const etaMinutes = calculateEtaMinutes({
    status: details.status,
    riderLat: riderState?.lat,
    riderLng: riderState?.lng,
    restaurantLat: details.restaurant_lat,
    restaurantLng: details.restaurant_lng,
    deliveryLat: details.delivery_lat,
    deliveryLng: details.delivery_lng,
    speedKmh: riderState?.speedKmh,
  });

  const lastPingSecondsAgo = riderState?.updatedAt
    ? Math.max(0, Math.round((Date.now() - riderState.updatedAt) / 1000))
    : null;

  return {
    assigned_rider_id: details.assigned_rider_id,
    rider_online: Boolean(riderState),
    rider_location: riderState ? { lat: riderState.lat, lng: riderState.lng } : null,
    last_ping_seconds_ago: lastPingSecondsAgo,
    eta_minutes: etaMinutes,
  };
}

/**
 * Deterministic delay classifier for ops, strictly grounded in real DB & Redis facts.
 */
export function classifyDelayReason({ details, dispatch, riderInfo }) {
  const now = Date.now();
  const minutesSince = (ts) => (ts ? (now - new Date(ts).getTime()) / 60_000 : 0);

  if (details.status === 'DELIVERED' || details.status === 'CANCELLED') {
    return 'NONE';
  }

  if (details.status === 'PLACED') {
    if (details.payment_status !== 'SUCCEEDED') {
      return 'PAYMENT_PENDING';
    }
    if (minutesSince(details.placed_at) > 3) {
      return 'RESTAURANT_ACCEPT_DELAY';
    }
    return 'NONE';
  }

  if (details.status === 'ACCEPTED') {
    if (minutesSince(details.accepted_at) > 15) {
      return 'RESTAURANT_PREP_DELAY';
    }
    return 'NONE';
  }

  if (details.status === 'READY') {
    if (!details.assigned_rider_id) {
      if (dispatch.expired_offers > 0) {
        return 'OFFER_TIMEOUTS';
      }
      if (dispatch.pending_offers === 0) {
        return 'NO_RIDERS_AVAILABLE';
      }
      if (minutesSince(details.ready_at) > 2) {
        return 'DISPATCH_WAITING_RIDER_ACCEPT';
      }
      return 'NONE';
    }

    if (!riderInfo.rider_online) {
      return 'RIDER_OFFLINE';
    }
    if (minutesSince(details.ready_at) > 10) {
      return 'RIDER_PICKUP_DELAY';
    }
    return 'NONE';
  }

  if (details.status === 'PICKED_UP') {
    if (!riderInfo.rider_online) {
      return 'RIDER_OFFLINE';
    }
    if (minutesSince(details.picked_up_at) > 25) {
      return 'RIDER_IN_TRANSIT_DELAY';
    }
    return 'NONE';
  }

  return 'NONE';
}
