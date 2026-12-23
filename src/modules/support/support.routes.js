import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { supportRateLimiter } from '../../common/rate-limit.js';
import { authenticate } from '../auth/auth.middleware.js';
import { askSupport } from './support.service.js';

const router = Router();

const supportAskSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

router.post(
  '/ask',
  authenticate(),
  supportRateLimiter,
  validate({ body: supportAskSchema }),
  asyncHandler(async (req, res) => {
    const result = await askSupport({
      orderId: req.body.order_id,
      question: req.body.question,
      user: req.user,
    });
    res.status(200).json(result);
  })
);

export const supportRoutes = router;
