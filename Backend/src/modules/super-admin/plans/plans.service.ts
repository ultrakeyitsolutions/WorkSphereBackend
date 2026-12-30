import mongoose from 'mongoose';
import { Plan } from './plans.model';
import { PlanFeatureService } from '../plan-features/plan-features.service';
import { CreatePlanInput, UpdatePlanInput } from './plans.schema';
import { EntitlementService } from '../../../services/entitlement.service';
import { CompanyEmailEntitlementService } from '../../companyadmin/settings/company-email-entitlement.service';
import { CompanyThemeEntitlementService } from '../../companyadmin/settings/company-theme-entitlement.service';
import { Feature } from '../features/features.model';
import { SignupDaysService } from '../signups/signup-days.service';
import { Subscription } from '../subscriptions/subscription.model';
import { SubscriptionStatus } from '../subscriptions/subscription.types';
import { PlanFeature } from '../plan-features/plan-features.model';
import { WHITE_LABELING_FEATURE_KEY, isWhiteLabelBillingCycle } from '../white-label/white-label.entitlement';

export class PlanService {

    // ── Helpers ───────────────────────────────────────────────────────────────

    /** Builds the enriched plan+entitlements response shape. */
    private static async buildResponse(planId: string) {
        const plan = await Plan.findById(planId).lean();
        const entitlements = await PlanFeatureService.getEntitlementsByPlan(String(planId));

        const formattedEntitlements = entitlements.map((e: any) => ({
            feature: e.featureId?.key,
            name: e.featureId?.name,
            category: e.featureId?.category,
            type: e.featureId?.type,
            unit: e.featureId?.unit,
            enabled: e.enabled,
            limitType: e.limitType,
            value: e.value,
        }));

        return { ...plan, entitlements: formattedEntitlements };
    }

    // ── Create ────────────────────────────────────────────────────────────────
    static async createPlan(dto: CreatePlanInput) {
        // Guard: duplicate name or code
        const existing = await Plan.findOne({
            $or: [{ name: dto.name }, { code: dto.code }],
        });
        if (existing) {
            throw new Error('A plan with this name or code already exists');
        }

        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            // If becoming default, unset all other defaults
            if (dto.isDefault) {
                await Plan.updateMany({ isDefault: true }, { $set: { isDefault: false } }, { session });
            }

            // Create the Plan document
            const [plan] = await Plan.create(
                [{
                    name: dto.name,
                    code: dto.code,
                    description: dto.description,
                    billingCycle: dto.billingCycle,
                    price: dto.price,
                    currency: dto.currency,
                    trialPeriodDays: dto.trialPeriodDays,
                    isActive: dto.isActive,
                    isDefault: dto.isDefault,
                    isArchived: false,
                }],
                { session }
            );

            // Create PlanFeature entitlements (validates feature IDs, types etc.)
            await PlanFeatureService.createEntitlements(String(plan._id), dto.features, session, dto.billingCycle);

            await session.commitTransaction();

            EntitlementService.clearAllCache();
            CompanyEmailEntitlementService.clearAllCache();
            CompanyThemeEntitlementService.clearAllCache();

            return this.buildResponse(String(plan._id));
        } catch (error) {
            await session.abortTransaction();
            throw error;
        } finally {
            session.endSession();
        }
    }

    // ── Get All ───────────────────────────────────────────────────────────────
    static async getAllPlans(includeArchived = false) {
        const filter = includeArchived ? {} : { isArchived: false };
        const plans = await Plan.find(filter).sort({ createdAt: -1 }).lean();

        // Attach entitlements to each plan
        const results = await Promise.all(
            plans.map(async (plan) => {
                const entitlements = await PlanFeatureService.getEntitlementsByPlan(String(plan._id));
                const formatted = entitlements.map((e: any) => ({
                    feature: e.featureId?.key,
                    name: e.featureId?.name,
                    category: e.featureId?.category,
                    type: e.featureId?.type,
                    unit: e.featureId?.unit,
                    enabled: e.enabled,
                    limitType: e.limitType,
                    value: e.value,
                }));
                return { ...plan, entitlements: formatted };
            })
        );

        return results;
    }

    // ── Get One ───────────────────────────────────────────────────────────────
    static async getPlanById(id: string) {
        const plan = await Plan.findById(id).lean();
        if (!plan) return null;
        return this.buildResponse(id);
    }

    // ── Update ────────────────────────────────────────────────────────────────
    static async updatePlan(id: string, { applyDaysToCurrent, ...dto }: UpdatePlanInput, actorId?: string) {
        const plan = await Plan.findById(id);
        if (!plan) throw new Error('Plan not found');
        if (plan.isArchived) throw new Error('Archived plans cannot be edited');
        if (dto.name && (await Plan.exists({ name: dto.name, _id: { $ne: id } }))) throw new Error('A plan with this name already exists');
        // New companies need a default plan: choose another one instead of leaving none.
        if (plan.isDefault && dto.isDefault === false) throw new Error('One plan must be the default. Set another plan as default instead');

        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            // If setting as default, unset all others
            if (dto.isDefault) {
                await Plan.updateMany(
                    { isDefault: true, _id: { $ne: id } },
                    { $set: { isDefault: false } },
                    { session }
                );
            }

            // Update plan fields (excluding features)
            const { features, ...planFields } = dto;
            await Plan.findByIdAndUpdate(id, planFields, { session, runValidators: true });

            // Companies in a paid period keep the credit of the price they paid, not of the new price.
            if (dto.price !== undefined && dto.price !== plan.price) {
                await Subscription.updateMany(
                    { planId: plan._id, status: SubscriptionStatus.ACTIVE, paidPlanPrice: null },
                    { $set: { paidPlanPrice: plan.price } },
                    { session }
                );
            }

            // If features were provided, replace all entitlements (including empty array to remove all)
            const billingCycle = dto.billingCycle ?? plan.billingCycle;
            if (features !== undefined) {
                await PlanFeatureService.replaceEntitlements(id, features, session, billingCycle);
            } else if (!isWhiteLabelBillingCycle(billingCycle)) {
                // Moved to a monthly cycle: white-labeling is no longer allowed on this plan.
                const wl = await Feature.findOne({ key: WHITE_LABELING_FEATURE_KEY }).session(session);
                if (wl) await PlanFeature.updateOne({ planId: id, featureId: wl._id }, { $set: { enabled: false } }, { session });
            }

            await session.commitTransaction();

            EntitlementService.clearAllCache();
            CompanyEmailEntitlementService.clearAllCache();
            CompanyThemeEntitlementService.clearAllCache();
        } catch (error) {
            await session.abortTransaction();
            throw error;
        } finally {
            session.endSession();
        }

        const companiesChanged =
            applyDaysToCurrent && actorId ? await SignupDaysService.apply(id, dto.trialPeriodDays ?? plan.trialPeriodDays ?? 0, actorId) : 0;
        return { ...(await this.buildResponse(id)), companiesChanged };
    }

    // ── Activate / Deactivate ─────────────────────────────────────────────────
    static async changePlanStatus(id: string, isActive: boolean) {
        const plan = await Plan.findById(id);
        if (!plan) throw new Error('Plan not found');

        // If they want to deactivate, eventually we need to ensure this doesn't break things,
        // but spec says active plans just can't be selected for *new* subscriptions.

        plan.isActive = isActive;
        if (!isActive) {
            plan.isArchived = true;
            if (plan.isDefault) plan.isDefault = false;
        } else {
            plan.isArchived = false;
        }

        await plan.save();
        return this.buildResponse(id);
    }
}
