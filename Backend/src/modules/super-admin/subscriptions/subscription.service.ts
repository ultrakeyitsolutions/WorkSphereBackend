import { Types } from 'mongoose';
import { Subscription } from './subscription.model';
import { ISubscriptionDocument, SubscriptionStatus } from './subscription.types';
import { SubscriptionEvent } from './subscription-event.model';
import { SubscriptionEventType } from './subscription-event.types';
import { Plan } from '../plans/plans.model';
import { Company } from '../companies/company.model';
import { User } from '../../users/user.model';
import { Feature } from '../features/features.model';
import { PlanFeature } from '../plan-features/plan-features.model';
import { CompanyThemeEntitlementService } from '../../companyadmin/settings/company-theme-entitlement.service';
import { CompanyEmailEntitlementService } from '../../companyadmin/settings/company-email-entitlement.service';
import { EntitlementService } from '../../../services/entitlement.service';
import { SubscriptionEntitlementSyncService } from '../../../services/subscription-entitlement-sync.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { SubscriptionScheduledStopService } from './subscription-scheduled-stop.service';

export class SubscriptionService {
    /** Removes a pending plan change completely (plan + who/when/payment flags). */
    public static clearScheduledChange(sub: ISubscriptionDocument): void {
        sub.scheduledPlanId = undefined;
        sub.scheduledChangeSource = null;
        sub.scheduledChangeRequiresPayment = false;
        sub.scheduledChangeRequestedAt = null;
        sub.scheduledChangeRequestedBy = null;
    }

    /**
     * Direction of a plan change, by list price (same rule super admin plan changes use):
     * a cheaper plan is a downgrade, anything else that is a different plan is an upgrade.
     */
    public static classifyPlanChange(
        currentPlan: { _id: unknown; price?: number } | null | undefined,
        targetPlan: { _id: unknown; price?: number }
    ): 'SAME' | 'UPGRADE' | 'DOWNGRADE' {
        if (currentPlan && String(currentPlan._id) === String(targetPlan._id)) return 'SAME';
        return (targetPlan.price || 0) < (currentPlan?.price || 0) ? 'DOWNGRADE' : 'UPGRADE';
    }

    /**
     * The company's running *paid* plan: ACTIVE, not complimentary, priced above zero, period not over.
     * While one runs, a cheaper plan cannot be bought — it can only be scheduled for after it ends.
     */
    public static async getRunningPaidPlan(
        companyId: string
    ): Promise<{ sub: ISubscriptionDocument; plan: any } | null> {
        const sub = await this.getActiveSubscriptionDocument(companyId);
        if (
            !sub ||
            sub.status !== SubscriptionStatus.ACTIVE ||
            sub.isComplimentary ||
            !sub.currentPeriodEnd ||
            new Date(sub.currentPeriodEnd).getTime() <= Date.now()
        ) {
            return null;
        }
        const q: any = Plan.findById(sub.planId);
        const plan: any = q && typeof q.lean === 'function' ? await q.lean() : await q;
        if (!plan || !(plan.price > 0)) return null;
        return { sub, plan };
    }

    /** Blocks a downgrade the company has outgrown (active users above the target plan's limit). */
    public static async assertWithinPlanLimits(companyId: string, targetPlanId: string): Promise<void> {
        const maxUsersFeature = await Feature.findOne({ key: 'MAX_USERS' });
        if (!maxUsersFeature) return;
        const planLimit = await EntitlementService.withOverride(companyId, maxUsersFeature, await PlanFeature.findOne({ planId: targetPlanId, featureId: maxUsersFeature._id }));
        if (planLimit && planLimit.enabled && planLimit.limitType === 'LIMITED' && planLimit.value !== null) {
            const userCount = await User.countDocuments({ companyId: new Types.ObjectId(companyId), status: 'ACTIVE' });
            if (userCount > planLimit.value) {
                throw AppError.badRequest(
                    `This plan allows ${planLimit.value} active users and your company has ${userCount}. Deactivate some users first, then schedule the change.`
                );
            }
        }
    }

