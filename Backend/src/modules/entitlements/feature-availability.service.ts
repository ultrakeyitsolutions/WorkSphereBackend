/**
 * Feature availability (PR 10C, 10I): the one place that answers "is this feature available
 * here, and if not, why?" for screens. It holds no subscription logic of its own; every layer
 * comes from the existing services, in the current mode of each rule, so a screen always shows
 * what the endpoints actually enforce:
 *
 *   subscription and plan   EntitlementService (services/entitlement.service.ts)
 *   company toggles         FeatureAccessService.readFlags
 *   modules per member      ModuleAccessService.getEffectiveMemberModuleAccess
 *   quotas                  SubscriptionQuotaService.checkQuota
 *   order and names         decideFeature (feature-decision.ts)
 *
 * Two views: the company summary (Company Admins: plan, status, dates, features, toggles,
 * usage and limits) and the member view (states and plain messages only, no billing data).
 */
import { Types } from 'mongoose';
import { EntitlementService, type EffectiveEntitlementsResponse } from '../../services/entitlement.service';
import { SubscriptionQuotaService } from '../../services/subscription-quota.service';
import { FeatureAccessService, FEATURE_ENTITLEMENT_MAP, type FeatureFlagKey } from '../companyadmin/settings/feature-access.service';
import { ModuleAccessService } from '../companyadmin/module-access/module-access.service';
import { SUPPORTED_MODULES } from '../companyadmin/module-access/module-access.constants';
import { Task } from '../tasks/task.model';
import { memoizeInRequest } from '../access-control/access-context';
import { FEATURE_DISPLAY_NAMES } from '../access-control/access-control.service';
import { evaluateSubscription, type SubscriptionValidity } from './subscription-validity';
import { KNOWN_FEATURE_KEYS, UNCATALOGUED_FEATURE_KEYS, resolveFeatureKey } from './feature-keys';
import { decideFeature, decisionFromReason, reasonFromModuleDenial, type FeatureDecision } from './feature-decision';

export interface FeatureView extends FeatureDecision {
    key: string;
    label: string;
    /** Plan feature it depends on, if any. */
    entitlement?: string | null;
}

export interface QuotaView {
    resource: 'users' | 'projects' | 'tasks' | 'storage';
    unit: string;
    isUnlimited: boolean;
    /** null when the plan does not include it, or the subscription is not valid. */
    limit: number | null;
    usage: number;
    remaining: number | null;
    /** Tasks: the limit is per project; usage is the largest project. */
    perProject: boolean;
    limitReached: boolean;
    overLimit: boolean;
    included: boolean;
}

export interface EntitlementSummary {
    companyId: string;
    rule: { mode: string };
    subscription: {
        present: boolean;
        planName: string | null;
        billingCycle: string | null;
        status: string | null;
        state: SubscriptionValidity['state'];
        valid: boolean;
        reason: SubscriptionValidity['reason'];
        currentPeriodStart: Date | null;
        currentPeriodEnd: Date | null;
        accessEndsAt: Date | null;
        inGrace: boolean;
        cancelAtPeriodEnd: boolean;
    };
    planFeatures: Array<{
        key: string;
        name: string;
        type: string;
        included: boolean;
        limitType: string;
        value: number | null;
        /** How the key resolves exactly (catalogue), whatever the current mode. */
        resolution: 'EXACT' | 'ALIAS' | 'UNRESOLVED';
        /** Included only through the previous partial-text match (kept until a decision). */
        legacyOnly: boolean;
    }>;
    toggles: FeatureView[];
    modules: FeatureView[];
    quotas: QuotaView[];
}

/** Read when used, not at import (tests may mock the settings service). */
const toggleKeys = (): FeatureFlagKey[] => Object.keys(FEATURE_ENTITLEMENT_MAP) as FeatureFlagKey[];
const QUOTA_RESOURCES = ['users', 'projects', 'tasks', 'storage'] as const;

export class FeatureAvailabilityService {
    /** Subscription validity from the effective entitlements (one cached read). */
    static validityOf(effective: EffectiveEntitlementsResponse): SubscriptionValidity {
        return evaluateSubscription(effective.subscription ? { status: effective.subscription.status, currentPeriodEnd: effective.subscription.currentPeriodEnd, signupBilling: effective.subscription.signupBilling } : null);
    }

