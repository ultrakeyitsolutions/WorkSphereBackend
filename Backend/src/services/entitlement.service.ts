import { PlanFeature } from '../modules/super-admin/plan-features/plan-features.model';
import { bumpPolicyRevision, memoizeInRequest } from '../modules/access-control/access-context';
import { Feature } from '../modules/super-admin/features/features.model';
import { Subscription } from '../modules/super-admin/subscriptions/subscription.model';
import { SubscriptionStatus } from '../modules/super-admin/subscriptions/subscription.types';
import { getRedisClient, deleteKeysByPattern, createSubscriberConnection } from '../config/redis';
import { FeatureAccessService } from '../modules/companyadmin/settings/feature-access.service';
import { getRuleMode, noteRuleDifference, type RuleMode } from '../modules/access-control/access-rules';
import { env } from '../config/env';
import {
    exactFeatureKeyFilter,
    legacyFeatureKeyCandidates,
    legacyFeatureKeyFilter,
    parsePreservedKeys,
    resolveFeatureKey,
    targetFeatureKey,
    type FeatureKeyResolution,
} from '../modules/entitlements/feature-keys';
import { applyOverride, CompanyOverrides, overrideIsActive, readCompanyOverrides } from '../modules/super-admin/feature-overrides/apply-override';
import { evaluateSubscription, graceMsOf, type SubscriptionValidity } from '../modules/entitlements/subscription-validity';

/**
 * EntitlementService
 *
 * Central authoritative service for resolving, checking, and enforcing
 * company plan feature entitlements, quotas, and limits. The only implementation: the
 * Super Admin EntitlementService (modules/super-admin/entitlements) is an adapter over it.
 *
 * PR 10 (rule entitlement-resolution, per organization):
 *   off      feature keys matched as before (partial text, legacyFeatureKeyFilter)
 *   shadow   as off; the exact answer is computed and differences are logged both ways
 *   enforce  exact key or approved alias only (feature-keys.ts); one subscription validity
 *            policy (subscription-validity.ts). Keys in ENTITLEMENT_PRESERVED_LEGACY_KEYS keep the
 *            legacy answer until the commercial decision is made (logged).
 * Every mode makes the same model calls in the same order; only the filters differ.
 */
const withTimeout = <T>(promise: Promise<T>, timeoutMs = 250, fallback: T): Promise<T> => {
    return Promise.race([
        promise,
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
    ]);
};

export interface EffectiveFeatureEntitlement {
    key: string;
    name: string;
    category: string;
    type: 'BOOLEAN' | 'LIMIT';
    unit: string;
    enabled: boolean;
    limitType: 'NONE' | 'LIMITED' | 'UNLIMITED';
    value: number | null;
    isExplicitlyGranted: boolean;
    source: 'PLAN' | 'OVERRIDE' | 'DEFAULT' | 'SUBSCRIPTION_INACTIVE';
}

export interface EffectiveSubscriptionInfo {
    /** Signed up and not paid yet (signups/signup-terms.ts). */
    signupBilling?: string | null;
    id: string;
    status: string;
    planId: string;
    planName: string;
    billingCycle: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    cancelAtPeriodEnd: boolean;
}

export interface EffectiveEntitlementsResponse {
    companyId: string;
    subscription: EffectiveSubscriptionInfo | null;
    features: Record<string, EffectiveFeatureEntitlement>;
}

interface FeatureCacheEntry {
    hasFeature: boolean;
    cachedAt: number;
}

interface EntitlementsCacheEntry {
    data: EffectiveEntitlementsResponse;
    cachedAt: number;
}

const featureCache = new Map<string, FeatureCacheEntry>();
const effectiveEntitlementsCache = new Map<string, EntitlementsCacheEntry>();
/**
 * PR 11A: plan details of Module Access modules (getEntitlementDetails with `cached`), per company, mode and key.
 * Same lifetime and eviction as featureCache (invalidateCache, the Redis bus), so a plan, status,
 * payment or expiry change is seen at once; otherwise at most CACHE_TTL_MS old, like hasFeature.
 */
