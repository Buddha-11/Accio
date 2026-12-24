import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, AppError } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { offerAcceptRateLimiter, pingRateLimiter } from '../../common/rate-limit.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { recordRiderLocation } from '../locations/locations.service.js';
import { acceptRiderOffer, listRiderPendingOffers } from './dispatch.service.js';

const router = Router();

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const acceptOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().nonnegative().max(150).optional(),
});

function ensureSelfOrAdmin(req, _res, next) {
  if (req.user.role === 'admin' || req.user.id === req.params.id) {
    return next();
  }
  return next(new AppError(403, 'FORBIDDEN', 'Riders can only access their own resources'));
}

router.post(
  '/:id/location',
  authenticate(),
  pingRateLimiter,
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamsSchema, body: locationBodySchema }),
  ensureSelfOrAdmin,
  asyncHandler(async (req, res) => {
    const result = await recordRiderLocation({
      riderId: req.params.id,
      lat: req.body.lat,
      lng: req.body.lng,
      speedKmh: req.body.speed_kmh,
    });
    res.status(200).json(result);
  })
);

router.get(
  '/:id/offers',
  authenticate(),
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamsSchema }),
  ensureSelfOrAdmin,
  asyncHandler(async (req, res) => {
    const result = await listRiderPendingOffers(req.params.id);
    res.status(200).json(result);
  })
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate(),
  offerAcceptRateLimiter,
  requireRole('rider', 'admin'),
  validate({ params: acceptOfferParamsSchema }),
  ensureSelfOrAdmin,
  asyncHandler(async (req, res) => {
    const result = await acceptRiderOffer({
      riderId: req.params.id,
      offerId: req.params.offerId,
    });
    res.status(200).json(result);
  })
);

export const riderRoutes = router;