    /**
     * Company admin picks a cheaper plan while a paid plan is still running.
     * Nothing is charged and nothing changes now: the plan is saved as "scheduled", shown to the company
     * and to super admin, and the company pays for it when the current plan ends (payment activates it).
     */
    public static async scheduleCompanyPlanChange(
        companyId: string,
        targetPlanId: string,
        actorId: string
    ): Promise<{ subscription: ISubscriptionDocument; plan: any }> {
        const targetPlan = await Plan.findById(targetPlanId);
        if (!targetPlan || !targetPlan.isActive || targetPlan.isArchived) {
            throw AppError.badRequest('This plan is not available.');
        }

        const running = await this.getRunningPaidPlan(companyId);
        if (!running) {
            throw AppError.badRequest('Your current plan is not running, so there is nothing to wait for: choose this plan and pay to start it now.');
        }
        const { sub, plan: currentPlan } = running;

        const direction = this.classifyPlanChange(currentPlan, targetPlan);
        if (direction === 'SAME') throw AppError.conflict(`You are already on ${targetPlan.name}.`);
        if (direction === 'UPGRADE') {
            throw AppError.badRequest(`${targetPlan.name} costs more than ${currentPlan.name}, so it is an upgrade: pay now to switch immediately.`);
        }

        // Already scheduled: nothing to do (double click / retry).
        if (sub.scheduledPlanId && String(sub.scheduledPlanId) === String(targetPlan._id) && sub.scheduledChangeSource === 'COMPANY') {
            return { subscription: sub, plan: targetPlan };
        }

        await this.assertWithinPlanLimits(companyId, targetPlanId);

        const replaced = sub.scheduledPlanId;
        sub.scheduledPlanId = new Types.ObjectId(targetPlanId);
        sub.scheduledChangeSource = 'COMPANY';
        sub.scheduledChangeRequiresPayment = true;
        sub.scheduledChangeRequestedAt = new Date();
        sub.scheduledChangeRequestedBy = new Types.ObjectId(actorId);
        await sub.save();
        await this.updateCompanySubscriptionId(companyId, sub._id);

        const effectiveAt = new Date(sub.currentPeriodEnd);
        await SubscriptionEvent.create({
            subscriptionId: sub._id,
            companyId,
            type: SubscriptionEventType.PLAN_DOWNGRADED,
            fromPlanId: sub.planId,
            toPlanId: targetPlan._id,
            fromStatus: sub.status,
            toStatus: sub.status,
            effectiveAt,
            performedBy: actorId,
            metadata: {
                immediate: false,
                scheduled: true,
                source: 'COMPANY',
                requiresPayment: true,
                replacedScheduledPlanId: replaced ? String(replaced) : undefined,
                message: `Company scheduled ${targetPlan.name} to start after ${currentPlan.name} ends; paid when it starts.`,
            },
        });

        void Promise.resolve()
            .then(() => AuditLogService.log({
            action: AuditAction.SUBSCRIPTION_DOWNGRADED,
            actorId,
            companyId,
            success: true,
            description: `Scheduled downgrade from ${currentPlan.name} to ${targetPlan.name}, starting ${effectiveAt.toISOString().slice(0, 10)} (payment due then)`,
            metadata: { scheduled: true, fromPlanId: String(sub.planId), toPlanId: targetPlanId, effectiveAt, requiresPayment: true },
        }))
            .catch(() => {});

        return { subscription: sub, plan: targetPlan };
    }

    /** Withdraws a scheduled plan change before it starts. A company can only withdraw its own. */
    public static async cancelScheduledPlanChange(
        companyId: string,
        actorId: string,
        by: 'COMPANY' | 'SUPER_ADMIN'
    ): Promise<ISubscriptionDocument | null> {
        const sub = await this.getActiveSubscriptionDocument(companyId);
        if (!sub || !sub.scheduledPlanId) return sub;
        if (by === 'COMPANY' && sub.scheduledChangeSource !== 'COMPANY') {
            throw AppError.forbidden('This plan change was scheduled by the WorkSphere team. Contact support to change it.');
        }

        const scheduledPlanId = sub.scheduledPlanId;
        this.clearScheduledChange(sub);
        await sub.save();

        await SubscriptionEvent.create({
            subscriptionId: sub._id,
            companyId,
            type: SubscriptionEventType.SCHEDULED_CHANGE_CANCELLED,
            fromPlanId: sub.planId,
            toPlanId: scheduledPlanId,
            fromStatus: sub.status,
            toStatus: sub.status,
            effectiveAt: new Date(),
            performedBy: actorId,
            metadata: { source: by },
        });

        void Promise.resolve()
            .then(() => AuditLogService.log({
            action: AuditAction.SUBSCRIPTION_DOWNGRADED,
            actorId,
            companyId,
            success: true,
            description: 'Scheduled plan change cancelled',
            metadata: { cancelledScheduledPlanId: String(scheduledPlanId), by },
        }))
            .catch(() => {});

        return sub;
    }

    /**
     * Invalidate all subscription and entitlement caches for a company.
     */
    private static invalidateCompanyEntitlementCaches(companyId: string): void {
        CompanyThemeEntitlementService.invalidateCache(companyId);
        CompanyEmailEntitlementService.invalidateCache(companyId);
        EntitlementService.invalidateCache(companyId);
    }

    /**
     * Calculates period end date from a start date and plan billing cycle.
     * Accurately supports yearly plans, annual aliases, and leap years.
     */
    public static calculatePeriodEnd(startDate: Date, billingCycle: string, durationDays?: number): Date {
        const endDate = new Date(startDate);
        if (durationDays && durationDays > 0) {
            endDate.setDate(endDate.getDate() + durationDays);
            return endDate;
        }

        const cycle = (billingCycle || '').toString().trim().toUpperCase();
        if (cycle === 'YEARLY' || cycle === 'ANNUAL' || cycle === '1_YEAR') {
            const startYear = endDate.getFullYear();
            const startMonth = endDate.getMonth();
            const startDay = endDate.getDate();
            endDate.setFullYear(startYear + 1);
            // Leap year safety: if Feb 29 rolled over to March 1, clamp to Feb 28
            if (startMonth === 1 && startDay === 29 && endDate.getMonth() !== 1) {
                endDate.setDate(0);
            }
        } else if (cycle === 'SEMI_ANNUAL' || cycle === '6_MONTHS') {
            endDate.setMonth(endDate.getMonth() + 6);
        } else if (cycle === 'QUARTERLY' || cycle === '3_MONTHS') {
            endDate.setMonth(endDate.getMonth() + 3);
        } else {
            endDate.setMonth(endDate.getMonth() + 1);
        }
        return endDate;
    }

    /**
     * Authoritative centralized helper to resolve the single active subscription document
     * for a given company.
     * 1. Prioritizes Company.subscriptionId if valid and active.
     * 2. Finds latest active/trialing/paused/past_due subscription.
     * 3. Falls back to latest subscription document.
     * 4. Synchronizes Company.subscriptionId if desynchronized.
     */
    private static async updateCompanySubscriptionId(companyId: any, subscriptionId: any): Promise<void> {
        try {
            if (Company && typeof (Company as any).updateOne === 'function') {
                await (Company as any).updateOne({ _id: companyId }, { $set: { subscriptionId } });
            }
        } catch {
            // ignore mock or non-fatal update error
        }
    }

