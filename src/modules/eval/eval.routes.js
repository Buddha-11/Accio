import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, AppError } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { env } from '../../config/env.js';
import { seedEvalActors } from './eval.service.js';

const router = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

router.use((_req, _res, next) => {
  if (!env.ENABLE_EVAL_HOOKS) {
    return next(new AppError(404, 'NOT_FOUND', 'Eval endpoints are disabled'));
  }
  return next();
});

router.post(
  '/actors',
  validate({ body: evalActorsSchema }),
  asyncHandler(async (req, res) => {
    const result = await seedEvalActors(req.body);
    res.status(201).json(result);
  })
);

export const evalRoutes = router;
