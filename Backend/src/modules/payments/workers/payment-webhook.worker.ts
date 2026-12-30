import { PaymentWebhookEvent } from '../models/payment-webhook-event.model';
import { PaymentAttempt } from '../models/payment-attempt.model';
import { OPEN_PAYMENT_STATES, PaymentAttemptState, SETTLED_PAYMENT_STATES } from '../models/payment-attempt.types';
import { PaymentService } from '../services/payment.service';
import { AutoPayService } from '../services/autopay.service';
import { PaymentOutboxService } from '../services/payment-outbox.service';
import { SuperAdminNotificationService } from '../../super-admin/notifications/super-admin-notification.service';

export class PaymentWebhookWorker {
    private paymentService: PaymentService;

    constructor(paymentService?: PaymentService) {
        this.paymentService = paymentService || new PaymentService();
    }

    /**
     * Process a single webhook event.
     */
    async processEvent(event: any): Promise<boolean> {
        event.status = 'PROCESSING';
        await event.save();

        try {
            const { eventType, payload } = event;

            if (eventType === 'token.cancelled' || eventType === 'token.rejected') {
                const tokenId = payload?.payload?.token?.entity?.id;
                if (tokenId) await AutoPayService.onMandateEnded(tokenId);
                event.status = 'PROCESSED';
                event.processedAt = new Date();
                event.processingError = null;
                await event.save();
                return true;
            }

            // Razorpay webhook payload format:
            // payload.payment?.entity or payload.order?.entity
            const paymentEntity = payload?.payload?.payment?.entity || payload?.payment?.entity;
            const orderEntity = payload?.payload?.order?.entity || payload?.order?.entity;

            const providerPaymentId = paymentEntity?.id;
            const providerOrderId = paymentEntity?.order_id || orderEntity?.id;
            const receipt = orderEntity?.receipt || paymentEntity?.notes?.attemptId;

            // Locate local payment attempt by order ID, receipt, or payment ID
            const query: any = { $or: [] };
            if (providerOrderId) query.$or.push({ providerOrderId });
            if (providerPaymentId) query.$or.push({ providerPaymentId });
            if (receipt) query.$or.push({ attemptId: receipt });

            if (query.$or.length === 0) {
                event.status = 'IGNORED';
                event.processingError = 'No identifiable order or payment reference in webhook payload';
                await event.save();
                return true;
            }

            const attempt = await PaymentAttempt.findOne(query);

            if (!attempt) {
                // If attempt is not yet created locally (out of order webhook), allow retry
                if (event.retryCount < 3) {
                    event.status = 'RECEIVED';
                    event.retryCount += 1;
                    event.processingError = 'No payment with this reference here yet';
                    await event.save();
                    return false;
                }
                event.status = 'IGNORED';
                event.processingError = 'Matching local payment attempt not found after retries';
                await event.save();
                return true;
            }

            switch (eventType) {
                case 'payment.captured':
                case 'order.paid': {
                    const webhookAmount = paymentEntity?.amount || orderEntity?.amount_paid;
                    if (typeof webhookAmount === 'number' && webhookAmount !== attempt.amount) {
                        event.status = 'FAILED';
                        event.processingError = `Webhook amount mismatch: expected ${attempt.amount} paise, received ${webhookAmount} paise`;
                        await event.save();
                        return true;
                    }

                    if (!SETTLED_PAYMENT_STATES.includes(attempt.state)) {
                        await this.paymentService.confirmPaymentSuccess(attempt, {
                            providerPaymentId: providerPaymentId || attempt.providerPaymentId || `pay_${Date.now()}`,
                            providerStatus: paymentEntity?.status || 'captured',
                            raw: paymentEntity || orderEntity,
                        });
                    }
                    break;
                }

                case 'payment.failed': {
                    const failure = {
                        state: PaymentAttemptState.FAILED,
                        providerPaymentId: providerPaymentId || attempt.providerPaymentId,
                        errorCode: paymentEntity?.error_code || 'PAYMENT_FAILED',
                        errorMessage: paymentEntity?.error_description || 'Payment was declined',
                        errorSource: paymentEntity?.error_source || null,
                        errorStep: paymentEntity?.error_step || null,
                        errorReason: paymentEntity?.error_reason || null,
                    };
                    // The customer pressed "cancel": not a problem to write to them about.
                    if (failure.errorReason === 'payment_cancelled' && attempt.kind !== 'AUTOPAY_RENEWAL') {
                        await PaymentAttempt.updateOne(
                            { _id: attempt._id, state: { $in: OPEN_PAYMENT_STATES } },
                            { $set: { state: PaymentAttemptState.CANCELLED, errorCode: 'CHECKOUT_CLOSED', errorMessage: 'The payment was cancelled' } }
                        );
                        break;
                    }
                    // Not when it is paid (this event can arrive after the one of a successful second try), and not when the
                    // customer cancelled: Razorpay reports the unfinished UPI payment as failed some minutes later.
                    const marked = await PaymentAttempt.updateOne(
                        { _id: attempt._id, state: { $nin: [...SETTLED_PAYMENT_STATES, PaymentAttemptState.CANCELLED] } },
                        { $set: failure }
                    );
                    if (marked.matchedCount > 0) {
                        Object.assign(attempt, failure);

                        console.warn(
                            `[PaymentWebhookWorker] Payment failed: attemptId=${attempt.attemptId}, orderId=${providerOrderId || attempt.providerOrderId}, paymentId=${providerPaymentId || attempt.providerPaymentId}, errorCode=${attempt.errorCode}, errorDesc=${attempt.errorMessage}, errorSource=${attempt.errorSource}, errorStep=${attempt.errorStep}, errorReason=${attempt.errorReason}`
                        );

                        await PaymentOutboxService.enqueueJob({
                            type: 'PAYMENT_NOTIFICATION',
                            companyId: attempt.companyId,
                            attemptId: attempt.attemptId,
                            deduplicationKey: `notif_wh_failed_${attempt.attemptId}`,
                            // Many customers pay on a second try; the message is dropped if they did.
                            delayMs: attempt.kind === 'AUTOPAY_RENEWAL' ? 0 : 10 * 60 * 1000,
                            payload: {
                                notificationType: 'PAYMENT_FAILED',
                                companyId: attempt.companyId,
                                actorId: attempt.actorId,
                                metadata: {
                                    paymentAttemptId: attempt.attemptId,
                                    planName: attempt.planSnapshot?.name,
                                    amount: (attempt.amount / 100).toFixed(2),
                                    formattedAmount: (attempt.amount / 100).toFixed(2),
                                    currency: attempt.currency,
                                    errorMessage: attempt.errorMessage,
                                    errorSource: attempt.errorSource,
                                    errorStep: attempt.errorStep,
                                    errorReason: attempt.errorReason,
                                },
                            },
                        });

                        // SuperAdmin notification for failed payment webhook
                        SuperAdminNotificationService.dispatch({
                            type: 'PAYMENT_FAILED',
                            companyId: String(attempt.companyId),
                            actorId: String(attempt.actorId),
                            eventId: `sa_wh_fail_${attempt.attemptId}`,
                            metadata: {
                                paymentAttemptId: attempt.attemptId,
                                amount: (attempt.amount / 100).toFixed(2),
                                currency: attempt.currency,
                                errorMessage: attempt.errorMessage,
                            },
                        }).catch(() => {});
                    }
                    break;
                }

                case 'refund.processed': {
                    const refundEntity = payload?.payload?.refund?.entity || payload?.refund?.entity;
                    attempt.state = PaymentAttemptState.REFUNDED;
                    if (refundEntity?.id) attempt.refundId = refundEntity.id;
                    if (refundEntity?.amount) attempt.refundAmount = refundEntity.amount;
                    attempt.refundedAt = new Date();
                    await attempt.save();

                    // Enqueue durable notification for refund
                    await PaymentOutboxService.enqueueJob({
                        type: 'PAYMENT_NOTIFICATION',
                        companyId: attempt.companyId,
                        attemptId: attempt.attemptId,
                        deduplicationKey: `notif_wh_refund_${attempt.attemptId}_${attempt.refundId || Date.now()}`,
                        payload: {
                            notificationType: 'PAYMENT_REFUNDED',
                            companyId: attempt.companyId,
                            actorId: attempt.actorId,
                            metadata: {
                                paymentAttemptId: attempt.attemptId,
                                amount: ((attempt.refundAmount || attempt.amount) / 100).toFixed(2),
                                formattedAmount: ((attempt.refundAmount || attempt.amount) / 100).toFixed(2),
                                currency: attempt.currency,
                                refundId: attempt.refundId,
                            },
                        },
                    });

                    // SuperAdmin notification for refund
                    SuperAdminNotificationService.dispatch({
                        type: 'REFUND_REQUESTED',
                        companyId: String(attempt.companyId),
                        actorId: String(attempt.actorId),
                        eventId: `sa_wh_refund_${attempt.attemptId}_${attempt.refundId || Date.now()}`,
                        metadata: {
                            paymentAttemptId: attempt.attemptId,
                            amount: ((attempt.refundAmount || attempt.amount) / 100).toFixed(2),
                            currency: attempt.currency,
                            refundId: attempt.refundId,
                        },
                    }).catch(() => {});
                    break;
                }

                default:
                    // Other events safely acknowledged
                    break;
            }

            event.status = 'PROCESSED';
            event.processedAt = new Date();
            event.processingError = null;
            await event.save();
            return true;
        } catch (err: any) {
            event.retryCount += 1;
            event.processingError = err.message || String(err);
            event.status = event.retryCount >= 5 ? 'FAILED' : 'RECEIVED';
            await event.save();

            // Dispatch SuperAdmin notification if webhook failed permanently
            if (event.status === 'FAILED') {
                SuperAdminNotificationService.dispatch({
                    type: 'RAZORPAY_WEBHOOK_FAILED',
                    eventId: `sa_wh_failed_${event._id}`,
                    priority: 'CRITICAL',
                    metadata: {
                        webhookEventId: String(event._id),
                        eventType: event.eventType,
                        errorMessage: event.processingError,
                        retryCount: event.retryCount,
                    },
                }).catch(() => {});
            }

            return false;
        }
    }

    /**
     * Batch process pending webhook events.
     */
    async processBatch(limit = 10): Promise<number> {
        const events = await PaymentWebhookEvent.find({
            status: 'RECEIVED',
        })
            .sort({ receivedAt: 1 })
            .limit(limit)
            .exec();

        let processed = 0;
        for (const evt of events) {
            const success = await this.processEvent(evt);
            if (success) processed++;
        }
        return processed;
    }
}
