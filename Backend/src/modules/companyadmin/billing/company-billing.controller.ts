import { Response } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { PaymentService } from '../../payments/services/payment.service';
import { PaymentReconciliationWorker } from '../../payments/workers/payment-reconciliation.worker';
import { AutoPayService } from '../../payments/services/autopay.service';
import { getPaginationParams } from '../../super-admin/shared/pagination.util';
import { PlanUpgradeRequest } from '../../super-admin/subscriptions/plan-upgrade-request.model';
import { Plan } from '../../super-admin/plans/plans.model';
import { Notification } from '../../notifications/notification.model';
import { PaymentAttemptState } from '../../payments/models/payment-attempt.types';
import { PaymentOutboxService } from '../../payments/services/payment-outbox.service';
import { PlanChangeRequestService } from '../../super-admin/subscriptions/plan-change-request.service';
import { Types } from 'mongoose';
import { env } from '../../../config/env';
import { SubscriptionService } from '../../super-admin/subscriptions/subscription.service';

const paymentService = new PaymentService();

import { SignupBillingService } from '../../super-admin/signups/signup-billing.service';

export class CompanyBillingController {
    /** GET /access: the signup terms of the company, for the lock screen and the "days left" bar. */
    static getAccess = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        if (!companyId) throw AppError.badRequest('Organization context is required');
        return sendSuccess(res, 'Workspace access', await SignupBillingService.access(String(companyId)));
    });

    /**
     * GET /api/v1/company/billing/overview
     * Retrieves current subscription, plan features, renewal information, and available upgrades.
     */
    static getOverview = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        if (!companyId) {
            throw AppError.badRequest('Organization context is required');
        }

        const overview = await paymentService.getTenantBillingOverview(companyId);

        return sendSuccess(res, 'Organization billing overview retrieved successfully', overview);
    });

    /**
     * GET /api/v1/company/billing/payments
     * Retrieves tenant-isolated payment history for the authenticated company only.
     */
    static getPaymentHistory = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        if (!companyId) {
            throw AppError.badRequest('Organization context is required');
        }

        const pagination = getPaginationParams(req, 20, 100, 'createdAt', 'desc');

        const filters = {
            status: req.query.status as string,
            dateFrom: req.query.dateFrom ? new Date(req.query.dateFrom as string) : undefined,
            dateTo: req.query.dateTo ? new Date(req.query.dateTo as string) : undefined,
            search: req.query.search as string,
        };

        // Someone is looking at the list: finish what is due for this company now. The page asks again while a payment is open.
        void new PaymentReconciliationWorker(paymentService).reconcileBatch(5, String(companyId)).catch(() => {});
        const result = await paymentService.getTenantPaymentHistory(companyId, filters, pagination);

        return sendSuccess(res, 'Payment transaction history retrieved successfully', result);
    });

    /**
     * GET /api/v1/company/billing/invoices/:attemptId
     * Retrieves invoice/receipt details for a confirmed transaction belonging to the authenticated company.
     */
    static getInvoice = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        if (!companyId) {
            throw AppError.badRequest('Organization context is required');
        }

        const attemptId = String(req.params.attemptId);
        const invoice = await paymentService.getInvoiceData(attemptId, companyId, false);

        return sendSuccess(res, 'Invoice details retrieved successfully', invoice);
    });

    /**
     * POST /api/v1/company/billing/upgrade
     * Initiates a plan purchase or upgrade flow with server-side Razorpay order creation.
     */
    static initiateUpgrade = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;

        if (!companyId || !actorId) {
            throw AppError.badRequest('Authenticated user and company context required');
        }

        const idempotencyKey =
            (req.headers['idempotency-key'] as string) || req.body?.idempotencyKey;

        if (!idempotencyKey || !idempotencyKey.trim()) {
            throw AppError.badRequest(
                'Missing required idempotency key. Provide "Idempotency-Key" header or "idempotencyKey" body parameter.'
            );
        }

        const { planId, billingCycle, billingPolicy, isAutoPay, autoPayMethod, metadata, couponCode } = req.body;

        if (!planId) {
            throw AppError.badRequest('Target planId is required');
        }

        const normalizedPolicy =
            (billingPolicy === 'STANDARD' ? 'FULL_PRICE' : billingPolicy) || 'PRORATED';

        const result = await paymentService.createPaymentAttempt({
            companyId,
            actorId,
            planId,
            billingCycle,
            billingPolicy: normalizedPolicy as any,
            isAutoPay: Boolean(isAutoPay),
            autoPayMethod: autoPayMethod === 'upi' ? 'upi' : 'card',
            idempotencyKey: idempotencyKey.trim(),
            metadata,
            couponCode: typeof couponCode === 'string' ? couponCode : null,
        });

        const { attempt, isReplay, order } = result;

        if (attempt.state === PaymentAttemptState.UNKNOWN) {
            return res.status(200).json({
                success: true,
                code: 'PAYMENT_STATUS_PENDING',
                message: 'Payment status is currently being confirmed by the bank. Please do not submit again.',
                data: {
                    paymentAttemptId: attempt.attemptId,
                    status: 'UNKNOWN',
                    retryable: false,
                    billingObligationId: attempt.billingObligationId,
                },
            });
        }

        return sendSuccess(
            res,
            isReplay
                ? 'Existing payment attempt returned idempotently'
                : 'Payment checkout initiated successfully',
            {
                paymentAttemptId: attempt.attemptId,
                status: attempt.state,
                amount: attempt.amount,
                formattedAmount: (attempt.amount / 100).toFixed(2),
                currency: attempt.currency,
                coupon: attempt.coupon ? { code: attempt.coupon.code, discount: attempt.coupon.discount / 100 } : null,
                isAutoPay: attempt.isAutoPay,
                /** Passed to Razorpay Checkout so the customer approves the mandate. */
                autoPayMandate: attempt.isAutoPay ? attempt.autoPayMandate : null,
                billingPolicy: attempt.billingPolicy,
                billingObligationId: attempt.billingObligationId,
                provider: attempt.provider,
                providerOrderId: attempt.providerOrderId,
                keyId: env.RAZORPAY_KEY_ID,
                order: order
                    ? {
                          ...order,
                          orderId: order.orderId || attempt.providerOrderId,
                          providerOrderId: order.providerOrderId || attempt.providerOrderId,
                          keyId: env.RAZORPAY_KEY_ID,
                      }
                    : attempt.providerOrderId
                    ? {
                          orderId: attempt.providerOrderId,
                          providerOrderId: attempt.providerOrderId,
                          amount: attempt.amount,
                          currency: attempt.currency,
                          keyId: env.RAZORPAY_KEY_ID,
                      }
                    : undefined,
                retryable: attempt.state === PaymentAttemptState.FAILED || attempt.state === PaymentAttemptState.CANCELLED,
            },
            isReplay ? 200 : 201
        );
    });

    /** POST /company/billing/quote: what this plan costs now, with a coupon if one is given. Creates nothing. */
    static quote = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) throw AppError.badRequest('Organization context is required');
        const { planId, billingPolicy, couponCode } = req.body || {};
        if (!Types.ObjectId.isValid(String(planId))) throw AppError.badRequest('Choose a plan first.');
        const q = await paymentService.quote({
            companyId, actorId, planId: String(planId),
            billingPolicy: billingPolicy === 'FULL_PRICE' || billingPolicy === 'STANDARD' ? 'FULL_PRICE' : 'PRORATED',
            couponCode: typeof couponCode === 'string' ? couponCode : null,
        });
        return sendSuccess(res, 'Price', {
            price: q.price / 100, couponDiscount: q.couponDiscount / 100, credit: q.credit / 100, amount: q.amount / 100, currency: q.currency, couponCode: q.couponCode,
        });
    });

    /**
     * POST /api/v1/company/billing/upgrade-requests
     * Submits a formal upgrade or plan modification request for SuperAdmin review.
     */
    static requestUpgrade = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const requestedById = req.currentUser?.userId;

        if (!companyId || !requestedById) {
            throw AppError.badRequest('Organization context is required');
        }

        const { targetPlanId, billingCycle, message } = req.body;

        if (!targetPlanId) {
            throw AppError.badRequest('targetPlanId is required');
        }

        const targetPlan = await Plan.findById(targetPlanId);
        if (!targetPlan) {
            throw AppError.notFound('Target plan not found');
        }

        const upgradeRequest = await PlanUpgradeRequest.create({
            companyId: new Types.ObjectId(companyId),
            requestedById: new Types.ObjectId(requestedById),
            targetPlanId: new Types.ObjectId(targetPlanId),
            billingCycle: billingCycle || targetPlan.billingCycle,
            message: message ? String(message).trim() : undefined,
            status: 'PENDING',
        });

        // Enqueue durable notification
        await PaymentOutboxService.enqueueJob({
            type: 'PAYMENT_NOTIFICATION',
            companyId,
            deduplicationKey: `notif_upgrade_req_${upgradeRequest._id}`,
            payload: {
                notificationType: 'PLAN_UPGRADE_REQUESTED',
                companyId,
                actorId: requestedById,
                metadata: {
                    planName: targetPlan.name,
                    billingCycle: upgradeRequest.billingCycle,
                },
            },
        });

        return sendSuccess(
            res,
            'Plan upgrade request submitted successfully for administrative review',
            upgradeRequest,
            201
        );
    });

    /**
     * POST /api/v1/company/billing/plan-change-requests  { planId, reason }
     * Ask super admin to move to a cheaper plan now (the paid plan is still running). A reason is required.
     */
    static requestPlanChange = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) throw AppError.badRequest('Organization context is required');

        const { planId, reason } = req.body || {};
        if (!planId) throw AppError.badRequest('planId is required');

        const { request, plan } = await PlanChangeRequestService.requestDowngrade(companyId, actorId, String(planId), reason);
        return sendSuccess(
            res,
            `Your request to move to ${plan.name} was sent to the WorkSphere team. We'll let you know once it's reviewed.`,
            request,
            201
        );
    });

    /** DELETE /api/v1/company/billing/plan-change-requests/:requestId */
    static withdrawPlanChange = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) throw AppError.badRequest('Organization context is required');

        const request = await PlanChangeRequestService.withdraw(companyId, actorId, String(req.params.requestId));
        return sendSuccess(res, 'Request withdrawn', request);
    });

    /**
     * POST /api/v1/company/billing/schedule-change  { planId }
     * A cheaper plan while a paid plan is running: saved to start after it ends (paid then). Nothing is charged now.
     */
    static scheduleChange = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) {
            throw AppError.badRequest('Authenticated user and company context required');
        }
        const planId = req.body?.planId;
        if (!planId || !Types.ObjectId.isValid(planId)) {
            throw AppError.badRequest('Choose the plan to schedule');
        }

        const { subscription, plan } = await SubscriptionService.scheduleCompanyPlanChange(companyId, planId, actorId);
        const startsOn = new Date(subscription.currentPeriodEnd).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
        return sendSuccess(
            res,
            `${plan.name} is scheduled to start on ${startsOn}, after your current plan ends. You'll pay for it then.`,
            { scheduledPlanId: planId, scheduledPlanName: plan.name, startsAt: subscription.currentPeriodEnd, requiresPayment: true }
        );
    });

    /**
     * DELETE /api/v1/company/billing/schedule-change
     * Withdraws the company's scheduled plan change; the current plan simply continues.
     */
    static cancelScheduledChange = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) {
            throw AppError.badRequest('Authenticated user and company context required');
        }
        await SubscriptionService.cancelScheduledPlanChange(companyId, actorId, 'COMPANY');
        return sendSuccess(res, 'Scheduled plan change cancelled. Your current plan continues.', null);
    });

    /** DELETE /api/v1/company/billing/autopay — turn automatic renewal off. */
    static turnOffAutoPay = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        const actorId = req.currentUser?.userId;
        if (!companyId || !actorId) throw AppError.badRequest('Organization context is required');

        const { chargeInProgress } = await AutoPayService.turnOff(paymentService.provider, companyId, actorId);
        return sendSuccess(
            res,
            chargeInProgress
                ? 'Automatic renewal is off. The renewal payment already in progress may still go through.'
                : 'Automatic renewal is off. We\'ll remind you before your plan ends.',
            { chargeInProgress }
        );
    });

    /**
     * GET /api/v1/company/billing/notifications
     * Retrieves subscription and billing notifications for the company.
     */
    static getNotifications = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.currentUser?.companyId;
        if (!companyId) {
            throw AppError.badRequest('Organization context is required');
        }

        const notifications = await Notification.find({
            companyId: new Types.ObjectId(companyId),
            category: 'SUBSCRIPTION',
        })
            .sort({ createdAt: -1 })
            .limit(50)
            .lean();

        return sendSuccess(res, 'Billing notifications retrieved successfully', notifications);
    });
}
