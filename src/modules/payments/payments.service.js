import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTx } from '../../config/db.js';
import { AppError } from '../../common/errors.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative().optional(),
  }),
});

/**
 * Parses `X-Signature: t=<unix seconds>,v1=<hex>`
 */
function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = {};
  for (const segment of headerValue.split(',')) {
    const [k, ...rest] = segment.trim().split('=');
    if (k && rest.length > 0) {
      parts[k.trim()] = rest.join('=').trim();
    }
  }

  const timestamp = Number(parts.t);
  const signatureHex = parts.v1;

  if (!Number.isInteger(timestamp) || !signatureHex || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  return { timestamp, signatureHex };
}

export function verifyWebhookSignature(rawBodyBuffer, signatureHeader) {
  const { timestamp, signatureHex } = parseSignatureHeader(signatureHeader);

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      'Webhook timestamp is outside the allowed replay tolerance window'
    );
  }

  const rawBodyText = Buffer.isBuffer(rawBodyBuffer)
    ? rawBodyBuffer.toString('utf8')
    : String(rawBodyBuffer || '');

  const expectedHex = crypto
    .createHmac('sha256', env.WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBodyText}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(signatureHex, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
}

export async function handlePaymentWebhook(rawBodyBuffer, signatureHeader) {
  verifyWebhookSignature(rawBodyBuffer, signatureHeader);

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawBodyBuffer.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Malformed JSON in webhook body');
  }

  const event = webhookPayloadSchema.parse(parsedJson);
  const { id: eventId, type, data } = event;

  return withTx(async (client) => {
    // Verify order exists first
    const orderRes = await client.query(
      'SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE',
      [data.order_id]
    );
    if (orderRes.rowCount === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by payment webhook not found');
    }

    // Idempotent deduplication by webhook event id
    const insertRes = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, data.order_id, type, data.amount ?? null, JSON.stringify(event)]
    );

    if (insertRes.rowCount === 0) {
      return {
        received: true,
        duplicate: true,
        event_id: eventId,
        order_id: data.order_id,
      };
    }

    // Only unlock PLACED -> ACCEPTED by setting payment_status = 'SUCCEEDED' (do NOT auto-transition status)
    if (type === 'payment.succeeded') {
      await client.query(
        `UPDATE orders
         SET payment_status = 'SUCCEEDED', updated_at = NOW()
         WHERE id = $1`,
        [data.order_id]
      );
      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_role, metadata)
         VALUES ($1, $2, $2, 'payment_webhook', $3::jsonb)`,
        [
          data.order_id,
          orderRes.rows[0].status,
          JSON.stringify({ event_id: eventId, type, amount: data.amount ?? null }),
        ]
      );
    } else if (type === 'payment.failed') {
      await client.query(
        `UPDATE orders
         SET payment_status = 'FAILED', updated_at = NOW()
         WHERE id = $1 AND payment_status = 'PENDING'`,
        [data.order_id]
      );
    }

    return {
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: data.order_id,
      payment_status: type === 'payment.succeeded' ? 'SUCCEEDED' : 'FAILED',
    };
  });
}
