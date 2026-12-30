import { Types } from 'mongoose';
import { PaymentAttempt } from '../models/payment-attempt.model';
import { OPEN_PAYMENT_STATES, PaymentAttemptState } from '../models/payment-attempt.types';
import { PaymentOutboxService } from '../services/payment-outbox.service';
import { PaymentService } from '../services/payment.service';
import { withHeartbeat } from '../../../utils/heartbeat';

const MINUTE = 60_000;
/** Older messages ("payment received") would only confuse people now. */
const MESSAGE_MAX_AGE_MS = 24 * 60 * MINUTE;

/** Automatic renewals have their own check, in the billing job. */
const CHECKOUTS = { kind: { $ne: 'AUTOPAY_RENEWAL' as const } };

/**
 * Finishes payments whose answer never reached us (closed browser, lost network, missed webhook),
 * starts plans that were paid but not started, and sends the waiting payment messages.
 */
export class PaymentReconciliationWorker {
    private static timer: NodeJS.Timeout | null = null;
    private static busy = false;

    constructor(private paymentService = new PaymentService()) {}

    async reconcileBatch(batchSize = 25, companyId?: string): Promise<{ processed: number; succeeded: number; failed: number }> {
        const now = new Date();
        const due = await PaymentAttempt.find({
            ...CHECKOUTS,
            ...(companyId ? { companyId: new Types.ObjectId(companyId) } : {}),
            $or: [
                { state: { $in: OPEN_PAYMENT_STATES }, nextReconcileAt: { $lte: now } },
                { state: { $in: OPEN_PAYMENT_STATES }, nextReconcileAt: null, createdAt: { $lte: new Date(now.getTime() - 2 * MINUTE) } },
                { state: { $in: [PaymentAttemptState.FAILED, PaymentAttemptState.CANCELLED] }, nextReconcileAt: { $ne: null, $lte: now } },
            ],
        })
            .sort({ createdAt: -1 })
            .limit(batchSize)
            .exec();

        let succeeded = 0;
        let failed = 0;
        for (const attempt of due) {
            try {
                const { state } = await this.paymentService.reconcileAttempt(attempt.attemptId);
                if (state === PaymentAttemptState.SUCCEEDED) succeeded++;
                else if (state === PaymentAttemptState.FAILED || state === PaymentAttemptState.CANCELLED) failed++;
            } catch (err) {
                console.error(`[PaymentFollowUp] attempt ${attempt.attemptId}:`, err);
            }
        }
        return { processed: due.length, succeeded, failed };
    }

    /** Paid, but the plan did not start (a crash or a database error in between). */
    async startPaidPlans(): Promise<number> {
        const waiting = await PaymentAttempt.find({
            activationPending: true,
            state: PaymentAttemptState.SUCCEEDED,
            confirmedAt: { $lte: new Date(Date.now() - MINUTE) },
        }).limit(25);
        let started = 0;
        for (const attempt of waiting) {
            try {
                await this.paymentService.startPaidPlan(attempt);
                started++;
            } catch (err) {
                console.error(`[PaymentFollowUp] plan of paid attempt ${attempt.attemptId} still not started:`, err);
            }
        }
        return started;
    }

    static async tick(worker = new PaymentReconciliationWorker()): Promise<void> {
        await worker.startPaidPlans();
        await worker.reconcileBatch();
        await PaymentOutboxService.processPendingBatch(50, new Date(Date.now() - MESSAGE_MAX_AGE_MS));
    }

    static start(intervalMs = MINUTE / 2): void {
        if (this.timer) return;
        this.timer = setInterval(() => {
            // A slow Razorpay must not make runs pile up.
            if (this.busy) return;
            this.busy = true;
            withHeartbeat('PAYMENT_FOLLOW_UP', this.tick())
                .catch((e) => console.error('[PaymentFollowUp] failed:', e?.message))
                .finally(() => { this.busy = false; });
        }, intervalMs);
        this.timer.unref?.();
    }
}
