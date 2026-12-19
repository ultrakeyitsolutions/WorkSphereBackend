import { Types } from 'mongoose';
import { PlanUpgradeRequest } from './plan-upgrade-request.model';
import { SubscriptionService } from './subscription.service';
import { SubscriptionEvent } from './subscription-event.model';
import { SubscriptionEventType } from './subscription-event.types';
import { Plan } from '../plans/plans.model';
import { Company } from '../companies/company.model';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';

const REASON_MIN = 10;
const REASON_MAX = 1000;

const lean = async (q: any) => (q && typeof q.lean === 'function' ? q.lean() : q);
const oid = (id: string | Types.ObjectId) => new Types.ObjectId(String(id));

/** Fire-and-forget side effects (notifications, audit) never fail the request. */
const background = (fn: () => Promise<unknown> | unknown) => {
    void Promise.resolve().then(fn).catch(() => {});
};

/**
 * A company on a paid plan may ask to move to a cheaper plan *now* instead of scheduling it.
 * It must give a reason. The request goes to super admin, who approves (now or at period end)
 * or declines it from the company's subscription modal. Every step lands in the subscription history.
 */
export class PlanChangeRequestService {
    /** Company: ask to downgrade before the current paid plan ends. */
    static async requestDowngrade(companyId: string, actorId: string, targetPlanId: string, rawReason: unknown) {
        const reason = String(rawReason ?? '').trim();
        if (reason.length < REASON_MIN) {
            throw AppError.badRequest(`Tell us why you need to downgrade now (at least ${REASON_MIN} characters).`);
        }
        if (reason.length > REASON_MAX) {
            throw AppError.badRequest(`Keep the reason under ${REASON_MAX} characters.`);
        }
        if (!Types.ObjectId.isValid(targetPlanId)) throw AppError.badRequest('Choose a valid plan.');

        const target: any = await lean(Plan.findById(targetPlanId));
        if (!target || !target.isActive || target.isArchived) throw AppError.badRequest('That plan is not available.');

        const running = await SubscriptionService.getRunningPaidPlan(companyId);
        if (!running) {
            throw AppError.badRequest('You have no running paid plan, so you can choose this plan and pay for it directly.');
        }
        const change = SubscriptionService.classifyPlanChange(running.plan, target);
        if (change === 'SAME') throw AppError.conflict(`You're already on ${target.name}.`);
        if (change === 'UPGRADE') throw AppError.badRequest(`${target.name} is an upgrade: pay now to switch.`);

        const pending: any = await lean(
            PlanUpgradeRequest.findOne({ companyId: oid(companyId), kind: 'DOWNGRADE', status: 'PENDING' })
        );
        if (pending) {
            throw AppError.conflict('You already have a downgrade request waiting for review. Withdraw it first to send a new one.');
        }

        await SubscriptionService.assertWithinPlanLimits(companyId, targetPlanId);

        const request = await PlanUpgradeRequest.create({
            companyId: oid(companyId),
            requestedById: oid(actorId),
            currentPlanId: running.plan._id,
            targetPlanId: oid(targetPlanId),
            billingCycle: target.billingCycle,
            message: reason,
            kind: 'DOWNGRADE',
            status: 'PENDING',
        });

        await SubscriptionEvent.create({
            subscriptionId: running.sub._id,
            companyId,
            type: SubscriptionEventType.PLAN_CHANGE_REQUESTED,
            fromPlanId: running.plan._id,
            toPlanId: oid(targetPlanId),
            fromStatus: running.sub.status,
            toStatus: running.sub.status,
            effectiveAt: new Date(),
            performedBy: actorId,
            metadata: { requestId: String(request._id), kind: 'DOWNGRADE', reason, source: 'COMPANY' },
        });

        background(async () => {
            const company: any = await lean(Company.findById(companyId));
            const { SuperAdminNotificationService } = await import('../notifications/super-admin-notification.service.js');
            await SuperAdminNotificationService.dispatch({
                type: 'PLAN_DOWNGRADE_REQUESTED',
                companyId,
                actorId,
                entityId: String(request._id),
                entityType: 'PlanUpgradeRequest',
                actionUrl: '/superadmin/pages/companies',
                eventId: `plan_downgrade_req_${request._id}`,
                metadata: {
                    companyName: company?.name || 'A company',
                    fromPlanName: running.plan.name,
                    planName: target.name,
                    reason: reason.length > 140 ? `${reason.slice(0, 137)}…` : reason,
                    bypassCooldown: true,
                },
            });
        });
        background(() =>
            AuditLogService.log({
                action: AuditAction.PLAN_UPGRADE_REQUESTED,
                actorId,
                companyId,
                metadata: { kind: 'DOWNGRADE', requestId: String(request._id), toPlanId: targetPlanId, reason },
            } as any)
        );

        return { request, plan: target };
    }

    /** Company: take back a pending request. */
    static async withdraw(companyId: string, actorId: string, requestId: string) {
        const request: any = await this.findPending(companyId, requestId);
        request.status = 'WITHDRAWN';
        request.reviewedAt = new Date();
        await request.save();
        await this.recordEvent(companyId, request, SubscriptionEventType.PLAN_CHANGE_REQUEST_WITHDRAWN, actorId, {});
        return request;
    }