    /**
     * Whether the plan includes a key, as currently enforced for this company (mode of rule
     * entitlement-resolution), plus how it resolves exactly. Batch: one entitlements read.
     */
    static async planFeatures(companyId: string, keys: string[]): Promise<Map<string, { included: boolean; configured: boolean; legacyOnly: boolean }>> {
        const effective = await EntitlementService.getEffectiveEntitlements(companyId);
        const stored = Object.keys(effective.features);
        const out = new Map<string, { included: boolean; configured: boolean; legacyOnly: boolean }>();
        await Promise.all(keys.map(async (key) => {
            const resolution = resolveFeatureKey(key, stored);
            const exact = resolution.key ? Boolean(effective.features[resolution.key]?.enabled) && Boolean(effective.subscription) : false;
            const included = await memoizeInRequest(`plan-feature-any:${companyId}:${key}`, () => EntitlementService.hasFeature(companyId, key));
            out.set(key, { included, configured: resolution.status !== 'UNRESOLVED', legacyOnly: included && !exact });
        }));
        return out;
    }

    /** The company summary for Company Admins. */
    static async summary(companyId: string): Promise<EntitlementSummary> {
        const effective = await EntitlementService.getEffectiveEntitlements(companyId);
        const validity = this.validityOf(effective);
        const featureKeys = [...new Set([...Object.keys(effective.features), ...KNOWN_FEATURE_KEYS, ...UNCATALOGUED_FEATURE_KEYS])];
        const togglePlanKeys = [...new Set(toggleKeys().map((t) => FEATURE_ENTITLEMENT_MAP[t]).filter((k): k is string => !!k))];
        const moduleKeys = [...new Set(SUPPORTED_MODULES.map((m) => m.entitlement).filter((k): k is string => !!k))];
        const [plan, flags, quotas] = await Promise.all([
            this.planFeatures(companyId, [...new Set([...featureKeys, ...togglePlanKeys, ...moduleKeys])]),
            FeatureAccessService.readFlags(companyId),
            this.quotas(companyId, validity.valid),
        ]);

        const planFeatures = featureKeys.map((key) => {
            const f = effective.features[key];
            const p = plan.get(key)!;
            return {
                key,
                name: f?.name ?? key,
                type: f?.type ?? 'BOOLEAN',
                included: p.included,
                limitType: f?.enabled ? f.limitType : 'NONE',
                value: f?.enabled ? f.value : null,
                resolution: resolveFeatureKey(key, Object.keys(effective.features)).status,
                legacyOnly: p.legacyOnly,
            };
        }).sort((a, b) => a.key.localeCompare(b.key));

        const toggles: FeatureView[] = toggleKeys().map((toggle) => {
            const entitlement = FEATURE_ENTITLEMENT_MAP[toggle];
            const p = entitlement ? plan.get(entitlement) : undefined;
            return {
                key: toggle,
                label: FEATURE_DISPLAY_NAMES[toggle] ?? toggle,
                entitlement,
                ...decideFeature({
                    subscriptionValid: entitlement ? validity.valid : true,
                    configured: p?.configured,
                    planIncluded: p?.included,
                    settingsAvailable: !flags.unavailable,
                    companyEnabled: flags.features[toggle] ?? true,
                }),
            };
        });

        const modules: FeatureView[] = SUPPORTED_MODULES.map((m) => {
            const p = m.entitlement ? plan.get(m.entitlement) : undefined;
            return {
                key: m.key,
                label: m.name,
                entitlement: m.entitlement ?? null,
                ...decideFeature({
                    subscriptionValid: m.entitlement ? validity.valid : true,
                    configured: p?.configured,
                    planIncluded: p?.included,
                    settingsAvailable: m.featureFlag ? !flags.unavailable : undefined,
                    companyEnabled: m.featureFlag ? (flags.features[m.featureFlag as FeatureFlagKey] ?? true) : undefined,
                }),
            };
        });

        const sub = effective.subscription;
        return {
            companyId,
            rule: { mode: EntitlementService.mode(companyId) },
            subscription: {
                present: Boolean(sub),
                planName: sub?.planName ?? null,
                billingCycle: sub?.billingCycle ?? null,
                status: sub?.status ?? null,
                state: validity.state,
                valid: validity.valid,
                reason: validity.reason,
                currentPeriodStart: sub?.currentPeriodStart ?? null,
                currentPeriodEnd: sub?.currentPeriodEnd ?? null,
                accessEndsAt: validity.accessEndsAt,
                inGrace: validity.inGrace,
                cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd),
            },
            planFeatures,
            toggles,
            modules,
            quotas,
        };
    }

    /**
     * Usage and limits (PR 10H): the same calculation the endpoints enforce
     * (SubscriptionQuotaService.checkQuota with nothing requested). Tasks are limited per project,
     * so their usage is the fullest project. Never more than one call per resource.
     */
    static async quotas(companyId: string, subscriptionValid: boolean): Promise<QuotaView[]> {
        return Promise.all(QUOTA_RESOURCES.map(async (resource): Promise<QuotaView> => {
            const check = await SubscriptionQuotaService.checkQuota(companyId, resource, 0);
            const included = subscriptionValid && check.reason !== 'PLAN_UPGRADE_REQUIRED';
            const perProject = resource === 'tasks' && check.unit === 'PER_PROJECT';
            let usage = check.currentUsage;
            if (perProject) {
                const [fullest] = await Task.aggregate([
                    { $match: { companyId: new Types.ObjectId(companyId), isArchived: false } },
                    { $group: { _id: '$projectId', count: { $sum: 1 } } },
                    { $sort: { count: -1 } },
                    { $limit: 1 },
                ]);
                usage = fullest?.count ?? 0;
            }
            const limit = !included || check.isUnlimited ? null : check.limit;
            const remaining = limit === null ? null : Math.max(0, limit - usage);
            return {
                resource,
                unit: check.unit,
                isUnlimited: included && check.isUnlimited,
                limit,
                usage,
                remaining,
                perProject,
                limitReached: limit !== null && usage >= limit,
                overLimit: limit !== null && usage > limit,
                included,
            };
        }));
    }

    /**
     * The member view (any member of the company): one decision per module and per company
     * feature, with a plain message. No plan name, price, dates or usage. `canManageBilling`
     * says whether upgrade navigation may be offered.
     */
    static async forMember(companyId: string, userId: string, role: string): Promise<{
        subscriptionActive: boolean;
        canManageBilling: boolean;
        modules: FeatureView[];
        features: FeatureView[];
    }> {
        const roleName = String(role || '').toUpperCase();
        const isAdmin = roleName === 'COMPANY_ADMIN' || roleName === 'ADMIN' || roleName === 'SUPER_ADMIN';
        const effective = await EntitlementService.getEffectiveEntitlements(companyId);
        const validity = this.validityOf(effective);
        const [access, flags, plan] = await Promise.all([
            ModuleAccessService.getEffectiveMemberModuleAccess(companyId, userId),
            FeatureAccessService.readFlags(companyId),
            this.planFeatures(companyId, [...new Set(toggleKeys().map((t) => FEATURE_ENTITLEMENT_MAP[t]).filter((k): k is string => !!k))]),
        ]);

        const modules: FeatureView[] = SUPPORTED_MODULES.map((m) => {
            let reason = access.effectiveModules[m.key] ? null : reasonFromModuleDenial(access.denialReasons?.[m.key] ?? 'NO_EXPLICIT_GRANT', validity.valid);
            // Company Admins are not restricted per member (requireModuleAccess lets them through).
            if (isAdmin && (reason === 'MODULE_ACCESS_RESTRICTED')) reason = null;
            if (m.entitlement && !validity.valid) reason = 'SUBSCRIPTION_EXPIRED';
            if (!reason && m.featureFlag && flags.unavailable) reason = 'FEATURE_CONFIGURATION_UNAVAILABLE';
            return { key: m.key, label: m.name, ...decisionFromReason(reason) };
        });

        const features: FeatureView[] = toggleKeys().map((toggle) => {
            const entitlement = FEATURE_ENTITLEMENT_MAP[toggle];
            const p = entitlement ? plan.get(entitlement) : undefined;
            return {
                key: toggle,
                label: FEATURE_DISPLAY_NAMES[toggle] ?? toggle,
                ...decideFeature({
                    subscriptionValid: entitlement ? validity.valid : true,
                    configured: p?.configured,
                    planIncluded: p?.included,
                    settingsAvailable: !flags.unavailable,
                    companyEnabled: flags.features[toggle] ?? true,
                }),
            };
        });

        return { subscriptionActive: validity.valid, canManageBilling: isAdmin, modules, features };
    }

    /** One plan feature for one company, with every layer (explanations, PR 10C). */
    static async explainPlanFeature(companyId: string, featureKey: string) {
        const effective = await EntitlementService.getEffectiveEntitlements(companyId);
        const validity = this.validityOf(effective);
        const p = (await this.planFeatures(companyId, [featureKey])).get(featureKey)!;
        const resolution = resolveFeatureKey(featureKey, Object.keys(effective.features));
        return {
            featureKey,
            resolution,
            mode: EntitlementService.mode(companyId),
            preservedLegacy: EntitlementService.isPreservedLegacyKey(featureKey),
            subscription: { valid: validity.valid, state: validity.state, reason: validity.reason },
            included: p.included,
            legacyOnly: p.legacyOnly,
            ...decideFeature({ subscriptionValid: validity.valid, configured: p.configured, planIncluded: p.included }),
        };
    }
}