    public static async getActiveSubscriptionDocument(
        companyId: string | Types.ObjectId
    ): Promise<ISubscriptionDocument | null> {
        if (!companyId || !Types.ObjectId.isValid(companyId)) return null;
        const cId = new Types.ObjectId(companyId);
        const query: any = Company.findById(cId);
        const company = query && typeof query.select === 'function' ? await query.select('subscriptionId') : await query;

        let sub: any = null;
        if (company?.subscriptionId) {
            sub = await Subscription.findOne({
                _id: new Types.ObjectId(company.subscriptionId as any),
                status: {
                    $in: [
                        SubscriptionStatus.ACTIVE,
                        SubscriptionStatus.TRIALING,
                        SubscriptionStatus.PAUSED,
                        SubscriptionStatus.PAST_DUE,
                    ],
                },
            });
        }

        if (!sub) {
            const q1: any = Subscription.findOne({
                companyId: cId,
                status: {
                    $in: [
                        SubscriptionStatus.ACTIVE,
                        SubscriptionStatus.TRIALING,
                        SubscriptionStatus.PAUSED,
                        SubscriptionStatus.PAST_DUE,
                    ],
                },
            });
            sub = q1 && typeof q1.sort === 'function' ? await q1.sort({ currentPeriodEnd: -1, createdAt: -1 }) : await q1;
        }

        if (!sub) {
            const q2: any = Subscription.findOne({
                companyId: cId,
            });
            sub = q2 && typeof q2.sort === 'function' ? await q2.sort({ createdAt: -1 }) : await q2;
        }

        if (sub && company && (!company.subscriptionId || String(company.subscriptionId) !== String(sub._id))) {
            await this.updateCompanySubscriptionId(cId, sub._id);
        }

        return (sub as ISubscriptionDocument) || null;
    }

    /**
     * Create a new subscription for a company.
     */
    static async createSubscription(
        companyId: string,
        planId: string,
        adminId: string,
        opts?: { periodStart?: Date; durationDays?: number }
    ): Promise<ISubscriptionDocument> {
        const company = await Company.findById(companyId);
        if (!company) throw AppError.notFound('Company not found');

        const plan = await Plan.findById(planId);
        if (!plan) throw AppError.notFound('Plan not found');
        if (!plan.isActive || plan.isArchived) throw AppError.badRequest('Cannot subscribe to inactive plan');

        const existingSub = await this.getActiveSubscriptionDocument(companyId);
        if (
            existingSub &&
            [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING, SubscriptionStatus.PAUSED].includes(
                existingSub.status as any
            )
        ) {
            throw AppError.conflict('Company already has an active subscription');
        }

        const now = opts?.periodStart || new Date();
        const endDate = this.calculatePeriodEnd(now, plan.billingCycle || 'MONTHLY', opts?.durationDays);

        // companyId is unique: a lapsed (past-due / cancelled / expired) record is
        // reused instead of inserting a second one, which would fail.
        const lapsed = await Subscription.findOne({ companyId });
        let subscription: ISubscriptionDocument;
        if (lapsed) {
            lapsed.planId = planId as any;
            lapsed.status = SubscriptionStatus.ACTIVE;
            lapsed.startedAt = now;
            lapsed.currentPeriodStart = now;
            lapsed.currentPeriodEnd = endDate;
            lapsed.cancelAtPeriodEnd = false;
            SubscriptionService.clearScheduledChange(lapsed);
            lapsed.isComplimentary = false;
            lapsed.pricingOverride = null;
            subscription = await lapsed.save();
        } else {
            subscription = await Subscription.create({
                companyId,
                planId,
                status: SubscriptionStatus.ACTIVE,
                startedAt: now,
                currentPeriodStart: now,
                currentPeriodEnd: endDate,
                cancelAtPeriodEnd: false,
            });
        }

        await this.updateCompanySubscriptionId(companyId, subscription._id);

        await SubscriptionEvent.create({
            subscriptionId: subscription._id,
            companyId,
            type: SubscriptionEventType.SUBSCRIPTION_CREATED,
            toPlanId: planId,
            toStatus: SubscriptionStatus.ACTIVE,
            effectiveAt: now,
            performedBy: adminId,
            metadata: { message: 'Initial subscription creation' },
        });

        await SubscriptionEntitlementSyncService.sync({
            companyId,
            toPlanId: planId,
            actorId: adminId,
            action: AuditAction.SUBSCRIPTION_CREATED,
            effectiveDate: now,
            metadata: { billingCycle: plan.billingCycle, periodEnd: endDate },
        });

        return subscription;
    }