    /** Requests for the company billing page: the pending one, and the latest decision for context. */
    static async getForCompany(companyId: string) {
        const q: any = PlanUpgradeRequest.find({ companyId: oid(companyId), kind: 'DOWNGRADE' })
            .sort({ createdAt: -1 })
            .limit(5)
            .populate('targetPlanId', 'name price billingCycle currency')
            .populate('currentPlanId', 'name price billingCycle currency')
            .populate('reviewedBy', 'name');
        const items: any[] = (await lean(q)) || [];
        return items;
    }

    /** Super admin: every plan request for one company (newest first). */
    static async listForCompany(companyId: string) {
        const q: any = PlanUpgradeRequest.find({ companyId: oid(companyId) })
            .sort({ createdAt: -1 })
            .limit(30)
            .populate('targetPlanId', 'name code price billingCycle currency')
            .populate('currentPlanId', 'name code price billingCycle currency')
            .populate('requestedById', 'name email')
            .populate('reviewedBy', 'name email');
        return ((await lean(q)) || []) as any[];
    }

    /**
     * Super admin: approve. `immediate` switches the plan now (new period starts today);
     * otherwise the plan is scheduled for the end of the current period at no charge.
     */
    static async approve(companyId: string, requestId: string, adminId: string, opts: { immediate?: boolean; note?: string }) {
        const request: any = await this.findPending(companyId, requestId);
        const immediate = opts.immediate !== false;
        const note = opts.note ? String(opts.note).trim().slice(0, REASON_MAX) : undefined;
        const reason = `Company request approved${note ? `: ${note}` : ''} (company reason: ${request.message || '—'})`;

        await SubscriptionService.changePlan(companyId, String(request.targetPlanId), adminId, immediate, reason);

        request.status = 'APPROVED';
        request.resolution = immediate ? 'IMMEDIATE' : 'SCHEDULED';
        request.reviewNote = note;
        request.reviewedBy = oid(adminId);
        request.reviewedAt = new Date();
        await request.save();

        await this.recordEvent(companyId, request, SubscriptionEventType.PLAN_CHANGE_REQUEST_APPROVED, adminId, {
            immediate,
            note,
        });

        const target: any = await lean(Plan.findById(request.targetPlanId));
        this.notifyCompany(companyId, request, adminId, 'PLAN_CHANGE_REQUEST_APPROVED', {
            planName: target?.name || 'the new plan',
            outcome: immediate ? 'It is active now.' : 'It starts when your current plan ends.',
            note: note || '',
        });
        return request;
    }

    /** Super admin: decline with a reason the company will see. */
    static async reject(companyId: string, requestId: string, adminId: string, rawNote: unknown) {
        const note = String(rawNote ?? '').trim();
        if (note.length < 3) throw AppError.badRequest('Add a short reason for the company.');
        const request: any = await this.findPending(companyId, requestId);

        request.status = 'REJECTED';
        request.rejectionReason = note.slice(0, REASON_MAX);
        request.reviewNote = request.rejectionReason;
        request.reviewedBy = oid(adminId);
        request.reviewedAt = new Date();
        await request.save();

        await this.recordEvent(companyId, request, SubscriptionEventType.PLAN_CHANGE_REQUEST_REJECTED, adminId, {
            note: request.rejectionReason,
        });

        const target: any = await lean(Plan.findById(request.targetPlanId));
        this.notifyCompany(companyId, request, adminId, 'PLAN_CHANGE_REQUEST_REJECTED', {
            planName: target?.name || 'the requested plan',
            note: request.rejectionReason,
        });
        return request;
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private static async findPending(companyId: string, requestId: string) {
        if (!Types.ObjectId.isValid(requestId)) throw AppError.notFound('Request not found.');
        const request: any = await PlanUpgradeRequest.findOne({ _id: oid(requestId), companyId: oid(companyId) });
        if (!request) throw AppError.notFound('Request not found.');
        if (request.status !== 'PENDING') {
            throw AppError.conflict(`This request was already ${String(request.status).toLowerCase()}.`);
        }
        return request;
    }

    private static async recordEvent(
        companyId: string,
        request: any,
        type: SubscriptionEventType,
        actorId: string,
        extra: Record<string, unknown>
    ) {
        const sub = await SubscriptionService.getActiveSubscriptionDocument(companyId);
        if (!sub) return;
        await SubscriptionEvent.create({
            subscriptionId: sub._id,
            companyId,
            type,
            fromPlanId: request.currentPlanId,
            toPlanId: request.targetPlanId,
            fromStatus: sub.status,
            toStatus: sub.status,
            effectiveAt: new Date(),
            performedBy: actorId,
            metadata: { requestId: String(request._id), kind: request.kind, reason: request.message, ...extra },
        });
    }

    private static notifyCompany(
        companyId: string,
        request: any,
        actorId: string,
        notificationType: string,
        metadata: Record<string, unknown>
    ) {
        background(async () => {
            const { PaymentOutboxService } = await import('../../payments/services/payment-outbox.service.js');
            await PaymentOutboxService.enqueueJob({
                type: 'PAYMENT_NOTIFICATION',
                companyId,
                deduplicationKey: `notif_${notificationType.toLowerCase()}_${request._id}`,
                payload: {
                    notificationType,
                    companyId,
                    actorId,
                    recipientIds: [String(request.requestedById)],
                    actionUrl: '/companyadmin/pages/billing',
                    metadata,
                },
            } as any);
        });
    }
}
