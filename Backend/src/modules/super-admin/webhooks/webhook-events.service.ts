import { AppError } from '../../../utils/AppError';
import { buildSearchRegex } from '../../../utils/regex';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { PaymentAttempt } from '../../payments/models/payment-attempt.model';
import { PaymentWebhookEvent } from '../../payments/models/payment-webhook-event.model';
import { PaymentWebhookRejection } from '../../payments/models/payment-webhook-rejection.model';
import { PaymentWebhookWorker } from '../../payments/workers/payment-webhook.worker';
import { Company } from '../companies/company.model';
import { objectId, paged, pageOf } from '../shared/parse-body';

const STATUSES = ['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'IGNORED'];
const STUCK_MS = 10 * 60 * 1000;

const refs = (e: any) => {
    const body = e.payload?.payload ?? e.payload ?? {};
    const payment = body.payment?.entity;
    const order = body.order?.entity;
    return {
        paymentId: payment?.id ?? null,
        orderId: payment?.order_id ?? order?.id ?? null,
        attemptId: order?.receipt ?? payment?.notes?.attemptId ?? null,
        amount: typeof (payment?.amount ?? order?.amount) === 'number' ? (payment?.amount ?? order?.amount) / 100 : null,
        currency: payment?.currency ?? order?.currency ?? null,
    };
};
/** Processed events need nothing; one that is being processed right now must not run twice. */
const canRetry = (e: any) => e.status !== 'PROCESSED' && !(e.status === 'PROCESSING' && Date.now() - +new Date(e.updatedAt) < STUCK_MS);
const summary = (e: any) => ({
    id: String(e._id), eventId: e.providerEventId, eventType: e.eventType, status: e.status, error: e.processingError ?? null,
    tries: e.retryCount ?? 0, receivedAt: e.receivedAt, processedAt: e.processedAt ?? null, canRetry: canRetry(e), ...refs(e),
});

export class WebhookEventsService {
    static async list(query: any) {
        const p = pageOf(query);
        const filter: any = {};
        const status = String(query.status || '').toUpperCase();
        if (STATUSES.includes(status)) filter.status = status;
        if (query.search) {
            const text = buildSearchRegex(String(query.search).slice(0, 100));
            filter.$or = [
                { providerEventId: text }, { eventType: text }, { 'payload.payload.payment.entity.id': text },
                { 'payload.payload.payment.entity.order_id': text }, { 'payload.payload.order.entity.id': text },
            ];
        }
        const [rows, total, failed, waiting, refused] = await Promise.all([
            PaymentWebhookEvent.find(filter).sort({ receivedAt: -1 }).skip(p.skip).limit(p.limit).lean(),
            PaymentWebhookEvent.countDocuments(filter),
            PaymentWebhookEvent.countDocuments({ status: 'FAILED' }),
            PaymentWebhookEvent.countDocuments({ status: { $in: ['RECEIVED', 'PROCESSING'] } }),
            PaymentWebhookRejection.recent(7),
        ]);
        return { ...paged(rows.map(summary), total, p), failed, waiting, refusedLast7Days: refused.count };
    }

    static async get(id: string) {
        const event: any = await PaymentWebhookEvent.findById(objectId(id, 'Payment event')).lean();
        if (!event) throw AppError.notFound('Payment event not found');
        const r = refs(event);
        const or = [r.attemptId && { attemptId: r.attemptId }, r.orderId && { providerOrderId: r.orderId }, r.paymentId && { providerPaymentId: r.paymentId }].filter(Boolean) as any[];
        const attempt: any = or.length ? await PaymentAttempt.findOne({ $or: or }).select('attemptId state companyId amount currency').lean() : null;
        const company: any = attempt ? await Company.findById(attempt.companyId).select('name').lean() : null;
        return {
            ...summary(event),
            payload: event.payload,
            payment: attempt ? { attemptId: attempt.attemptId, state: attempt.state, amount: attempt.amount / 100, currency: attempt.currency, companyName: company?.name ?? null } : null,
        };
    }

    /** Runs the event again now. Safe for payments that already succeeded: they are only counted once. */
    static async retry(id: string, actorId: string, worker = new PaymentWebhookWorker()) {
        const event = await PaymentWebhookEvent.findById(objectId(id, 'Payment event'));
        if (!event) throw AppError.notFound('Payment event not found');
        if (!canRetry(event)) throw AppError.conflict(event.status === 'PROCESSED' ? 'This event was already processed.' : 'This event is being processed right now.');
        const claimed = await PaymentWebhookEvent.findOneAndUpdate(
            { _id: event._id, status: event.status, updatedAt: event.updatedAt },
            { $set: { status: 'PROCESSING', retryCount: 0 } },
            { returnDocument: 'after' }
        );
        if (!claimed) throw AppError.conflict('This event is being processed right now.');
        await worker.processEvent(claimed);
        const after = await this.get(id);
        AuditLogService.log({
            action: AuditAction.PAYMENT_WEBHOOK_RETRIED, actorId, success: after.status === 'PROCESSED',
            description: `Payment event ${after.eventType} (${after.eventId}) tried again: ${after.status.toLowerCase()}`, metadata: { eventId: id },
        }).catch(() => {});
        return after;
    }
}