    /**
     * SuperAdmin grant of a complimentary subscription plan.
     * Never fabricates payment records or routes through payment gateways.
     */
    static async grantComplimentaryPlan(
        companyId: string,
        targetPlanId: string,
        adminId: string,
        opts?: { reason?: string; durationDays?: number; periodEnd?: Date }
    ): Promise<ISubscriptionDocument> {
        const company = await Company.findById(companyId);
        if (!company) throw AppError.notFound('Company not found');

        const targetPlan = await Plan.findById(targetPlanId);
        if (!targetPlan) throw AppError.notFound('Target plan not found');
        if (!targetPlan.isActive || targetPlan.isArchived) throw AppError.badRequest('Target plan is not active');

        const now = new Date();
        const endDate = opts?.periodEnd
            ? new Date(opts.periodEnd)
            : this.calculatePeriodEnd(now, targetPlan.billingCycle || 'YEARLY', opts?.durationDays || 365);

        let activeSub = await this.getActiveSubscriptionDocument(companyId);
        const prevPlanId = activeSub?.planId ? String(activeSub.planId) : null;

        if (!activeSub) {
            activeSub = await Subscription.create({
                companyId: new Types.ObjectId(companyId),
                planId: new Types.ObjectId(targetPlanId),
                status: SubscriptionStatus.ACTIVE,
                startedAt: now,
                currentPeriodStart: now,
                currentPeriodEnd: endDate,
                cancelAtPeriodEnd: false,
                isComplimentary: true,
                complimentaryReason: opts?.reason || 'Complimentary plan granted by SuperAdmin',
                complimentaryGrantedBy: new Types.ObjectId(adminId),
                complimentaryGrantedAt: now,
                pricingOverride: 0,
            });
        } else {
            activeSub.planId = new Types.ObjectId(targetPlanId);
            activeSub.status = SubscriptionStatus.ACTIVE;
            activeSub.currentPeriodStart = now;
            activeSub.currentPeriodEnd = endDate;
            activeSub.cancelAtPeriodEnd = false;
            SubscriptionService.clearScheduledChange(activeSub);
            activeSub.isComplimentary = true;
            activeSub.complimentaryReason = opts?.reason || 'Complimentary plan granted by SuperAdmin';
            activeSub.complimentaryGrantedBy = new Types.ObjectId(adminId);
            activeSub.complimentaryGrantedAt = now;
            activeSub.pricingOverride = 0;
            await activeSub.save();
        }

        await this.updateCompanySubscriptionId(companyId, activeSub._id);

        await SubscriptionEvent.create({
            subscriptionId: activeSub._id,
            companyId,
            type: SubscriptionEventType.COMPLIMENTARY_PLAN_GRANTED,
            fromPlanId: prevPlanId ? new Types.ObjectId(prevPlanId) : undefined,
            toPlanId: new Types.ObjectId(targetPlanId),
            fromStatus: activeSub.status,
            toStatus: SubscriptionStatus.ACTIVE,
            effectiveAt: now,
            performedBy: adminId,
            metadata: {
                reason: opts?.reason || 'Complimentary plan granted by SuperAdmin',
                durationDays: opts?.durationDays,
                periodEnd: endDate,
            },
        });

        await SubscriptionEntitlementSyncService.sync({
            companyId,
            fromPlanId: prevPlanId,
            toPlanId: targetPlanId,
            actorId: adminId,
            action: AuditAction.COMPLIMENTARY_PLAN_GRANTED,
            isComplimentary: true,
            reason: opts?.reason || 'Complimentary plan granted by SuperAdmin',
            effectiveDate: now,
            metadata: { durationDays: opts?.durationDays, periodEnd: endDate },
        });

        return activeSub;
    }