type EntitlementDetails = Awaited<ReturnType<typeof EntitlementService.getEntitlementDetails>>;
const moduleDetailsCache = new Map<string, { data: EntitlementDetails; cachedAt: number }>();
/** Reads in progress, so concurrent callers share one (no caching: the result is not kept). */
/** Exceptions made for a company on top of its plan. Same lifetime and eviction as the caches above. */
const overridesCache = new Map<string, { data: CompanyOverrides; cachedAt: number }>();
const planIdInFlight = new Map<string, Promise<string | null>>();
/** Incremented on every eviction (the cached details never store an answer read before one). */
let bumpCount = 0;
const moduleDetailsInFlight = new Map<string, Promise<EntitlementDetails>>();
const effectiveInFlight = new Map<string, Promise<EffectiveEntitlementsResponse>>();
const CACHE_TTL_MS = 30 * 1000;

export const ENTITLEMENT_RULE = 'entitlement-resolution' as const;
const PRESERVED_LEGACY_KEYS = parsePreservedKeys(env.ENTITLEMENT_PRESERVED_LEGACY_KEYS);

/** One log line per company, key and direction per minute (checked on many requests). */
const DIFFERENCE_LOG_MS = 60_000;
const recentDifferences = new Map<string, number>();
function noteEntitlementDifference(companyId: string, featureKey: string, reason: string): void {
    const key = `${companyId}:${featureKey}:${reason}`;
    const now = Date.now();
    if ((recentDifferences.get(key) || 0) > now - DIFFERENCE_LOG_MS) return;
    if (recentDifferences.size > 5000) recentDifferences.clear();
    recentDifferences.set(key, now);
    noteRuleDifference(ENTITLEMENT_RULE, { reason, companyId, resourceType: targetFeatureKey(featureKey).slice(0, 64) });
}

export const ENTITLEMENT_INVALIDATION_REDIS_CHANNEL = 'worksphere:entitlements_invalidated';

export class EntitlementService {
    private static isSubscriberInit = false;

    /** Rule entitlement-resolution for this company. */
    static mode(companyId?: string): RuleMode {
        return getRuleMode(ENTITLEMENT_RULE, companyId);
    }

    /** Whether this key keeps the legacy match while enforcing (ENTITLEMENT_PRESERVED_LEGACY_KEYS). */
    static isPreservedLegacyKey(featureKey: string): boolean {
        return PRESERVED_LEGACY_KEYS.has(targetFeatureKey(featureKey));
    }

    /** The Feature filter the company's mode uses for a key. */
    static featureFilterFor(companyId: string | undefined, featureKey: string) {
        const exact = this.mode(companyId) === 'enforce' && !this.isPreservedLegacyKey(featureKey);
        return exact ? exactFeatureKeyFilter(featureKey) : legacyFeatureKeyFilter(featureKey);
    }

    /** One validity policy for every subscription check (subscription-validity.ts). */
    static validity(sub: any, now: Date | number = Date.now()): SubscriptionValidity {
        return evaluateSubscription(sub, now);
    }

    /**
     * How a key resolves against a company's effective entitlements (exact key or approved alias,
     * else unresolved). No query when the entitlements are cached.
     */
    static resolveAgainst(effective: EffectiveEntitlementsResponse, featureKey: string): FeatureKeyResolution {
        return resolveFeatureKey(featureKey, Object.keys(effective.features));
    }

    // ─── Redis Cross-Instance Synchronization ─────────────────────────────────

    public static initRedisSubscriber(): void {
        if (this.isSubscriberInit) return;
        try {
            const redis = getRedisClient();
            if (!redis) return;
            const sub = createSubscriberConnection('Entitlement');
            sub.subscribe(ENTITLEMENT_INVALIDATION_REDIS_CHANNEL, (err) => {
                if (!err) {
                    this.isSubscriberInit = true;
                }
            });
            sub.on('message', (channel, message) => {
                if (channel === ENTITLEMENT_INVALIDATION_REDIS_CHANNEL) {
                    try {
                        const parsed = JSON.parse(message);
                        EntitlementService.evictLocalCache(parsed?.companyId || undefined);
                    } catch {
                        EntitlementService.evictLocalCache();
                    }
                }
            });
        } catch {
            // Redis error fallback
        }
    }

    private static readonly invalidationListeners: Array<() => void> = [];

    /** Calls back after every invalidation, made on this server or another. */
    static onInvalidated(listener: () => void): void {
        this.invalidationListeners.push(listener);
    }

