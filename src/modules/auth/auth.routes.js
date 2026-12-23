import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors.js';
import { validate } from '../../common/validate.js';
import { authRateLimiter } from '../../common/rate-limit.js';
import { authenticate } from './auth.middleware.js';
import { loginUser, registerUser } from './auth.service.js';

const router = Router();

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
  restaurant_name: z.string().min(1).max(120).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post(
  '/register',
  authRateLimiter,
  validate({ body: registerSchema }),
  asyncHandler(async (req, res) => {
    const result = await registerUser(req.body);
    res.status(201).json(result);
  })
);

router.post(
  '/login',
  authRateLimiter,
  validate({ body: loginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginUser(req.body);
    res.status(200).json(result);
  })
);

router.get(
  '/me',
  authenticate(),
  asyncHandler(async (req, res) => {
    res.status(200).json({ user: req.user });
  })
);

export const authRoutes = router;
