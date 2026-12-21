import { Worker } from 'bullmq';
import { getBullConnection } from '../../config/redis.js';
import { logger } from '../../config/logger.js';
import { DISPATCH_QUEUE_NAME } from './dispatch.queue.js';
import { processOfferTimeout, processOrderDispatch } from './dispatch.service.js';

export function startDispatchWorker() {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-order') {
        const { orderId, attempt } = job.data;
        return processOrderDispatch(orderId, attempt);
      }
      if (job.name === 'offer-timeout') {
        const { offerId, orderId } = job.data;
        return processOfferTimeout(offerId, orderId);
      }
      logger.warn({ jobName: job.name }, 'Unknown dispatch job type');
      return null;
    },
    {
      connection: getBullConnection(),
      concurrency: 10,
    }
  );

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, jobName: job?.name, err }, 'Dispatch worker job failed');
  });

  logger.info('Async dispatch worker started');
  return worker;
}
