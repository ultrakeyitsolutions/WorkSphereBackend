import crypto from 'crypto';
import { Types } from 'mongoose';
import { env } from '../../../config/env';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { Company } from '../../super-admin/companies/company.model';
import { Plan } from '../../super-admin/plans/plans.model';
import { Subscription } from '../../super-admin/subscriptions/subscription.model';
import { SubscriptionStatus, AutoPayMethod } from '../../super-admin/subscriptions/subscription.types';
import { graceMs } from '../../super-admin/subscriptions/subscription-status.util';
import { PaymentAttempt } from '../models/payment-attempt.model';
import { IPaymentAttemptDocument, PaymentAttemptState } from '../models/payment-attempt.types';
import { IPaymentGatewayAdapter } from '../providers/payment-gateway.interface';
import { PaymentOutboxService } from './payment-outbox.service';
import type { PaymentService } from './payment.service';

const DAY = 24 * 60 * 60 * 1000;
/** Razorpay announces a debit to the customer first and takes the money 25-36 hours later. */
const CHARGE_LEAD_MS = 3 * DAY;
const MANDATE_YEARS = 10;
const BATCH = 100;
/** A failed renewal is tried again after a day, so three tries fit between the first charge and the end of the grace period. */
const MAX_TRIES = 3;
const RETRY_AFTER_MS = DAY;

export const AUTOPAY_IN_FLIGHT = [
    PaymentAttemptState.INITIATED,
    PaymentAttemptState.PROCESSING,
    PaymentAttemptState.PENDING,
    PaymentAttemptState.UNKNOWN,
    PaymentAttemptState.RECONCILING,
];

/**
 * Automatic renewal with Razorpay Recurring Payments.
 *
 *  1. Checkout: the first payment also authorises a mandate, up to a maximum amount.
 *  2. After it succeeds, `enrol` saves the mandate on the subscription.
 *  3. The hourly billing job calls `chargeDue`: about 3 days before the period ends it asks Razorpay
 *     to charge the mandate. The webhook (or `reconcileInFlight`) confirms the payment, which renews
 *     the subscription exactly like a manual payment.
 *
 * One successful charge per period: the idempotency key is the subscription, the period end and the
 * try, and the attempt's _id is derived from it, so the database refuses a second one. Another try is
 * only made when Razorpay says every earlier one failed; an unknown outcome is looked up, never sent again.
 */
export class AutoPayService {
    static isAvailable(): boolean {
        return env.RAZORPAY_AUTOPAY_ENABLED;
    }

    /** Creates the Razorpay customer and the mandate terms for a checkout that turns automatic renewal on. */
    static async authorisation(provider: IPaymentGatewayAdapter, company: any, maxAmount: number, method: AutoPayMethod) {
        if (!provider.createCustomer) throw AppError.badRequest('Automatic renewal is not available with this payment provider.');
        const contact = String(company.companyPhone || '').replace(/[\s()-]/g, '');
        const customerId = await provider.createCustomer({
            name: String(company.name || 'Company').slice(0, 50),
            email: company.companyEmail || undefined,
            contact: /^\+?\d{8,14}$/.test(contact) ? contact : undefined,
            notes: { companyId: String(company._id) },
        });
        const expireAt = new Date();
        expireAt.setFullYear(expireAt.getFullYear() + MANDATE_YEARS);
        return { customerId, method, maxAmount, expireAt };
    }

