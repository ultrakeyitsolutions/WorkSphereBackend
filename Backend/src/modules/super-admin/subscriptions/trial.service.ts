import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { SubscriptionEntitlementSyncService } from '../../../services/subscription-entitlement-sync.service';
import { Company } from '../companies/company.model';
import { Plan } from '../plans/plans.model';
import { SubscriptionEvent } from './subscription-event.model';
import { SubscriptionEventType } from './subscription-event.types';
import { Subscription } from './subscription.model';
import { SubscriptionService } from './subscription.service';
import { ISubscriptionDocument, SubscriptionStatus } from './subscription.types';

const DAY = 24 * 60 * 60 * 1000;
/** Longest a trial can last in total, extensions included. */
const MAX_TRIAL_DAYS = 365;

/** Free trials, managed by the platform team. Companies buy a plan during a trial from their Billing page. */
export class TrialService {
    static async start(companyId: string, planId: string, days: number, actorId: string): Promise<ISubscriptionDocument> {
        const company = await Company.findOne({ _id: companyId, status: { $ne: 'DELETED' } });
        if (!company) throw AppError.notFound('Company not found');
        const plan = await this.paidPlan(planId);

        const current = await Subscription.findOne({ companyId });
        if (current?.status === SubscriptionStatus.TRIALING && current.currentPeriodEnd > new Date()) {
            throw AppError.conflict('This company is already on a trial. Extend it instead.');
        }
        if (current && (await this.hasPlanInUse(current))) {
            throw AppError.conflict('This company has a running plan. A trial would replace it, so stop that plan first.');
        }

        const now = new Date();
        const fromPlanId = current?.planId;
        const fromStatus = current?.status;
        const sub = current || new Subscription({ companyId });
        sub.set({ planId: plan._id, status: SubscriptionStatus.TRIALING, startedAt: now, currentPeriodStart: now, currentPeriodEnd: new Date(+now + days * DAY) });
        this.clearOldTerms(sub);
        await sub.save();
        await Company.updateOne({ _id: companyId }, { $set: { subscriptionId: sub._id } });
        await this.record(sub, actorId, SubscriptionEventType.TRIAL_STARTED, AuditAction.TRIAL_STARTED, { fromPlanId, fromStatus, metadata: { days } });
        return sub;
    }

    static async extend(companyId: string, days: number, actorId: string): Promise<ISubscriptionDocument> {
        const sub = await this.trial(companyId);
        const from = sub.currentPeriodEnd;
        const to = new Date(Math.max(+from, Date.now()) + days * DAY);
        if (+to - +sub.startedAt > MAX_TRIAL_DAYS * DAY) throw AppError.badRequest(`A trial can last at most ${MAX_TRIAL_DAYS} days in total.`);
        sub.currentPeriodEnd = to;
        await sub.save();
        await this.record(sub, actorId, SubscriptionEventType.TRIAL_EXTENDED, AuditAction.TRIAL_EXTENDED, { metadata: { days, from, to } });
        return sub;
    }

    /** Ends it now, without the usual grace period. The company can still sign in and buy a plan. */
    static async end(companyId: string, actorId: string, reason?: string): Promise<ISubscriptionDocument> {
        const sub = await this.trial(companyId);
        sub.status = SubscriptionStatus.EXPIRED;
        sub.currentPeriodEnd = new Date();
        await sub.save();
        await this.record(sub, actorId, SubscriptionEventType.TRIAL_ENDED, AuditAction.TRIAL_ENDED, { fromStatus: SubscriptionStatus.TRIALING, metadata: { reason } });
        return sub;
    }

    /** Paid outside WorkSphere (bank transfer, contract): a full paid period starts now. No payment is recorded. */
    static async convert(companyId: string, actorId: string, input: { planId?: string; note: string }): Promise<ISubscriptionDocument> {
        const sub = await this.trial(companyId);
        const fromPlanId = sub.planId;
        const plan = await this.paidPlan(input.planId || String(sub.planId));
        const now = new Date();
        sub.set({
            planId: plan._id,
            status: SubscriptionStatus.ACTIVE,
            currentPeriodStart: now,
            currentPeriodEnd: SubscriptionService.calculatePeriodEnd(now, plan.billingCycle || 'MONTHLY'),
        });
        this.clearOldTerms(sub);
        await sub.save();
        await this.record(sub, actorId, SubscriptionEventType.TRIAL_CONVERTED, AuditAction.TRIAL_CONVERTED, {
            fromPlanId, fromStatus: SubscriptionStatus.TRIALING, metadata: { note: input.note },
        });
        return sub;
    }

    private static async trial(companyId: string): Promise<ISubscriptionDocument> {
        const sub = await Subscription.findOne({ companyId });
        if (sub?.status !== SubscriptionStatus.TRIALING) throw AppError.badRequest('This company is not on a trial.');
        return sub;
    }

    private static async paidPlan(planId: string): Promise<any> {
        const plan: any = await Plan.findById(planId);
        if (!plan || !plan.isActive || plan.isArchived) throw AppError.badRequest('This plan is not available.');
        if (!(plan.price > 0)) throw AppError.badRequest('Choose a paid plan: a free plan needs no trial.');
        return plan;
    }

    /** A paid, complimentary or paused plan whose time is not over. A free plan may be swapped for a trial. */
    private static async hasPlanInUse(sub: ISubscriptionDocument): Promise<boolean> {
        if (sub.status === SubscriptionStatus.PAUSED) return true;
        if (sub.status !== SubscriptionStatus.ACTIVE || sub.currentPeriodEnd <= new Date()) return false;
        if (sub.isComplimentary) return true;
        const plan: any = await Plan.findById(sub.planId).select('price').lean();
        return (plan?.price || 0) > 0;
    }

    /** Stops, discounts and pending changes belong to the plan that was replaced. */
    private static clearOldTerms(sub: ISubscriptionDocument) {
        SubscriptionService.clearScheduledChange(sub);
        sub.set({
            cancelAtPeriodEnd: false, scheduledCancelAt: null, scheduledCancelBy: null, cancelledAt: null, cancellationReason: undefined,
            pausedAt: null, resumeAt: null, isComplimentary: false, complimentaryReason: null, pricingOverride: null, signupBilling: null,
        });
    }

    private static async record(
        sub: ISubscriptionDocument,
        actorId: string,
        type: SubscriptionEventType,
        action: AuditAction,
        o: { fromPlanId?: Types.ObjectId; fromStatus?: SubscriptionStatus; metadata: Record<string, unknown> }
    ) {
        const metadata = { ...o.metadata, periodEnd: sub.currentPeriodEnd };
        await SubscriptionEvent.create({
            subscriptionId: sub._id, companyId: sub.companyId, type,
            fromPlanId: o.fromPlanId, toPlanId: sub.planId, fromStatus: o.fromStatus, toStatus: sub.status,
            effectiveAt: new Date(), performedBy: new Types.ObjectId(actorId), metadata,
        });
        // Every server and open session sees the new access now; also writes the audit entry.
        await SubscriptionEntitlementSyncService.sync({
            companyId: String(sub.companyId), fromPlanId: o.fromPlanId ? String(o.fromPlanId) : undefined, toPlanId: String(sub.planId),
            actorId, action, effectiveDate: new Date(), metadata,
        });
    }
}
