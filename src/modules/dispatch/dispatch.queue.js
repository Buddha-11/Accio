import { Queue } from 'bullmq';
import { getBullConnection } from '../../config/redis.js';
import { env } from '../../config/env.js';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: getBullConnection(),
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

export async function enqueueOrderDispatch(orderId, { delayMs = 0, attempt = 1, priority = 5 } = {}) {
  await dispatchQueue.add(
    'dispatch-order',
    { orderId, attempt },
    {
      delay: delayMs,
      priority,
      jobId: `dispatch-order-${orderId}-a${attempt}-${Date.now()}`,
    }
  );
}

export async function enqueueOfferTimeout(offerId, orderId) {
  await dispatchQueue.add(
    'offer-timeout',
    { offerId, orderId },
    {
      delay: env.OFFER_TIMEOUT_SECONDS * 1000,
      jobId: `offer-timeout-${offerId}`,
    }
  );
}

export async function cancelOfferTimeoutJob(offerId) {
  try {
    const job = await dispatchQueue.getJob(`offer-timeout-${offerId}`);
    if (job) {
      await job.remove();
    }
  } catch {
    // non-fatal if job already ran or was removed
  }
}

export async function closeDispatchQueue() {
  await dispatchQueue.close();
}