    /**
     * Upgrade or downgrade a plan (immediate activation or scheduled for next billing cycle).
     * SuperAdmin or Company Admin (via payment confirmation) calls this to change plans.
     *
     * @param companyId - Company ID
     * @param targetPlanId - Target plan ID
     * @param adminId - Admin user ID performing the change
     * @param immediate - If true, apply immediately; otherwise schedule for next cycle
     * @param reason - Optional reason for the change
     * @param pricingOverride - Optional custom pricing override (SuperAdmin only). If not provided,
     *   any existing pricingOverride is cleared unless the plan is complimentary.
     */
    static async changePlan(
        companyId: string,
        targetPlanId: string,
        adminId: string,
        immediate: boolean = true,
        reason?: string,
        pricingOverride?: number | null
    ) {
        const targetPlan = await Plan.findById(targetPlanId);
        if (!targetPlan) throw AppError.notFound('Target plan not found');
        if (!targetPlan.isActive || targetPlan.isArchived) throw AppError.badRequest('Target plan is not active');

        const activeSub = await this.getActiveSubscriptionDocument(companyId);

        // If no existing active/trialing/paused subscription, create one immediately
        if (!activeSub) {
            return await this.createSubscription(companyId, targetPlanId, adminId);
        }

        if (activeSub.planId.toString() === targetPlanId.toString() && !activeSub.scheduledPlanId) {
            throw AppError.conflict('Company is already on this plan');
        }

        const currentPlan = await Plan.findById(activeSub.planId);

        // Define if it is upgrade or downgrade based on prices
        const isUpgrade = (targetPlan.price || 0) > (currentPlan?.price || 0);

        if (!isUpgrade) {
            // Downgrade guard: ensure current active usage is within target plan limits
            const userCount = await User.countDocuments({ companyId: new Types.ObjectId(companyId), status: 'ACTIVE' });

            // Look up the target plan limits
            const maxUsersFeature = await Feature.findOne({ key: 'MAX_USERS' });
            if (maxUsersFeature) {
                const planLimit = await EntitlementService.withOverride(
                    companyId,
                    maxUsersFeature,
                    await PlanFeature.findOne({ planId: targetPlanId, featureId: maxUsersFeature._id })
                );

                if (planLimit && planLimit.enabled && planLimit.limitType === 'LIMITED' && planLimit.value !== null) {
                    if (userCount > planLimit.value) {
                        throw AppError.badRequest(`Downgrade blocked — current user count (${userCount}) exceeds the target plan limit of ${planLimit.value}.`);
                    }
                }
            }
        }

        if (immediate) {
            const previousPlanId = activeSub.planId;
            activeSub.planId = new Types.ObjectId(targetPlanId);
            activeSub.status = SubscriptionStatus.ACTIVE;
            SubscriptionService.clearScheduledChange(activeSub);

            // Reset pricingOverride unless explicitly provided (SuperAdmin custom pricing)
            // or the plan is complimentary
            if (pricingOverride !== undefined) {
                activeSub.pricingOverride = pricingOverride;
            } else if (!activeSub.isComplimentary) {
                activeSub.pricingOverride = null;
            }

            const now = new Date();
            activeSub.currentPeriodStart = now;
            activeSub.currentPeriodEnd = this.calculatePeriodEnd(now, targetPlan.billingCycle || 'MONTHLY');
            activeSub.cancelAtPeriodEnd = false;

            await activeSub.save();
            await this.updateCompanySubscriptionId(companyId, activeSub._id);

            await SubscriptionEvent.create({
                subscriptionId: activeSub._id,
                companyId,
                type: isUpgrade ? SubscriptionEventType.PLAN_UPGRADED : SubscriptionEventType.PLAN_DOWNGRADED,
                fromPlanId: previousPlanId,
                toPlanId: targetPlanId,
                fromStatus: activeSub.status,
                toStatus: SubscriptionStatus.ACTIVE,
                effectiveAt: new Date(),
                performedBy: adminId,
                metadata: { immediate: true, reason },
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                fromPlanId: previousPlanId,
                toPlanId: targetPlanId,
                actorId: adminId,
                action: isUpgrade ? AuditAction.SUBSCRIPTION_UPGRADED : AuditAction.SUBSCRIPTION_DOWNGRADED,
                reason,
                effectiveDate: new Date(),
                metadata: { immediate: true },
            });

            return activeSub;
        } else {
            // Next cycle change
            activeSub.scheduledPlanId = new Types.ObjectId(targetPlanId);
            activeSub.scheduledChangeSource = 'SUPER_ADMIN';
            activeSub.scheduledChangeRequiresPayment = false;
            activeSub.scheduledChangeRequestedAt = new Date();
            activeSub.scheduledChangeRequestedBy = Types.ObjectId.isValid(adminId) ? new Types.ObjectId(adminId) : null;
            await activeSub.save();
            await this.updateCompanySubscriptionId(companyId, activeSub._id);

            await SubscriptionEvent.create({
                subscriptionId: activeSub._id,
                companyId,
                type: isUpgrade ? SubscriptionEventType.PLAN_UPGRADED : SubscriptionEventType.PLAN_DOWNGRADED,
                fromPlanId: activeSub.planId,
                toPlanId: targetPlanId,
                fromStatus: activeSub.status,
                toStatus: activeSub.status,
                effectiveAt: activeSub.currentPeriodEnd,
                performedBy: adminId,
                metadata: { immediate: false, reason, message: 'Plan change scheduled for next billing cycle' },
            });

            // Only record it: entitlements change when the plan actually switches (reconcileScheduledSubscription).
            // Syncing here revoked the lost features immediately, on the day the change was scheduled.
            void Promise.resolve()
            .then(() => AuditLogService.log({
                action: isUpgrade ? AuditAction.SUBSCRIPTION_UPGRADED : AuditAction.SUBSCRIPTION_DOWNGRADED,
                actorId: adminId,
                companyId,
                success: true,
                description: `Plan change to ${targetPlan.name} scheduled for ${new Date(activeSub.currentPeriodEnd).toISOString().slice(0, 10)}`,
                metadata: { immediate: false, scheduled: true, effectiveAt: activeSub.currentPeriodEnd, reason },
            }))
            .catch(() => {});

            return activeSub;
        }
    }

