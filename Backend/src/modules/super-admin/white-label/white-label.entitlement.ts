import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { EntitlementService } from '../entitlements/entitlement.service';
import { sendError } from '../../../utils/response';
import { Feature } from '../features/features.model';
import { Plan } from '../plans/plans.model';
import { PlanFeature } from '../plan-features/plan-features.model';
import { EntitlementService as Core } from '../../../services/entitlement.service';

/**
 * White-labeling (general assets + login experience) is a paid feature:
 *  - it must be enabled on the company's plan (feature key WHITE_LABELING), and
 *  - it can only be enabled on SEMI_ANNUAL or YEARLY plans.
 */
export const WHITE_LABELING_FEATURE_KEY = 'WHITE_LABELING';
export const WHITE_LABEL_BILLING_CYCLES = ['SEMI_ANNUAL', 'YEARLY'] as const;

export const isWhiteLabelBillingCycle = (cycle?: string | null): boolean =>
    WHITE_LABEL_BILLING_CYCLES.includes(String(cycle || '').toUpperCase() as (typeof WHITE_LABEL_BILLING_CYCLES)[number]);

export const WHITE_LABEL_PLAN_MESSAGE =
    'White-labeling is available on semi-annual and yearly plans. Upgrade your plan to brand your workspace.';

/** Does the company's current plan include white-labeling? */
export async function isWhiteLabelEntitled(companyId: string): Promise<boolean> {
    if (!companyId) return false;
    try {
        return await EntitlementService.canAccess(companyId, WHITE_LABELING_FEATURE_KEY);
    } catch {
        return false;
    }
}

/**
 * Route guard for white-label write endpoints. Applies to Super Admin too:
 * the company being edited must be on a plan that includes white-labeling.
 */
export const requireWhiteLabelPlan = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = req.user;
    const companyId = String(
        (user?.role === 'SUPER_ADMIN' ? req.params.companyId || req.params.id || req.query.companyId : null) || user?.companyId || ''
    );
    if (!companyId) return sendError(res, 'Unable to identify the organization.', 400);

    if (!(await isWhiteLabelEntitled(companyId))) {
        return sendError(res, WHITE_LABEL_PLAN_MESSAGE, 403, { featureKey: WHITE_LABELING_FEATURE_KEY }, 'PLAN_UPGRADE_REQUIRED');
    }
    return next();
};

/**
 * Makes sure the WHITE_LABELING feature exists and every plan has a setting for it:
 * on for semi-annual / yearly plans, off for monthly ones. Plans that already have a setting are left
 * alone (so Super Admin edits stick). Safe to run on every startup.
 */
export async function ensureWhiteLabelingFeature(): Promise<{ featureCreated: boolean; plansConfigured: number }> {

    let featureCreated = false;
    let feature: any = await Feature.findOne({ key: WHITE_LABELING_FEATURE_KEY });
    if (!feature) {
        feature = await Feature.create({
            key: WHITE_LABELING_FEATURE_KEY,
            name: 'White-Labeling',
            description:
                'Brand the workspace: general assets (display name, browser title, logo, favicon) and the login experience. Semi-annual and yearly plans only.',
            category: 'customization',
            type: 'BOOLEAN',
            unit: 'NONE',
            isActive: true,
        } as any);
        featureCreated = true;
    }

    const plans = await Plan.find({}).select('_id billingCycle').lean();
    const existing = await PlanFeature.find({ featureId: feature._id }).select('planId').lean();
    const configured = new Set(existing.map((e: any) => String(e.planId)));

    let plansConfigured = 0;
    for (const p of plans) {
        if (configured.has(String(p._id))) continue;
        await PlanFeature.updateOne(
            { planId: p._id, featureId: feature._id },
            { $setOnInsert: { enabled: isWhiteLabelBillingCycle((p as any).billingCycle), limitType: 'NONE', value: null } },
            { upsert: true }
        );
        plansConfigured++;
    }

    if (featureCreated || plansConfigured) Core.clearAllCache();
    return { featureCreated, plansConfigured };
}
