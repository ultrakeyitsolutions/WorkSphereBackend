import { NextFunction, Response } from 'express';
import { EntitlementService } from '../../services/entitlement.service';
import { sendError } from '../../utils/response';
import { AdminAccessService } from '../access-control/admin-access.service';
import { Feature } from '../super-admin/features/features.model';
import { PlanFeature } from '../super-admin/plan-features/plan-features.model';
import { Plan } from '../super-admin/plans/plans.model';

export const API_ACCESS = 'API_ACCESS';
export const SSO = 'SSO';

type PlanLike = { name?: string; code?: string; price?: number };
export const INTEGRATION_FEATURES = [
    {
        key: API_ACCESS, name: 'API and Webhooks', category: 'integrations',
        description: 'API keys to read company data from other tools, and webhooks that tell them about changes',
        onByDefault: (plan: PlanLike) => Number(plan.price) > 0,
    },
    {
        key: SSO, name: 'Single Sign-On', category: 'security',
        description: 'Members sign in with the company login (SAML or OpenID Connect)',
        onByDefault: (plan: PlanLike) => /enterprise/i.test(`${plan.code ?? ''} ${plan.name ?? ''}`),
    },
];

/**
 * Creates the two features and a setting on every plan that has none yet. A setting that exists is
 * left alone, so changes made by the superadmin stay. Safe to run on every start.
 */
export async function ensureIntegrationFeatures(): Promise<number> {
    let changed = 0;
    const plans = await Plan.find({}).select('name code price').lean();
    for (const { onByDefault, ...definition } of INTEGRATION_FEATURES) {
        const feature: any = await Feature.findOneAndUpdate(
            { key: definition.key },
            { $setOnInsert: { ...definition, type: 'BOOLEAN', unit: 'NONE', isActive: true } },
            { upsert: true, returnDocument: 'after' }
        );
        for (const plan of plans) {
            const res = await PlanFeature.updateOne(
                { planId: plan._id, featureId: feature._id },
                { $setOnInsert: { enabled: onByDefault(plan as PlanLike), limitType: 'NONE', value: null } },
                { upsert: true }
            );
            changed += res.upsertedCount;
        }
    }
    if (changed) EntitlementService.clearAllCache();
    return changed;
}

/**
 * Company admins of this very company, whatever the access rules are set to: an admin of another company
 * who only works here must not get keys to its data.
 */
export const requireOwnAdmin = async (req: any, res: Response, next: NextFunction) =>
    req.user?.companyId && req.user.role !== 'SUPER_ADMIN' && (await AdminAccessService.isCompanyAdmin(req.user)) ? next() : sendError(res, 'Only company admins can do this.', 403);

/** For routes of a signed-in company admin. Looking and removing stay possible after a downgrade. */
export const requirePlanFeature = (key: string, message: string) => async (req: any, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'DELETE') return next();
    if (await EntitlementService.hasFeature(String(req.user.companyId), key)) return next();
    return sendError(res, message, 403, { featureKey: key }, 'PLAN_UPGRADE_REQUIRED');
};
