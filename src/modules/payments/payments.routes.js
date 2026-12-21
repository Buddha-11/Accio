import express, { Router } from 'express';
import { asyncHandler } from '../../common/errors.js';
import { handlePaymentWebhook } from './payments.service.js';

const router = Router();

// Capture exact raw body bytes for HMAC-SHA256 verification
router.post(
  '/webhook',
  express.raw({ type: '*/*', limit: '1mb' }),
  asyncHandler(async (req, res) => {
    const signatureHeader = req.get('X-Signature');
    const result = await handlePaymentWebhook(req.body, signatureHeader);
    res.status(200).json(result);
  })
);

export const paymentRoutes = router;
