import crypto from 'node:crypto';
import { query, withTx } from '../../config/db.js';
import { AppError } from '../../common/errors.js';
import { calculateEtaMinutes } from '../../common/geo.js';
import { publishOrderEvent } from '../realtime/realtime.bus.js';
import {
  removeRiderActiveOrder,
  updateRiderActiveOrderStatus,
} from '../locations/rider-cache.js';

export const ALLOWED_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

// Registered by dispatch module in Phase 3 to avoid circular dependency
let dispatchOrderHook = null;
export function registerDispatchOrderHook(fn) {
  dispatchOrderHook = fn;
}

export function formatOrder(row) {
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    items: row.items || [],
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    ...(row.restaurant_lat !== undefined ? { restaurant_lat: row.restaurant_lat } : {}),
    ...(row.restaurant_lng !== undefined ? { restaurant_lng: row.restaurant_lng } : {}),
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    updated_at: row.updated_at,
  };
}

function hashRequestBody(body) {
  const canonical = JSON.stringify(body, Object.keys(body).sort());
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function computeTotal(body) {
  if (typeof body.total === 'number' && Number.isFinite(body.total)) {
    return Number(body.total.toFixed(2));
  }
  if (Array.isArray(body.items) && body.items.length > 0) {
    const sum = body.items.reduce((acc, item) => {
      const price = Number(item.price || 0);
      const qty = Number(item.quantity ?? 1);
      return acc + price * qty;
    }, 0);
    return Number(sum.toFixed(2));
  }
  return 0;
}

export async function createOrder({ user, body, idempotencyKey }) {
  const requestHash = hashRequestBody(body);

  return withTx(async (client) => {
    if (idempotencyKey) {
      // Serialize concurrent requests with the same (user.id, idempotencyKey)
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${user.id}:${idempotencyKey}`,
      ]);

      const existing = await client.query(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND key = $2`,
        [user.id, idempotencyKey]
      );

      if (existing.rowCount > 0) {
        const record = existing.rows[0];
        if (record.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        return {
          statusCode: record.response_status,
          order: record.response_body,
          replayed: true,
        };
      }
    }

    const restRes = await client.query(
      'SELECT id, lat, lng FROM restaurants WHERE id = $1',
      [body.restaurant_id]
    );
    if (restRes.rowCount === 0) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }
    const restaurant = restRes.rows[0];

    let deliveryLat = body.delivery_lat ?? body.delivery?.lat ?? null;
    let deliveryLng = body.delivery_lng ?? body.delivery?.lng ?? null;

    if (deliveryLat === null || deliveryLng === null) {
      const userRes = await client.query(
        'SELECT default_lat, default_lng FROM users WHERE id = $1',
        [user.id]
      );
      deliveryLat = userRes.rows[0]?.default_lat ?? restaurant.lat + 0.005;
      deliveryLng = userRes.rows[0]?.default_lng ?? restaurant.lng + 0.005;
    }

    const total = computeTotal(body);
    const items = Array.isArray(body.items) ? body.items : [];

    const orderRes = await client.query(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, delivery_lat, delivery_lng)
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6)
       RETURNING *`,
      [user.id, restaurant.id, total, JSON.stringify(items), deliveryLat, deliveryLng]
    );

    const orderRow = orderRes.rows[0];
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, NULL, 'PLACED', $2, $3, $4::jsonb)`,
      [orderRow.id, user.id, user.role, JSON.stringify({ total })]
    );

    const formatted = formatOrder({
      ...orderRow,
      restaurant_lat: restaurant.lat,
      restaurant_lng: restaurant.lng,
    });

    if (idempotencyKey) {
      await client.query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash, order_id, response_status, response_body)
         VALUES ($1, $2, $3, $4, 201, $5::jsonb)`,
        [user.id, idempotencyKey, requestHash, orderRow.id, JSON.stringify(formatted)]
      );
    }

    return { statusCode: 201, order: formatted, replayed: false };
  });
}

export async function getOrderById({ orderId, user }) {
  const res = await query(
    `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng, r.owner_user_id AS restaurant_owner_id
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (res.rowCount === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const row = res.rows[0];
  const isAllowed =
    user.role === 'admin' ||
    (user.role === 'customer' && row.customer_id === user.id) ||
    (user.role === 'restaurant' &&
      (row.restaurant_owner_id === user.id || row.restaurant_id === user.restaurantId)) ||
    (user.role === 'rider' && row.assigned_rider_id === user.id);

  if (!isAllowed) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  return formatOrder(row);
}

export async function transitionOrderStatus({ orderId, nextStatus, user }) {
  const result = await withTx(async (client) => {
    const res = await client.query(
      `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng, r.owner_user_id AS restaurant_owner_id
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );

    if (res.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = res.rows[0];
    const currentStatus = order.status;

    // 1. Validate legal state transition
    const allowedNext = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(nextStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from '${currentStatus}' to '${nextStatus}'`
      );
    }

    // 2. Role & ownership enforcement
    const isRestaurantOwner =
      user.role === 'restaurant' &&
      (order.restaurant_owner_id === user.id || order.restaurant_id === user.restaurantId);
    const isCustomerOwner = user.role === 'customer' && order.customer_id === user.id;
    const isAssignedRider = user.role === 'rider' && order.assigned_rider_id === user.id;
    const isAdmin = user.role === 'admin';

    if (nextStatus === 'ACCEPTED' || nextStatus === 'READY') {
      if (!isRestaurantOwner && !isAdmin) {
        throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can perform this transition');
      }
    } else if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
      if (!isAssignedRider && !isAdmin) {
        throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can perform this transition');
      }
    } else if (nextStatus === 'CANCELLED') {
      const customerCanCancel = isCustomerOwner && (currentStatus === 'PLACED' || currentStatus === 'ACCEPTED');
      if (!customerCanCancel && !isRestaurantOwner && !isAdmin) {
        throw new AppError(403, 'FORBIDDEN', 'You are not permitted to cancel this order in its current state');
      }
    }

    // 3. Payment-first gate: order can only move PLACED -> ACCEPTED after payment.succeeded
    if (currentStatus === 'PLACED' && nextStatus === 'ACCEPTED') {
      if (order.payment_status !== 'SUCCEEDED') {
        throw new AppError(
          402,
          'PAYMENT_REQUIRED',
          'Order cannot be accepted before payment has succeeded'
        );
      }
    }

    // 4. Timestamp column update
    const timestampColMap = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    };
    const tsCol = timestampColMap[nextStatus];

    const updatedRes = await client.query(
      `UPDATE orders
       SET status = $1, ${tsCol} = NOW(), updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [nextStatus, orderId]
    );
    const updatedOrder = updatedRes.rows[0];

    // 5. Release rider capacity & cancel pending offers on DELIVERED or CANCELLED
    if (nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') {
      if (order.assigned_rider_id) {
        await client.query(
          `UPDATE riders
           SET active_order_count = GREATEST(active_order_count - 1, 0)
           WHERE id = $1`,
          [order.assigned_rider_id]
        );
      }
      if (nextStatus === 'CANCELLED') {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = NOW()
           WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId]
        );
      }
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, currentStatus, nextStatus, user.id, user.role]
    );

    return {
      order: formatOrder({
        ...updatedOrder,
        restaurant_lat: order.restaurant_lat,
        restaurant_lng: order.restaurant_lng,
      }),
      previousStatus: currentStatus,
      assignedRiderId: order.assigned_rider_id,
      restaurantLat: order.restaurant_lat,
      restaurantLng: order.restaurant_lng,
    };
  });

  // Post-commit Redis cache sync for zero-DB location pings
  if (result.assignedRiderId) {
    if (nextStatus === 'PICKED_UP') {
      await updateRiderActiveOrderStatus(result.assignedRiderId, orderId, 'PICKED_UP');
    } else if (nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') {
      await removeRiderActiveOrder(result.assignedRiderId, orderId);
    }
  }

  // Publish live status event to SSE subscribers
  const etaMinutes = calculateEtaMinutes({
    status: nextStatus,
    restaurantLat: result.restaurantLat,
    restaurantLng: result.restaurantLng,
    deliveryLat: result.order.delivery_lat,
    deliveryLng: result.order.delivery_lng,
  });

  await publishOrderEvent(orderId, {
    type: 'status',
    status: nextStatus,
    assigned_rider_id: result.order.assigned_rider_id,
    eta_minutes: etaMinutes,
  });

  // Trigger async dispatch worker when order becomes READY
  if (nextStatus === 'READY' && dispatchOrderHook) {
    await dispatchOrderHook(orderId);
  }

  return result.order;
}
