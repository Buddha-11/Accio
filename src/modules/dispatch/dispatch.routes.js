import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { evaluateSurge } from './surge.service.js';

const router = Router();

const surgeQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).optional().default(5),
});

router.get(
  '/surge',
  validate({ query: surgeQuerySchema }),
  asyncHandler(async (req, res) => {
    const snapshot = await evaluateSurge({
      lat: req.query.lat,
      lng: req.query.lng,
      radiusKm: req.query.radius_km,
      bypassCache: true,
    });
    res.status(200).json(snapshot);
  })
);

export const dispatchRoutes = router;