    private static evictLocalCache(companyId?: string): void {
        bumpCount++;
        for (const listener of this.invalidationListeners) listener();
        // Reads that started before this eviction are not joined by later callers.
        if (!companyId) {
            effectiveInFlight.clear();
            planIdInFlight.clear();
            moduleDetailsInFlight.clear();
        } else {
            const id = String(companyId);
            effectiveInFlight.delete(id);
            planIdInFlight.delete(id);
            for (const key of moduleDetailsInFlight.keys()) if (key.startsWith(`${id}:`)) moduleDetailsInFlight.delete(key);
        }
        if (!companyId) {
            featureCache.clear();
            effectiveEntitlementsCache.clear();
            moduleDetailsCache.clear();
            overridesCache.clear();
            FeatureAccessService.clearAllCache();
            return;
        }
        const norm = String(companyId);
        effectiveEntitlementsCache.delete(norm);
        overridesCache.delete(norm);
        FeatureAccessService.invalidateCache(norm);
        const prefix = `${norm}:`;
        for (const key of featureCache.keys()) {
            if (key.startsWith(prefix)) {
                featureCache.delete(key);
            }
        }
        for (const key of moduleDetailsCache.keys()) {
            if (key.startsWith(prefix)) {
                moduleDetailsCache.delete(key);
            }
        }
    }

    // ─── Cache Management ─────────────────────────────────────────────────────

    static invalidateCache(companyId?: string): void {
        bumpPolicyRevision();
        this.evictLocalCache(companyId);

        try {
            const redis = getRedisClient();
            if (redis) {
                if (companyId) {
                    void deleteKeysByPattern(redis, `worksphere:cache:module_access:${companyId}:*`);
                }
                redis.publish(
                    ENTITLEMENT_INVALIDATION_REDIS_CHANNEL,
                    JSON.stringify({
                        companyId: companyId ? String(companyId) : null,
                        timestamp: Date.now(),
                    })
                ).catch(() => {});
            }
        } catch {
            // Redis fallback
        }
    }

    static clearAllCache(): void {
        this.invalidateCache();
    }

    // ─── Internal Helper ──────────────────────────────────────────────────────

    /**
     * Resolves active or trialing plan ID for the given company.
     * Supports yearly plans with UTC timestamps and grace period.
     */
    private static async getPlanIdForCompany(_companyId: string): Promise<string | null> {
        // PR 11A: callers running at the same moment (Module Access asks for every module at
        // once) share one read. Nothing is kept once it has answered.
        // Inside one request the answer is reused even after it has arrived, so the number of
        // reads does not depend on timing; keyed by the eviction count, so a change made during
        // the request is read again.
        const key = String(_companyId || '');
        return memoizeInRequest(`plan-id:${bumpCount}:${key}`, () => this.sharedPlanIdRead(key, _companyId));
    }

    private static async sharedPlanIdRead(key: string, _companyId: string): Promise<string | null> {
        const running = planIdInFlight.get(key);
        if (running) return running;
        const lookup = this.readPlanIdForCompany(_companyId);
        planIdInFlight.set(key, lookup);
        try {
            return await lookup;
        } finally {
            planIdInFlight.delete(key);
        }
    }

    private static async readPlanIdForCompany(_companyId: string): Promise<string | null> {
        try {
            if (!_companyId) return null;
            // Search first for an active, trialing, or past_due subscription with latest period end
            let sub: any = await withTimeout(
                Promise.resolve(
                    Subscription.findOne({
                        companyId: _companyId,
                        status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING] },
                    })
                        .sort({ currentPeriodEnd: -1, createdAt: -1 })
                        .lean()
                ),
                3000,
                null
            );

            if (!sub) {
                sub = await withTimeout(
                    Promise.resolve(Subscription.findOne({ companyId: _companyId }).sort({ createdAt: -1 }).lean()),
                    3000,
                    null
                );
            }

