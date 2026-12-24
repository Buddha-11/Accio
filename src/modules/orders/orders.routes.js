import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { ordersCreateRateLimiter, orderStatusRateLimiter } from '../../common/rate-limit.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { createOrder, getOrderById, transitionOrderStatus } from './orders.service.js';

const router = Router();

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z
        .object({
          name: z.string().optional(),
          item_id: z.string().optional(),
          quantity: z.number().int().positive().default(1),
          price: z.number().nonnegative().optional(),
        })
        .passthrough()
    )
    .optional()
    .default([]),
  total: z.number().nonnegative().optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

router.post(
  '/',
  authenticate(),
  ordersCreateRateLimiter,
  requireRole('customer', 'admin'),
  validate({ body: createOrderSchema }),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.get('Idempotency-Key') || undefined;
    const { statusCode, order } = await createOrder({
      user: req.user,
      body: req.body,
      idempotencyKey,
    });
    res.status(statusCode).json(order);
  })
);

router.get(
  '/:id',
  authenticate(),
  validate({ params: orderIdParamsSchema }),
  asyncHandler(async (req, res) => {
    const order = await getOrderById({ orderId: req.params.id, user: req.user });
    res.status(200).json(order);
  })
);

router.post(
  '/:id/status',
  authenticate(),
  orderStatusRateLimiter,
  validate({ params: orderIdParamsSchema, body: updateStatusSchema }),
  asyncHandler(async (req, res) => {
    const order = await transitionOrderStatus({
      orderId: req.params.id,
      nextStatus: req.body.status,
      user: req.user,
    });
    res.status(200).json(order);
  })
);

export const orderRoutes = router;
