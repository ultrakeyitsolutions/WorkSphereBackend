/**
 * ORGANIZATION_FOUNDATION_MODE=plan: a company has the organization features (departments, chart,
 * delegations, requests, approval workflows, overview) while its plan includes
 * ORGANIZATION_MANAGEMENT and its subscription is valid. Super Admin decides per plan.
 *
 * The rollout check is synchronous and also runs in background jobs, so the companies that have the
 * feature are kept in memory: loaded at startup, again whenever entitlements change (this server or
 * another, through EntitlementService) and every minute for subscriptions that simply run out.
 */
import mongoose from 'mongoose';
import { logger } from '../../config/logger';
import { EntitlementService } from '../../services/entitlement.service';
import { selectSubscription } from '../entitlements/subscription-validity';
import { Feature } from '../super-admin/features/features.model';
import { overrideIsActive } from '../super-admin/feature-overrides/apply-override';
import { FeatureOverride } from '../super-admin/feature-overrides/feature-override.model';
import { PlanFeature } from '../super-admin/plan-features/plan-features.model';
import { Subscription } from '../super-admin/subscriptions/subscription.model';
import { organizationFoundationMode, setPlanCompanies } from './organization-rollout';

export const ORGANIZATION_FEATURE_KEY = 'ORGANIZATION_MANAGEMENT';
/** The first time, the plans with this feature get the new one too. */
const DEFAULT_LIKE_KEY = 'ROLES_PERMISSIONS';
const REFRESH_MS = 60_000;

/**
 * Creates the feature the first time, included in the plans that have custom roles. After that
 * nothing is changed: Super Admin removes a plan's setting to switch it off, so a missing setting
 * is a choice and must not be filled in again. Safe to run on every startup.
 */
export async function ensureOrganizationFeature(): Promise<{ featureCreated: boolean; plansIncluded: number }> {
    const nothing = { featureCreated: false, plansIncluded: 0 };
    if (await Feature.exists({ key: ORGANIZATION_FEATURE_KEY })) return nothing;
    const like: any = await Feature.findOne({ key: DEFAULT_LIKE_KEY }).select('_id').lean();
    const plans: any[] = like ? await PlanFeature.find({ featureId: like._id, enabled: true }).select('planId').lean() : [];

    // Together or not at all: a feature without its plan settings would never be completed later.
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            const [feature] = await Feature.create([{
                key: ORGANIZATION_FEATURE_KEY,
                name: 'Organization Management',
                description: 'Departments, organization chart, delegations, requests and approval workflows',
                category: 'management',
                type: 'BOOLEAN',
                unit: 'NONE',
                isActive: true,
            }] as any, { session });
            await PlanFeature.insertMany(
                plans.map((p) => ({ planId: p.planId, featureId: (feature as any)._id, enabled: true, limitType: 'NONE', value: null })),
                { session }
            );
        });
    } catch (err: any) {
        if (err?.code === 11000) return nothing; // another server created it at the same moment
        throw err;
    } finally {
        await session.endSession();
    }
    EntitlementService.clearAllCache();
    return { featureCreated: true, plansIncluded: plans.length };
}

/** The companies whose current plan includes the feature. */
async function readPlanCompanies(now = Date.now()): Promise<Set<string>> {
    const feature: any = await Feature.findOne({ key: ORGANIZATION_FEATURE_KEY, isActive: true }).select('_id').lean();
    if (!feature) return new Set();
    const [plans, subscriptions, exceptions] = await Promise.all([
        PlanFeature.find({ featureId: feature._id, enabled: true }).select('planId').lean(),
        Subscription.find({}).select('companyId planId scheduledPlanId status currentPeriodEnd createdAt').lean(),
        FeatureOverride.find({ featureId: feature._id }).select('companyId mode expiresAt').lean(),
    ]);
    const exception = new Map(exceptions.filter((o) => overrideIsActive(o, now)).map((o) => [String(o.companyId), o.mode !== 'EXCLUDE']));
    const included = new Set((plans as any[]).map((p) => String(p.planId)));
    const byCompany = new Map<string, any[]>();
    for (const s of subscriptions as any[]) byCompany.set(String(s.companyId), [...(byCompany.get(String(s.companyId)) || []), s]);

    const companies = new Set<string>();
    for (const [companyId, list] of byCompany) {
        const current = selectSubscription(list);
        if (!current || !EntitlementService.validity(current, now).valid) continue;
        // A scheduled plan applies from the end of the period, as in EntitlementService.
        const changed = current.scheduledPlanId && current.currentPeriodEnd && now >= new Date(current.currentPeriodEnd).getTime();
        if (exception.get(companyId) ?? included.has(String(changed ? current.scheduledPlanId : current.planId))) companies.add(companyId);
    }
    return companies;
}

let latest = 0;
/** Reads the list again. A failed read keeps the last known list. */
export async function refreshPlanCompanies(): Promise<void> {
    if (organizationFoundationMode() !== 'plan') return;
    const mine = ++latest;
    try {
        const companies = await readPlanCompanies();
        // An older read that answers late must not undo a newer one.
        if (mine === latest) setPlanCompanies(companies);
    } catch (err: any) {
        logger.error({ err: err?.message }, '[OrganizationFoundation] could not read which plans include the organization features');
    }
}

/** At startup, after the database is connected and before requests are served. Does nothing in the other modes. */
export async function startOrganizationPlanAccess(): Promise<void> {
    if (organizationFoundationMode() !== 'plan') return;
    const { featureCreated, plansIncluded } = await ensureOrganizationFeature();
    if (featureCreated) logger.info({ plansIncluded }, '[OrganizationFoundation] plan feature prepared');
    EntitlementService.onInvalidated(() => void refreshPlanCompanies());
    await refreshPlanCompanies();
    setInterval(() => void refreshPlanCompanies(), REFRESH_MS).unref();
}