    /**
     * SuperAdmin direct plan assignment.
     * Assigns a plan to a company immediately, with optional custom pricing.
     * This is the authoritative method for SuperAdmin-driven plan changes.
     * It does NOT create payment records or route through payment gateways -
     * it directly updates the subscription record and invalidates all caches.
     */
    static async assignPlan(
        companyId: string,
        targetPlanId: string,
        adminId: string,
        opts?: {
            immediate?: boolean;
            reason?: string;
            pricingOverride?: number | null;
            isComplimentary?: boolean;
            complimentaryReason?: string;
            periodEnd?: Date;
        }
    ): Promise<ISubscriptionDocument> {
        const targetPlan = await Plan.findById(targetPlanId);
        if (!targetPlan) throw AppError.notFound('Target plan not found');
        if (!targetPlan.isActive || targetPlan.isArchived) throw AppError.badRequest('Target plan is not active');

        const now = new Date();
        const company = await Company.findById(companyId);
        if (!company) throw AppError.notFound('Company not found');

        const activeSub = await this.getActiveSubscriptionDocument(companyId);

        const isComplimentary = opts?.isComplimentary === true;
        const isUpgrade = targetPlan.price > 0 && (!activeSub || (targetPlan.price || 0) > (activeSub?.planId ? (await Plan.findById(activeSub.planId))?.price || 0 : 0));

        const endDate = opts?.periodEnd
            ? new Date(opts.periodEnd)
            : this.calculatePeriodEnd(now, targetPlan.billingCycle || 'MONTHLY');

        let previousPlanId: Types.ObjectId | null = null;

        if (!activeSub) {
            // No existing subscription - create new one
            const subscription = await Subscription.create({
                companyId: new Types.ObjectId(companyId),
                planId: new Types.ObjectId(targetPlanId),
                status: SubscriptionStatus.ACTIVE,
                startedAt: now,
                currentPeriodStart: now,
                currentPeriodEnd: endDate,
                cancelAtPeriodEnd: false,
                isComplimentary,
                complimentaryReason: opts?.reason || (isComplimentary ? 'Complimentary plan granted by SuperAdmin' : undefined),
                complimentaryGrantedBy: isComplimentary ? new Types.ObjectId(adminId) : undefined,
                complimentaryGrantedAt: isComplimentary ? new Date() : undefined,
                pricingOverride: isComplimentary ? 0 : (opts?.pricingOverride ?? null),
            });

            await this.updateCompanySubscriptionId(companyId, subscription._id);

            await SubscriptionEvent.create({
                subscriptionId: subscription._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_CREATED,
                toPlanId: new Types.ObjectId(targetPlanId),
                toStatus: SubscriptionStatus.ACTIVE,
                effectiveAt: now,
                performedBy: adminId,
                metadata: {
                    message: 'SuperAdmin assigned plan',
                    immediate: opts?.immediate !== false,
                    pricingOverride: opts?.pricingOverride ?? null,
                },
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: targetPlanId,
                actorId: adminId,
                action: AuditAction.SUBSCRIPTION_CREATED,
                isComplimentary: !!isComplimentary,
                reason: opts?.reason,
                effectiveDate: now,
                metadata: { billingCycle: targetPlan.billingCycle, periodEnd: endDate, immediate: opts?.immediate !== false },
            });

            return subscription;
        }

        previousPlanId = activeSub.planId;

        // Update existing subscription
        activeSub.planId = new Types.ObjectId(targetPlanId);
        activeSub.status = SubscriptionStatus.ACTIVE;
        activeSub.currentPeriodStart = now;
        activeSub.currentPeriodEnd = endDate;
        activeSub.cancelAtPeriodEnd = false;
        SubscriptionService.clearScheduledChange(activeSub);
        activeSub.isComplimentary = isComplimentary;
        activeSub.complimentaryReason = isComplimentary ? (opts?.reason || 'Complimentary plan granted by SuperAdmin') : undefined;
        activeSub.complimentaryGrantedBy = isComplimentary ? new Types.ObjectId(adminId) : undefined;
        activeSub.complimentaryGrantedAt = isComplimentary ? new Date() : undefined;
        activeSub.pricingOverride = isComplimentary ? 0 : (opts?.pricingOverride ?? null);

        await activeSub.save();
        await this.updateCompanySubscriptionId(companyId, activeSub._id);

        await SubscriptionEvent.create({
            subscriptionId: activeSub._id,
            companyId,
            type: isUpgrade ? SubscriptionEventType.PLAN_UPGRADED : SubscriptionEventType.PLAN_DOWNGRADED,
            fromPlanId: previousPlanId,
            toPlanId: new Types.ObjectId(targetPlanId),
            fromStatus: activeSub.status,
            toStatus: SubscriptionStatus.ACTIVE,
            effectiveAt: now,
            performedBy: adminId,
            metadata: {
                immediate: opts?.immediate !== false,
                reason: opts?.reason,
                pricingOverride: opts?.pricingOverride ?? null,
                isComplimentary,
            },
        });

        await SubscriptionEntitlementSyncService.sync({
            companyId,
            fromPlanId: previousPlanId,
            toPlanId: targetPlanId,
            actorId: adminId,
            action: isUpgrade ? AuditAction.SUBSCRIPTION_UPGRADED : AuditAction.SUBSCRIPTION_DOWNGRADED,
            reason: opts?.reason,
            effectiveDate: now,
            isComplimentary,
            metadata: {
                immediate: opts?.immediate !== false,
                pricingOverride: opts?.pricingOverride ?? null,
                isComplimentary,
            },
        });

        return activeSub;
    }