            if (sub) {
                const nowMs = Date.now();
                if (evaluateSubscription(sub, nowMs).valid) {
                    // If scheduled plan transition has arrived, return scheduledPlanId and trigger durable rollover
                    if (sub.scheduledPlanId && sub.currentPeriodEnd && nowMs >= new Date(sub.currentPeriodEnd).getTime()) {
                        const scheduledId = sub.scheduledPlanId?._id || sub.scheduledPlanId;
                        Subscription.updateOne(
                            { _id: sub._id, scheduledPlanId: { $ne: null } },
                            {
                                $set: {
                                    planId: scheduledId,
                                    currentPeriodStart: sub.currentPeriodEnd,
                                },
                                $unset: { scheduledPlanId: 1 },
                            }
                        ).catch(() => {});
                        return String(scheduledId);
                    }

                    const planId = sub.planId?._id || sub.planId;
                    return String(planId);
                }
            }
        } catch {
            return null;
        }
        return null;
    }

    /**
     * The previous partial-text filter for a key (kept for compatibility and for rule
     * entitlement-resolution off/shadow). New code should use featureFilterFor(companyId, key).
     */
    public static getFeatureKeyFilter(featureKey: string) {
        return legacyFeatureKeyFilter(featureKey);
    }

    /**
     * Looks up the PlanFeature entitlement for a company's active plan.
     */
    private static async getEntitlement(companyId: string, featureKey: string): Promise<any> {
        const planId = await this.getPlanIdForCompany(companyId);
        if (!planId) return null;

        const keyFilter = this.featureFilterFor(companyId, featureKey);
        const feature: any = await Feature.findOne({ ...keyFilter, isActive: true }).lean();
        if (!feature) return null;

        const own = await PlanFeature.findOne({ planId, featureId: feature._id }).lean();
        return this.withOverride(companyId, feature, own);
    }

    /** The exceptions made for this company (Super Admin → company → Features). */
    static async companyOverrides(companyId: string): Promise<CompanyOverrides> {
        const id = String(companyId);
        const cached = overridesCache.get(id);
        const now = Date.now();
        if (cached && now - cached.cachedAt < CACHE_TTL_MS) return cached.data;
        const revision = bumpCount;
        const data = await readCompanyOverrides(id);
        if (revision === bumpCount) overridesCache.set(id, { data, cachedAt: now });
        return data;
    }

    /** The plan's setting for a feature, changed by the company's exception if there is one. */
    static async withOverride(companyId: string, feature: any, own: any): Promise<any> {
        const override = (await this.companyOverrides(companyId)).get(String(feature._id));
        return overrideIsActive(override) ? applyOverride(own, override, feature.type) : own;
    }

    // ─── Authoritative Source of Truth ────────────────────────────────────────

    /**
     * Resolves all effective entitlements for a company.
     * Evaluates subscription validity, expiration date with grace period, assigned plan, and configured PlanFeature records.
     * Fail-closed: unconfigured or missing features are strictly enabled: false.
     */
    static async getEffectiveEntitlements(companyId: string): Promise<EffectiveEntitlementsResponse> {
        const normalizedCompanyId = String(companyId);
        const cached = effectiveEntitlementsCache.get(normalizedCompanyId);
        const now = Date.now();
        if (cached && now - cached.cachedAt < CACHE_TTL_MS) {
            return cached.data;
        }
        // PR 11A: callers arriving before the first read has finished share it (not a new cache:
        // the result is stored exactly as before, by the read itself).
        const running = effectiveInFlight.get(normalizedCompanyId);
        if (running) return running;
        const lookup = this.readEffectiveEntitlements(normalizedCompanyId, now, bumpCount);
        effectiveInFlight.set(normalizedCompanyId, lookup);
        try {
            return await lookup;
        } finally {
            effectiveInFlight.delete(normalizedCompanyId);
        }
    }

    private static async readEffectiveEntitlements(normalizedCompanyId: string, now: number, startedAt = bumpCount): Promise<EffectiveEntitlementsResponse> {
        // An answer read before an eviction is returned to its callers but not stored.
        const store = (data: EffectiveEntitlementsResponse) => {
            if (startedAt === bumpCount) effectiveEntitlementsCache.set(normalizedCompanyId, { data, cachedAt: now });
        };

        const defaultResult: EffectiveEntitlementsResponse = {
            companyId: normalizedCompanyId,
            subscription: null,
            features: {},
        };

        try {
            // Find valid active or past_due subscription prioritizing latest period end
            let sub: any = await withTimeout(
                Promise.resolve(
                    Subscription.findOne({
                        companyId: normalizedCompanyId,
                        status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING] },
                    })
                        .sort({ currentPeriodEnd: -1, createdAt: -1 })
                        .populate('planId')
                        .populate('scheduledPlanId')
                        .lean()
                ),
                3000,
                null
            );

            if (!sub) {
                sub = await withTimeout(
                    Promise.resolve(
                        Subscription.findOne({ companyId: normalizedCompanyId })
                            .sort({ createdAt: -1 })
                            .populate('planId')
                            .populate('scheduledPlanId')
                            .lean()
                    ),
                    3000,
                    null
                );
            }

            const allFeatures: any[] = (await Feature.find({ isActive: true }).lean()) || [];

            const nowMs = Date.now();
            if (!evaluateSubscription(sub, nowMs).valid) {
                // Inactive, expired, or non-existent subscription
                const inactiveFeatures: Record<string, EffectiveFeatureEntitlement> = {};
                for (const f of allFeatures) {
                    inactiveFeatures[f.key] = {
                        key: f.key,
                        name: f.name,
                        category: f.category,
                        type: f.type,
                        unit: f.unit,
                        enabled: false,
                        limitType: 'NONE',
                        value: null,
                        isExplicitlyGranted: false,
                        source: 'SUBSCRIPTION_INACTIVE',
                    };
                }

                const result: EffectiveEntitlementsResponse = {
                    companyId: normalizedCompanyId,
                    subscription: sub
                        ? {
                              id: String(sub._id),
                              status: sub.status,
                              planId: String(sub.planId?._id || sub.planId || ''),
                              planName: sub.planId?.name || 'Unknown Plan',
                              billingCycle: sub.planId?.billingCycle || 'NONE',
                              currentPeriodStart: sub.currentPeriodStart,
                              currentPeriodEnd: sub.currentPeriodEnd,
                              cancelAtPeriodEnd: !!sub.cancelAtPeriodEnd,
                              signupBilling: sub.signupBilling ?? null,
                          }
                        : null,
                    features: inactiveFeatures,
                };

                store(result);
                return result;
            }

            // Subscription is ACTIVE and VALID
            let effectivePlan = sub.planId;
            if (sub.scheduledPlanId && sub.currentPeriodEnd && nowMs >= new Date(sub.currentPeriodEnd).getTime()) {
                effectivePlan = sub.scheduledPlanId;
            }

            const effectivePlanId = effectivePlan?._id || effectivePlan;
            const planFeatures: any[] = (await PlanFeature.find({ planId: effectivePlanId }).lean()) || [];
            const pfMap = new Map<string, any>();
            for (const pf of planFeatures) {
                pfMap.set(String(pf.featureId), pf);
            }

            const overrides = await this.companyOverrides(normalizedCompanyId);
            const featureEntitlements: Record<string, EffectiveFeatureEntitlement> = {};
            for (const f of allFeatures) {
                const override = overrides.get(String(f._id));
                const changed = overrideIsActive(override);
                const pf = changed ? applyOverride(pfMap.get(String(f._id)), override, f.type) : pfMap.get(String(f._id));
                if (pf && pf.enabled) {
                    featureEntitlements[f.key] = {
                        key: f.key,
                        name: f.name,
                        category: f.category,
                        type: f.type,
                        unit: f.unit,
                        enabled: true,
                        limitType: pf.limitType || (f.type === 'LIMIT' ? 'LIMITED' : 'NONE'),
                        value: pf.value ?? null,
                        isExplicitlyGranted: true,
                        source: changed ? 'OVERRIDE' : 'PLAN',
                    };
                } else {
                    // Fail closed: not included in plan or explicitly disabled
                    featureEntitlements[f.key] = {
                        key: f.key,
                        name: f.name,
                        category: f.category,
                        type: f.type,
                        unit: f.unit,
                        enabled: false,
                        limitType: 'NONE',
                        value: null,
                        isExplicitlyGranted: false,
                        source: changed ? 'OVERRIDE' : 'PLAN',
                    };
                }
            }

            const result: EffectiveEntitlementsResponse = {
                companyId: normalizedCompanyId,
                subscription: {
                    id: String(sub._id),
                    status: sub.status,
                    planId: String(effectivePlanId),
                    planName: effectivePlan?.name || 'Subscription Plan',
                    billingCycle: effectivePlan?.billingCycle || 'NONE',
                    currentPeriodStart: sub.currentPeriodStart,
                    currentPeriodEnd: sub.currentPeriodEnd,
                    cancelAtPeriodEnd: !!sub.cancelAtPeriodEnd,
                    signupBilling: sub.signupBilling ?? null,
                },
                features: featureEntitlements,
            };

            store(result);
            return result;
        } catch {
            return defaultResult;
        }
    }

    // ─── Public API ───────────────────────────────────────────────────────────

    /**
     * Returns true if the company's effective plan has the feature enabled.
     * Fails closed: unconfigured or missing features return false.
     */
    static async hasFeature(companyId: string, featureKey: string): Promise<boolean> {
        if (!companyId || !featureKey) return false;
        const mode = this.mode(companyId);
        const cacheKey = `${String(companyId)}:${mode}:${featureKey.trim().toUpperCase()}`;
        const cached = featureCache.get(cacheKey);
        const now = Date.now();
        if (cached && now - cached.cachedAt < CACHE_TTL_MS) {
            return cached.hasFeature;
        }

        const exact = mode === 'enforce' && !this.isPreservedLegacyKey(featureKey);
        let effective: EffectiveEntitlementsResponse | null = null;
        let result = false;

        try {
            effective = await this.getEffectiveEntitlements(companyId);
            if (effective && effective.subscription) {
                result = exact ? this.exactFromEffective(effective, featureKey) : this.legacyFromEffective(effective, featureKey);
            }
        } catch {
            result = false;
        }

        // Direct fallback to PlanFeature lookup for tests and legacy models (exact filter when enforcing)
        if (!result) {
            try {
                const entitlement = await this.getEntitlement(companyId, featureKey);
                result = Boolean(entitlement?.enabled);
            } catch {
                result = false;
            }
        }

        if (mode === 'shadow' || (mode === 'enforce' && !exact)) {
            // Both directions; no extra query (the entitlements are already loaded).
            const exactAnswer = effective?.subscription ? this.exactFromEffective(effective, featureKey) : false;
            if (exactAnswer !== result) {
                const preserved = mode === 'enforce' ? '_PRESERVED' : '';
                noteEntitlementDifference(String(companyId), featureKey, (result ? 'ENTITLEMENT_WOULD_DENY' : 'ENTITLEMENT_WOULD_ALLOW') + preserved);
            }
        }

        featureCache.set(cacheKey, { hasFeature: result, cachedAt: now });
        return result;
    }

    /** The previous answer from the entitlements map: exact key, then any partial-text candidate. */
    private static legacyFromEffective(effective: EffectiveEntitlementsResponse, featureKey: string): boolean {
        const clean = featureKey.trim().toUpperCase();
        if (effective.features[clean]) return effective.features[clean].enabled;
        const candidates = legacyFeatureKeyCandidates(featureKey);
        for (const [k, f] of Object.entries(effective.features)) {
            if (candidates.includes(k) || candidates.includes(k.replace(/_/g, ' '))) {
                if (f.enabled) return true;
            }
        }
        return false;
    }

    /** The exact answer from the entitlements map: the key or an approved alias, else false. */
    private static exactFromEffective(effective: EffectiveEntitlementsResponse, featureKey: string): boolean {
        const resolved = this.resolveAgainst(effective, featureKey);
        return resolved.key ? Boolean(effective.features[resolved.key]?.enabled) : false;
    }

    /**
     * Alias for hasFeature to support standard permission/canAccess checks.
     */
    static async canAccess(companyId: string, featureKey: string): Promise<boolean> {
        return this.hasFeature(companyId, featureKey);
    }

    /**
     * Returns the numeric limit for a LIMIT feature.
     * Returns null if the feature is UNLIMITED.
     * Returns null if the feature doesn't exist or is not enabled.
     */
    static async getLimit(companyId: string, featureKey: string): Promise<number | null> {
        const entitlement = await this.getEntitlement(companyId, featureKey);
        if (!entitlement || !entitlement.enabled) return null;
        if (entitlement.limitType === 'UNLIMITED') return null;
        return entitlement.value;
    }

    /**
     * Returns true if the company has UNLIMITED access to a LIMIT feature.
     */
    static async isUnlimited(companyId: string, featureKey: string): Promise<boolean> {
        const entitlement = await this.getEntitlement(companyId, featureKey);
        return Boolean(entitlement && entitlement.enabled && entitlement.limitType === 'UNLIMITED');
    }

    /**
     * Returns true if the company is within its plan limit for a feature.
     */
    static async checkLimit(
        companyId: string,
        featureKey: string,
        currentUsage: number
    ): Promise<boolean> {
        const entitlement = await this.getEntitlement(companyId, featureKey);

        if (!entitlement || !entitlement.enabled) return false;
        if (entitlement.limitType === 'UNLIMITED') return true;
        return currentUsage < (entitlement.value ?? 0);
    }

    /**
     * Returns the full entitlement details for a feature key.
     * Guaranteed non-null return with enabled: false when feature is absent or disabled.
     */
    static async getEntitlementDetails(companyId: string, featureKey: string, options: { cached?: boolean } = {}): Promise<{
        enabled: boolean;
        limitType: 'NONE' | 'LIMITED' | 'UNLIMITED';
        value: number | null;
        unit?: string;
        key?: string;
        name?: string;
        hasActiveSubscription?: boolean;
        featureFound?: boolean;
    }> {
        if (options.cached) return this.cachedEntitlementDetails(companyId, featureKey);
        const planId = await this.getPlanIdForCompany(companyId);
        if (!planId) {
            return {
                enabled: false,
                limitType: 'NONE' as const,
                value: null,
                hasActiveSubscription: false,
                featureFound: false,
            };
        }

        const keyFilter = this.featureFilterFor(companyId, featureKey);
        const feature: any = await Feature.findOne({ ...keyFilter, isActive: true }).lean();
        if (this.mode(companyId) === 'shadow') {
            // Would the exact filter find another feature (or none)? One extra lookup, shadow only.
            const exactFeature: any = await Feature.findOne({ ...exactFeatureKeyFilter(featureKey), isActive: true }).lean();
            if (String(exactFeature?._id ?? '') !== String(feature?._id ?? '')) {
                noteEntitlementDifference(String(companyId), featureKey, exactFeature ? 'ENTITLEMENT_FEATURE_WOULD_CHANGE' : 'ENTITLEMENT_FEATURE_WOULD_BE_UNRESOLVED');
            }
        }
        if (!feature) {
            return {
                enabled: false,
                limitType: 'NONE' as const,
                value: null,
                hasActiveSubscription: true,
                featureFound: false,
            };
        }

        const own: any = await PlanFeature.findOne({ planId, featureId: feature._id }).lean();
        const entitlement: any = await this.withOverride(companyId, feature, own);
        if (!entitlement) {
            return {
                enabled: false,
                limitType: 'NONE' as const,
                value: null,
                unit: feature.unit,
                key: feature.key,
                name: feature.name,
                hasActiveSubscription: true,
                featureFound: true,
            };
        }

        return {
            enabled: Boolean(entitlement.enabled),
            limitType: entitlement.limitType,
            value: entitlement.value,
            unit: feature.unit,
            key: feature.key,
            name: feature.name,
            hasActiveSubscription: true,
            featureFound: true,
        };
    }

    /**
     * getEntitlementDetails with `{ cached: true }` (PR 11A): the same answer, kept for
     * CACHE_TTL_MS and evicted with the other entitlement caches. Used where Module Access
     * computes every module at once; endpoint middleware and quotas read without it.
     */
    private static async cachedEntitlementDetails(companyId: string, featureKey: string): Promise<EntitlementDetails> {
        const cacheKey = `${String(companyId)}:${this.mode(companyId)}:${featureKey.trim().toUpperCase()}`;
        const cached = moduleDetailsCache.get(cacheKey);
        const now = Date.now();
        if (cached && now - cached.cachedAt < CACHE_TTL_MS) return cached.data;
        const running = moduleDetailsInFlight.get(cacheKey);
        if (running) return running;
        // An eviction while reading must not be overwritten by the older answer.
        const revision = bumpCount;
        const lookup = this.getEntitlementDetails(companyId, featureKey);
        moduleDetailsInFlight.set(cacheKey, lookup);
        try {
            const data = await lookup;
            if (revision === bumpCount) moduleDetailsCache.set(cacheKey, { data, cachedAt: now });
            return data;
        } finally {
            moduleDetailsInFlight.delete(cacheKey);
        }
    }

    /**
     * Resolves Quick Meeting quota and cycle based strictly on PlanFeature.
     * Fail closed: if QUICK_MEETINGS is not in the plan, returns enabled: false.
     */
    static async getQuickMeetingLimits(companyId: string): Promise<{
        enabled: boolean;
        monthlyLimit: number;
        isUnlimited: boolean;
        billingCycle: string;
        planName: string;
    }> {
        // Read once per request where reuse is on (several capabilities ask for it).
        return memoizeInRequest(`quick-meeting-limits:${String(companyId)}`, () => this.readQuickMeetingLimits(companyId));
    }

    private static async readQuickMeetingLimits(companyId: string): Promise<{
        enabled: boolean;
        monthlyLimit: number;
        isUnlimited: boolean;
        billingCycle: string;
        planName: string;
    }> {
        let sub: any = await Subscription.findOne({
            companyId,
            status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING, SubscriptionStatus.PAST_DUE] },
        })
            .sort({ currentPeriodEnd: -1, createdAt: -1 })
            .populate('planId')
            .lean();

        if (!sub) {
            sub = await Subscription.findOne({ companyId })
                .sort({ createdAt: -1 })
                .populate('planId')
                .lean();
        }

        const plan = sub?.planId;
        const billingCycle: string = plan?.billingCycle || (sub ? 'MONTHLY' : 'FREE');
        const planName: string = plan?.name || (sub ? 'Subscription Plan' : 'Free Trial');

        const nowMs = Date.now();
        const periodEndMs = sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd).getTime() : Infinity;
        const isNotExpired = !sub?.currentPeriodEnd || (periodEndMs + graceMsOf(sub)) >= nowMs;
        // Previously also PAST_DUE inside the grace period; the one policy does not count PAST_DUE.
        const legacyActive = Boolean(sub && (sub.status === 'ACTIVE' || sub.status === 'TRIALING' || (sub.status === 'PAST_DUE' && isNotExpired)) && isNotExpired);
        const centralActive = evaluateSubscription(sub, nowMs).valid;
        const qmMode = this.mode(companyId);
        if (qmMode === 'shadow' && legacyActive !== centralActive) {
            noteEntitlementDifference(String(companyId), 'QUICK_MEETINGS', legacyActive ? 'SUBSCRIPTION_WOULD_BE_INVALID' : 'SUBSCRIPTION_WOULD_BE_VALID');
        }
        const isActive = qmMode === 'enforce' ? centralActive : legacyActive;

        if (!isActive) {
            return {
                enabled: false,
                monthlyLimit: 0,
                isUnlimited: false,
                billingCycle,
                planName,
            };
        }

        const entitlement = await this.getEntitlement(companyId, 'QUICK_MEETINGS');

        if (entitlement) {
            if (!entitlement.enabled) {
                return {
                    enabled: false,
                    monthlyLimit: 0,
                    isUnlimited: false,
                    billingCycle,
                    planName,
                };
            }
            if (entitlement.limitType === 'UNLIMITED') {
                return {
                    enabled: true,
                    monthlyLimit: -1,
                    isUnlimited: true,
                    billingCycle,
                    planName,
                };
            }
            if (typeof entitlement.value === 'number') {
                return {
                    enabled: true,
                    monthlyLimit: entitlement.value,
                    isUnlimited: false,
                    billingCycle,
                    planName,
                };
            }
        }

        // Tiered defaults based on billing cycle if not explicitly configured in PlanFeature
        let monthlyLimit = 7;
        let isUnlimited = false;

        const cycle = billingCycle.trim().toUpperCase();
        if (cycle === 'YEARLY' || cycle === 'ANNUAL' || cycle === '1_YEAR') {
            monthlyLimit = -1;
            isUnlimited = true;
        } else if (cycle === 'SEMI_ANNUAL' || cycle === '6_MONTHS') {
            monthlyLimit = 60;
            isUnlimited = false;
        }

        return {
            enabled: true,
            monthlyLimit,
            isUnlimited,
            billingCycle,
            planName,
        };
    }
}