    /** After a successful checkout: saves the new mandate, or drops an old one when another plan was bought without it. */
    static async onCheckoutPaid(provider: IPaymentGatewayAdapter, attempt: IPaymentAttemptDocument): Promise<void> {
        const companyId = attempt.companyId;
        if (!attempt.isAutoPay || !attempt.autoPayMandate) {
            await Subscription.updateOne(
                { companyId, 'autoPay.enabled': true, 'autoPay.planId': { $ne: attempt.planId } },
                { $set: { 'autoPay.enabled': false, 'autoPay.disabledAt': new Date(), 'autoPay.disabledReason': 'PLAN_CHANGED' } }
            );
            return;
        }
        const payment = await provider.fetchPayment(attempt.providerPaymentId!).catch(() => null);
        await Subscription.updateOne(
            { companyId },
            {
                $set: {
                    autoPay: {
                        enabled: true,
                        planId: attempt.planId,
                        method: attempt.autoPayMandate.method,
                        maxAmount: attempt.autoPayMandate.maxAmount,
                        customerId: attempt.autoPayMandate.customerId,
                        // May still be missing here; it is read from the payment again before the first charge.
                        tokenId: payment?.tokenId || null,
                        authPaymentId: attempt.providerPaymentId,
                        authorizedBy: attempt.actorId,
                        authorizedAt: new Date(),
                    },
                },
            }
        );
        this.audit(AuditAction.AUTOPAY_ENABLED, attempt.companyId, attempt.actorId, 'Automatic renewal turned on');
    }

    /** Turned off by the company. Only WorkSphere starts charges, so nothing is charged after this. */
    static async turnOff(provider: IPaymentGatewayAdapter, companyId: string, actorId: string): Promise<{ chargeInProgress: boolean }> {
        const sub = await Subscription.findOneAndUpdate(
            { companyId, 'autoPay.enabled': true },
            { $set: { 'autoPay.enabled': false, 'autoPay.disabledAt': new Date(), 'autoPay.disabledReason': 'COMPANY' } }
        );
        if (!sub) throw AppError.badRequest('Automatic renewal is already off.');
        const { customerId, tokenId, method } = sub.autoPay!;
        if (tokenId && method === 'upi') {
            // Also withdraws the mandate in the customer's UPI app. Razorpay has no such call for cards.
            await provider.cancelToken?.(customerId, tokenId).catch((err) =>
                console.error(`[AutoPay] could not cancel the mandate of company ${companyId}:`, err?.message)
            );
        }
        this.audit(AuditAction.AUTOPAY_CANCELLED, companyId, actorId, 'Automatic renewal turned off');
        return { chargeInProgress: Boolean(await this.chargeInProgress(companyId)) };
    }

    /** token.cancelled / token.rejected: the customer or the bank ended the mandate. */
    static async onMandateEnded(tokenId: string): Promise<void> {
        const sub = await Subscription.findOneAndUpdate(
            { 'autoPay.tokenId': tokenId, 'autoPay.enabled': true },
            { $set: { 'autoPay.enabled': false, 'autoPay.disabledAt': new Date(), 'autoPay.disabledReason': 'MANDATE_ENDED' } }
        );
        if (sub) this.audit(AuditAction.AUTOPAY_CANCELLED, sub.companyId, null, 'Automatic renewal ended by the customer or bank');
    }

    static chargeInProgress(companyId: string | Types.ObjectId) {
        return PaymentAttempt.exists({ companyId, kind: 'AUTOPAY_RENEWAL', state: { $in: AUTOPAY_IN_FLIGHT } });
    }

    /** Asks Razorpay for the final state of automatic charges, in case a webhook never arrived. */
    static async reconcileInFlight(payments: PaymentService): Promise<void> {
        const open = await PaymentAttempt.find({ kind: 'AUTOPAY_RENEWAL', state: { $in: AUTOPAY_IN_FLIGHT } }, 'attemptId').limit(BATCH).lean();
        for (const { attemptId } of open) {
            const attempt = await payments.reconcileAttempt(attemptId);
            if (attempt.state === PaymentAttemptState.FAILED) await this.notifyFailure(attempt);
        }
    }

