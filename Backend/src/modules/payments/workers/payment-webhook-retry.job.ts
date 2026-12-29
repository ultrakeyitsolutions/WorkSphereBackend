import { withHeartbeat } from '../../../utils/heartbeat';
import { PaymentWebhookEvent } from '../models/payment-webhook-event.model';
import { PaymentWebhookWorker } from './payment-webhook.worker';

const MINUTE = 60_000;
/** Older events are left for a person to decide on: a late payment event could start a plan at the wrong time. */
const MAX_AGE_MS = 24 * 60 * MINUTE;
/** An event still "processing" after this long was cut off by a restart. */
const STUCK_MS = 10 * MINUTE;
let timer: NodeJS.Timeout | null = null;

/**
 * Tries events again that were saved but not processed (the payment was not known yet, an error, a
 * restart). The worker counts the tries and gives up after a few; those stay on the payment events page.
 */
export const PaymentWebhookRetryJob = {
    async tick(now = Date.now(), worker = new PaymentWebhookWorker()): Promise<number> {
        await PaymentWebhookEvent.updateMany(
            { status: 'PROCESSING', updatedAt: { $lt: new Date(now - STUCK_MS) }, receivedAt: { $gt: new Date(now - MAX_AGE_MS) } },
            { $set: { status: 'RECEIVED' } }
        );
        const due = await PaymentWebhookEvent.find({
            status: 'RECEIVED',
            receivedAt: { $gt: new Date(now - MAX_AGE_MS) },
            // Not while the first try is still running.
            updatedAt: { $lt: new Date(now - MINUTE) },
        }).sort({ receivedAt: 1 }).limit(25);
        let processed = 0;
        for (const event of due) if (await worker.processEvent(event)) processed++;
        return processed;
    },

    start(intervalMs = MINUTE) {
        if (timer) return;
        timer = setInterval(() => {
            withHeartbeat('WEBHOOK_RETRY', this.tick()).catch((e) => console.error('[PaymentWebhookRetry] failed:', e?.message));
        }, intervalMs);
        timer.unref?.();
    },
};
