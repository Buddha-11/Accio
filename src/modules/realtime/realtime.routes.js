import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { calculateEtaMinutes } from '../../common/geo.js';
import { authenticate } from '../auth/auth.middleware.js';
import { getOrderById } from '../orders/orders.service.js';
import { getRiderOnlineState } from '../locations/locations.service.js';
import { subscribeOrderTrack } from './realtime.hub.js';

const router = Router();

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

function writeSseEvent(res, eventName, data) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

router.get(
  '/:id/track',
  authenticate({ allowQueryToken: true }),
  validate({ params: trackParamsSchema }),
  asyncHandler(async (req, res) => {
    const orderId = req.params.id;
    // Enforce order existence + RBAC before upgrading to SSE stream
    const order = await getOrderById({ orderId, user: req.user });
    const riderState = order.assigned_rider_id
      ? await getRiderOnlineState(order.assigned_rider_id)
      : null;

    const etaMinutes = calculateEtaMinutes({
      status: order.status,
      riderLat: riderState?.lat,
      riderLng: riderState?.lng,
      restaurantLat: order.restaurant_lat,
      restaurantLng: order.restaurant_lng,
      deliveryLat: order.delivery_lat,
      deliveryLng: order.delivery_lng,
      speedKmh: riderState?.speedKmh,
    });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Immediate initial snapshot
    writeSseEvent(res, 'snapshot', {
      type: 'snapshot',
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      assigned_rider_id: order.assigned_rider_id,
      rider_location: riderState ? { lat: riderState.lat, lng: riderState.lng } : null,
      eta_minutes: etaMinutes,
      timestamp: new Date().toISOString(),
    });

    const unsubscribe = await subscribeOrderTrack(orderId, (event) => {
      if (res.writableEnded) return;
      writeSseEvent(res, event.type || 'update', event);
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(':heartbeat\n\n');
      }
    }, 15_000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe().catch(() => {});
      if (!res.writableEnded) {
        res.end();
      }
    });
  })
);

export const realtimeRoutes = router;