    /** Starts the renewal charge of every subscription whose period ends soon. */
    static async chargeDue(payments: PaymentService, now = new Date()): Promise<number> {
        if (!this.isAvailable()) return 0;
        const subs = await Subscription.find({
            status: SubscriptionStatus.ACTIVE,
            'autoPay.enabled': true,
            currentPeriodEnd: {
                $gt: new Date(now.getTime() - graceMs()),
                $lte: new Date(now.getTime() + CHARGE_LEAD_MS),
            },
            cancelAtPeriodEnd: { $ne: true },
            scheduledCancelAt: null,
            // A different plan or a special price was not what the customer agreed to: they pay by hand.
            scheduledPlanId: null,
            isComplimentary: { $ne: true },
            pricingOverride: null,
        }).limit(BATCH);

        let started = 0;
        for (const sub of subs) {
            try {
                if (await this.charge(payments, sub, now)) started++;
            } catch (err: any) {
                console.error(`[AutoPay] renewal of company ${sub.companyId} not started, will retry:`, err?.message);
            }
        }
        return started;
    }

    private static async charge(payments: PaymentService, sub: any, now: Date): Promise<boolean> {
        const auto = sub.autoPay;
        if (String(auto.planId) !== String(sub.planId)) return false;

        const period = `autopay_${sub._id}_${new Date(sub.currentPeriodEnd).getTime()}`;
        const keys = Array.from({ length: MAX_TRIES }, (_, i) => (i ? `${period}_try${i + 1}` : period));
        const earlier = await PaymentAttempt.find({ companyId: sub.companyId, idempotencyKey: { $in: keys } });
        if (earlier.length && !(await this.mayRetry(payments.provider, earlier, now))) return false;
        const key = keys[earlier.length];

        const [company, plan]: any[] = await Promise.all([Company.findById(sub.companyId), Plan.findById(sub.planId)]);
        if (!company || company.status !== 'ACTIVE' || !plan || !plan.isActive || plan.isArchived) return false;

        const { provider } = payments;
        const amount = payments.priceInMinorUnits(company, plan);
        const currency = (plan.currency || 'INR').toUpperCase();
        if (amount <= 0 || currency !== 'INR' || !provider.chargeToken) return false;

        const auth = await provider.fetchPayment(auto.authPaymentId);
        const tokenId = auto.tokenId || auth.tokenId;
        if (!tokenId) throw new Error('Razorpay has not returned the mandate yet');
        if (!auto.tokenId) await Subscription.updateOne({ _id: sub._id }, { $set: { 'autoPay.tokenId': tokenId } });

        const billingCycle = plan.billingCycle || 'MONTHLY';
        const attempt = await PaymentAttempt.create({
            // Same period and try, same _id: a second server stops here even while other indexes are still being built.
            _id: new Types.ObjectId(crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)),
            attemptId: `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            kind: 'AUTOPAY_RENEWAL',
            companyId: sub.companyId,
            actorId: auto.authorizedBy,
            billingObligationId: period,
            subscriptionId: sub._id,
            planId: plan._id,
            billingCycle,
            billingPolicy: 'FULL_PRICE',
            isAutoPay: true,
            idempotencyKey: key,
            requestFingerprint: key,
            provider: provider.providerName as any,
            environment: provider.environment,
            amount,
            currency,
            planSnapshot: { name: plan.name, code: plan.code, price: plan.price, currency, billingCycle },
            state: PaymentAttemptState.INITIATED,
        });

        if (amount > auto.maxAmount) {
            await this.fail(attempt, 'MANDATE_LIMIT_EXCEEDED', 'The renewal price is higher than the amount approved for automatic renewal.');
            return false;
        }

        try {
            const order = await provider.createOrder({
                receipt: attempt.attemptId,
                amount,
                currency,
                autoCapture: true,
                notes: { companyId: String(sub.companyId), attemptId: attempt.attemptId },
            });
            attempt.providerOrderId = order.providerOrderId;
            attempt.providerStatus = order.status;
            attempt.state = PaymentAttemptState.PROCESSING;
            await attempt.save();
        } catch (err) {
            // Nothing was charged yet, so the next hourly run may simply try again.
            await PaymentAttempt.deleteOne({ _id: attempt._id });
            throw err;
        }

        try {
            const { providerPaymentId } = await provider.chargeToken({
                email: auth.email || company.companyEmail,
                contact: auth.contact || company.companyPhone,
                amount,
                currency,
                orderId: attempt.providerOrderId!,
                customerId: auto.customerId,
                tokenId,
                method: auto.method,
                description: `${plan.name} renewal`,
                notes: { attemptId: attempt.attemptId },
            });
            // Only these fields: the webhook may already have confirmed the payment.
            await PaymentAttempt.updateOne(
                { _id: attempt._id, state: PaymentAttemptState.PROCESSING },
                { $set: { state: PaymentAttemptState.PENDING, providerPaymentId } }
            );
        } catch (err: any) {
            if (err?.statusCode >= 400 && err.statusCode < 500) {
                await this.fail(attempt, err.errorCode || 'CHARGE_REFUSED', err.message);
                return false;
            }
            // Timeout or gateway error: it may have gone through, so it is looked up and never sent twice.
            await PaymentAttempt.updateOne(
                { _id: attempt._id, state: PaymentAttemptState.PROCESSING },
                { $set: { state: PaymentAttemptState.UNKNOWN, errorMessage: err?.message } }
            );
        }
        return true;
    }

    /** May this period be charged once more? Only when no earlier try took, or can still take, the money. */
    private static async mayRetry(provider: IPaymentGatewayAdapter, earlier: IPaymentAttemptDocument[], now: Date): Promise<boolean> {
        if (earlier.length >= MAX_TRIES) return false;
        for (const attempt of earlier) {
            // Asking again does not help when the price is above the approved amount.
            if (attempt.state !== PaymentAttemptState.FAILED || attempt.errorCode === 'MANDATE_LIMIT_EXCEEDED') return false;
            if (now.getTime() - new Date(attempt.updatedAt).getTime() < RETRY_AFTER_MS) return false;
        }
        for (const attempt of earlier) {
            const payments = attempt.providerOrderId ? await provider.fetchOrderPayments(attempt.providerOrderId) : [];
            if (attempt.providerPaymentId) payments.push(await provider.fetchPayment(attempt.providerPaymentId));
            if (payments.some((p) => p.status !== 'failed')) return false;
        }
        return true;
    }

    private static async fail(attempt: IPaymentAttemptDocument, code: string, message: string) {
        attempt.state = PaymentAttemptState.FAILED;
        attempt.errorCode = code;
        attempt.errorMessage = message;
        await attempt.save();
        await this.notifyFailure(attempt);
    }

    /** Same notice as any failed payment; the usual "plan ends" reminders tell the admin how to pay. */
    private static async notifyFailure(attempt: IPaymentAttemptDocument) {
        const amount = (attempt.amount / 100).toFixed(2);
        await PaymentOutboxService.enqueueJob({
            type: 'PAYMENT_NOTIFICATION',
            companyId: attempt.companyId,
            attemptId: attempt.attemptId,
            deduplicationKey: `notif_wh_failed_${attempt.attemptId}`,
            payload: {
                notificationType: 'PAYMENT_FAILED',
                companyId: attempt.companyId,
                actorId: attempt.actorId,
                metadata: {
                    paymentAttemptId: attempt.attemptId,
                    planName: attempt.planSnapshot?.name,
                    amount,
                    formattedAmount: amount,
                    currency: attempt.currency,
                    errorMessage: attempt.errorMessage,
                },
            },
        });
    }

    private static audit(action: AuditAction, companyId: unknown, actorId: unknown, description: string) {
        Promise.resolve(
            AuditLogService.log({ action, companyId: String(companyId), actorId: actorId ? String(actorId) : null, success: true, description })
        ).catch(() => {});
    }
}