    /**
     * Atomically rolls over a scheduled plan change if its arrival date has passed.
     */
    static async reconcileScheduledSubscription(companyId: string): Promise<ISubscriptionDocument | null> {
        const sub = await Subscription.findOne({
            companyId: new Types.ObjectId(companyId),
            scheduledPlanId: { $ne: null },
            status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING] },
        });

        if (!sub || !sub.scheduledPlanId || !sub.currentPeriodEnd) {
            return null;
        }

        // Company-scheduled downgrade: starts when the company pays for it (payment activates it).
        if (sub.scheduledChangeRequiresPayment) {
            return null;
        }

        const now = new Date();
        if (now < new Date(sub.currentPeriodEnd)) {
            return null; // Not due yet
        }

        const prevPlanId = sub.planId;
        const targetPlanId = sub.scheduledPlanId;
        const targetPlan = await Plan.findById(targetPlanId);

        const newPeriodStart = sub.currentPeriodEnd;
        const newPeriodEnd = this.calculatePeriodEnd(
            newPeriodStart,
            targetPlan?.billingCycle || 'MONTHLY'
        );

        sub.planId = targetPlanId;
        SubscriptionService.clearScheduledChange(sub);
        sub.currentPeriodStart = newPeriodStart;
        sub.currentPeriodEnd = newPeriodEnd;
        await sub.save();
        await this.updateCompanySubscriptionId(companyId, sub._id);

        await SubscriptionEvent.create({
            subscriptionId: sub._id,
            companyId,
            type: SubscriptionEventType.PLAN_DOWNGRADED,
            fromPlanId: prevPlanId,
            toPlanId: targetPlanId,
            fromStatus: sub.status,
            toStatus: sub.status,
            effectiveAt: now,
            metadata: { message: 'Automated rollover of scheduled plan transition' },
        });

        await SubscriptionEntitlementSyncService.sync({
            companyId,
            fromPlanId: prevPlanId,
            toPlanId: targetPlanId,
            action: AuditAction.SUBSCRIPTION_DOWNGRADED,
            effectiveDate: now,
            metadata: { automatedRollover: true },
        });

        return sub;
    }

    static async pauseSubscription(
        companyId: string,
        adminId: string,
        pauseFrom?: Date,
        resumeAt?: Date,
        reason?: string
    ) {
        const sub = await Subscription.findOne({ companyId });
        if (!sub) throw AppError.notFound('Subscription not found');
        if (sub.status !== SubscriptionStatus.ACTIVE) throw AppError.badRequest('Can only pause active subscriptions');

        const applyNow = !pauseFrom || pauseFrom <= new Date();

        if (applyNow) {
            sub.status = SubscriptionStatus.PAUSED;
            sub.pausedAt = new Date();
            sub.resumeAt = resumeAt || null;
            sub.pauseReason = reason;
            await sub.save();

            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_PAUSED,
                fromStatus: SubscriptionStatus.ACTIVE,
                toStatus: SubscriptionStatus.PAUSED,
                effectiveAt: new Date(),
                performedBy: adminId,
                metadata: { resumeAt, reason },
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: sub.planId,
                actorId: adminId,
                action: AuditAction.SUBSCRIPTION_PAUSED,
                reason,
                effectiveDate: new Date(),
            });
        }

        return sub;
    }

    static async resumeSubscription(
        companyId: string,
        adminId: string,
        resumeImmediate: boolean
    ) {
        const sub = await Subscription.findOne({ companyId });
        if (!sub) throw AppError.notFound('Subscription not found');

        if (resumeImmediate && sub.status === SubscriptionStatus.PAUSED) {
            sub.status = SubscriptionStatus.ACTIVE;
            sub.pausedAt = null;
            sub.resumeAt = null;
            sub.pauseReason = undefined;
            await sub.save();

            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_RESUMED,
                fromStatus: SubscriptionStatus.PAUSED,
                toStatus: SubscriptionStatus.ACTIVE,
                effectiveAt: new Date(),
                performedBy: adminId,
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: sub.planId,
                actorId: adminId,
                action: AuditAction.SUBSCRIPTION_UPGRADED,
                effectiveDate: new Date(),
            });
        }
        return sub;
    }

    static async cancelSubscription(
        companyId: string,
        adminId: string,
        cancelImmediate: boolean,
        reason?: string,
        effectiveAt?: string
    ) {
        const sub = (await this.getActiveSubscriptionDocument(companyId)) || (await Subscription.findOne({ companyId }));
        if (!sub) throw AppError.notFound('Subscription not found');

        // ── Stop at an exact moment ────────────────────────────────────────────
        if (effectiveAt) {
            const at = new Date(effectiveAt);
            if (Number.isNaN(at.getTime())) throw AppError.badRequest('Invalid stop date and time.');
            if (at.getTime() <= Date.now() + 5000) {
                throw AppError.badRequest('The stop time must be in the future. Use "Stop now" to stop immediately.');
            }
            if (![SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING, SubscriptionStatus.PAUSED, SubscriptionStatus.PAST_DUE].includes(sub.status)) {
                throw AppError.badRequest(`This subscription is already ${String(sub.status).toLowerCase()}.`);
            }

            sub.scheduledCancelAt = at;
            sub.scheduledCancelBy = new Types.ObjectId(adminId);
            sub.cancelAtPeriodEnd = false;
            sub.cancellationReason = reason;
            await sub.save();

            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_CANCELLED,
                effectiveAt: at,
                performedBy: adminId,
                metadata: { immediate: false, scheduled: true, scheduledFor: at.toISOString(), reason },
            });

            SubscriptionScheduledStopService.armTimer(String(sub._id), at);
            SubscriptionScheduledStopService.notify(companyId, 'scheduled', at).catch((err) =>
                console.error('[Subscription] scheduled-stop notice failed:', err?.message)
            );
            return sub;
        }

        if (cancelImmediate) {
            await SubscriptionScheduledStopService.executeStop(sub._id, { actorId: adminId, reason });
            return Subscription.findById(sub._id);
        }

        // ── Cancel at the end of the current billing period ────────────────────
        {
            sub.cancelAtPeriodEnd = true;
            sub.cancellationReason = reason;
            await sub.save();

            // Log scheduled cancellation
            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_CANCELLED,
                effectiveAt: sub.currentPeriodEnd,
                performedBy: adminId,
                metadata: { immediate: false, reason },
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: sub.planId,
                actorId: adminId,
                action: AuditAction.SUBSCRIPTION_CANCELLED,
                reason,
                effectiveDate: sub.currentPeriodEnd,
                metadata: { scheduled: true, effectiveAt: sub.currentPeriodEnd },
            });
        }

        return sub;
    }

    /**
     * Retrieve the full subscription details of a company:
     *  - Current plan (populated)
     *  - Scheduled next plan (populated, if any)
     *  - Last 20 subscription events
     * Returns null if no subscription exists (not an error).
     */
    /**
     * Super admin "Renew" for a company whose subscription was stopped / is ending:
     *  - stop scheduled but not reached yet  → remove the scheduled stop (plan just continues)
     *  - stopped before its paid due date    → reactivate, continuing until the ORIGINAL due date (no payment)
     *  - paid period already over            → 402: the company must pay (its admins are asked to renew)
     */
    static async renewSubscription(companyId: string, adminId: string) {
        if (!companyId || !Types.ObjectId.isValid(companyId)) throw AppError.badRequest('Invalid company id');
        const sub = await Subscription.findOne({ companyId: new Types.ObjectId(companyId) }).sort({ updatedAt: -1, createdAt: -1 });
        if (!sub) throw AppError.notFound('This company has never had a subscription. Assign a plan instead.');

        const now = new Date();
        const periodEnd = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;
        const paidTimeLeft = !!periodEnd && periodEnd.getTime() > now.getTime();
        const live = [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING, SubscriptionStatus.PAUSED].includes(sub.status);

        // 1. Still running but set to stop → just remove the stop.
        if (live && paidTimeLeft && (sub.scheduledCancelAt || sub.cancelAtPeriodEnd)) {
            const updated = await this.removeScheduledStop(companyId, adminId);
            return { outcome: 'STOP_REMOVED' as const, subscription: updated, activeUntil: periodEnd };
        }
        if (live && paidTimeLeft) {
            throw AppError.conflict(`This subscription is already active until ${periodEnd!.toDateString()}.`);
        }

        // 2. Stopped before the due date → continue until the original due date.
        if (paidTimeLeft) {
            const fromStatus = sub.status;
            sub.status = SubscriptionStatus.ACTIVE;
            sub.cancelledAt = null;
            sub.scheduledCancelAt = null;
            sub.scheduledCancelBy = null;
            sub.cancelAtPeriodEnd = false;
            sub.pausedAt = null;
            sub.resumeAt = null;
            await sub.save();
            await this.updateCompanySubscriptionId(sub.companyId, sub._id);
            SubscriptionScheduledStopService.clearTimer(String(sub._id));

            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId,
                type: SubscriptionEventType.SUBSCRIPTION_REACTIVATED,
                fromStatus,
                toStatus: SubscriptionStatus.ACTIVE,
                toPlanId: sub.planId,
                effectiveAt: now,
                performedBy: adminId,
                metadata: { resumedUntil: periodEnd, reason: 'Renewed after stop — continues until the original due date' },
            });

            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: sub.planId,
                actorId: adminId,
                action: AuditAction.SUBSCRIPTION_CREATED,
                reason: 'Subscription reactivated until original due date',
                effectiveDate: now,
                metadata: { reactivated: true, activeUntil: periodEnd },
            } as any).catch((err) => console.error('[Subscription] reactivation entitlement sync failed:', err?.message));

            SubscriptionScheduledStopService.notify(companyId, 'reactivated', periodEnd!).catch(() => {});
            return { outcome: 'RESUMED' as const, subscription: sub, activeUntil: periodEnd };
        }

        // 3. Paid period is over → payment needed.
        if (periodEnd) {
            SubscriptionScheduledStopService.notify(companyId, 'payment_required', periodEnd).catch(() => {});
        }
        throw new AppError(
            `The paid period ended on ${periodEnd ? periodEnd.toDateString() : 'an earlier date'}, so renewing needs a new payment. ` +
                `The company admins have been asked to renew from Billing.`,
            402,
            { code: 'PAYMENT_REQUIRED', periodEnd }
        );
    }

    /** Removes a scheduled stop (and any pending cancel-at-period-end). */
    static async removeScheduledStop(companyId: string, adminId: string) {
        const sub = await this.getActiveSubscriptionDocument(companyId);
        if (!sub) throw AppError.notFound('No active subscription found for this company.');
        if (!sub.scheduledCancelAt && !sub.cancelAtPeriodEnd) {
            throw AppError.badRequest('This subscription has no scheduled stop.');
        }

        const previous = sub.scheduledCancelAt ?? sub.currentPeriodEnd;
        sub.scheduledCancelAt = null;
        sub.scheduledCancelBy = null;
        sub.cancelAtPeriodEnd = false;
        await sub.save();
        SubscriptionScheduledStopService.clearTimer(String(sub._id));

        await SubscriptionEvent.create({
            subscriptionId: sub._id,
            companyId,
            type: SubscriptionEventType.SUBSCRIPTION_REACTIVATED,
            effectiveAt: new Date(),
            performedBy: adminId,
            metadata: { scheduledStopRemoved: true, previousStopAt: previous },
        });

        SubscriptionScheduledStopService.notify(companyId, 'unscheduled', new Date()).catch(() => {});
        return sub;
    }

    /** Recent subscription events for a company (newest first), with plans and actor populated. */
    static async getSubscriptionEvents(companyId: string, limit = 50) {
        return SubscriptionEvent.find({ companyId: new Types.ObjectId(companyId) })
            .sort({ effectiveAt: -1, createdAt: -1 })
            .limit(limit)
            .populate('fromPlanId', 'name code price billingCycle')
            .populate('toPlanId', 'name code price billingCycle')
            .populate('performedBy', 'name email')
            .lean();
    }

    /**
     * When a company has no live subscription (stopped / cancelled / expired), still return the
     * last subscription and its history so admins can see what happened and when it stopped.
     */
    static async getLastSubscriptionWithHistory(companyId: string) {
        if (!companyId || !Types.ObjectId.isValid(companyId)) return { lastSubscription: null, events: [] };
        const lastSubscription = await Subscription.findOne({ companyId: new Types.ObjectId(companyId) })
            .sort({ updatedAt: -1, createdAt: -1 })
            .populate('planId', 'name code price billingCycle description isActive')
            .populate('scheduledPlanId', 'name code price billingCycle description isActive')
            .lean();
        const events = await this.getSubscriptionEvents(companyId);
        return { lastSubscription, events };
    }

    static async getCompanySubscription(companyId: string) {
        // If scheduled rollover has arrived, perform durable transition first
        try {
            await this.reconcileScheduledSubscription(companyId);
        } catch {
            // Non-blocking
        }

        const activeDoc = await this.getActiveSubscriptionDocument(companyId);
        if (!activeDoc) return null;

        const sub = await Subscription.findById(activeDoc._id)
            .populate('planId', 'name code price billingCycle description isActive')
            .populate('scheduledPlanId', 'name code price billingCycle description isActive')
            .lean();

        if (!sub) return null;

        const events = await this.getSubscriptionEvents(companyId);

        return {
            subscription: sub,
            events,
        };
    }
}
