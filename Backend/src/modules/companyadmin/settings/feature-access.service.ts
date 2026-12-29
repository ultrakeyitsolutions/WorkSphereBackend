import { CompanySettings, DEFAULT_FEATURE_FLAGS } from './company-settings.model';
import { bumpPolicyRevision } from '../../access-control/access-context';
import { ICompanyFeatureFlags } from './company-settings.types';
import { EntitlementService } from '../../../services/entitlement.service';
import { AppError } from '../../../utils/AppError';
import { getRuleMode, noteRuleDifference } from '../../access-control/access-rules';
import { logger } from '../../../config/logger';

export type FeatureFlagKey = keyof ICompanyFeatureFlags;

export interface FeatureAccessResult {
    allowed: boolean;
    reason?: 'FEATURE_DISABLED' | 'FEATURE_DISABLED_BY_COMPANY' | 'PLAN_UPGRADE_REQUIRED' | 'COMPANY_NOT_FOUND' | 'FEATURE_CONFIGURATION_UNAVAILABLE';
    message?: string;
}

export const FEATURE_ENTITLEMENT_MAP: Record<FeatureFlagKey, string | null> = {
    enableLiveMonitoring: 'LIVE_MONITORING',
    enableDetailedMonitoring: 'DETAILED_MONITORING',
    enableQuickMeetings: 'QUICK_MEETINGS',
    enableChat: 'CHAT',
    enableAttendanceAdjustments: 'ADVANCED_TIME_TRACKING',
    enableTimesheets: 'ADVANCED_TIME_TRACKING',
    enableTaskAttachments: 'FILE_ATTACHMENTS',
    enableEscalations: null,
    enableManagerDashboard: null,
};

// In-memory cache for company settings (TTL 15 seconds)
interface CacheEntry {
    features: ICompanyFeatureFlags;
    cachedAt: number;
}

const settingsCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 15 * 1000;
/** Settings reads still running, shared by callers that ask for the same company at the same time. */
const settingsInFlight = new Map<string, Promise<any>>();
/** Incremented on every eviction. */
let evictions = 0;

/** Forgets a running read, unless a newer one has already taken its place. */
function forgetRead(key: string, read: Promise<any>): void {
    if (settingsInFlight.get(key) === read) settingsInFlight.delete(key);
}

function sharedSettingsRead(key: string, companyId: string): Promise<any> {
    const running = settingsInFlight.get(key);
    if (running) return running;
    const read: Promise<any> = (async () => CompanySettings.findOne({ companyId }).lean())();
    settingsInFlight.set(key, read);
    return read;
}

export class FeatureAccessService {
    /**
     * Clear memory cache for a company's feature flags (called on settings update)
     */
    static invalidateCache(companyId: string): void {
        bumpPolicyRevision();
        evictions++;
        settingsCache.delete(String(companyId));
        settingsInFlight.delete(String(companyId));
    }

    /**
     * Clear entire in-memory feature flag cache (called on subscriber reconnect or cache reset)
     */
    static clearAllCache(): void {
        bumpPolicyRevision();
        evictions++;
        settingsCache.clear();
        settingsInFlight.clear();
    }

    /**
     * The company's feature toggles. PR 10G, when they cannot be read (timeout or error):
     *   - the failure is never cached (the next request reads again);
     *   - rule entitlement-resolution enforced: every toggle is treated as OFF (fail closed);
     *   - off and shadow: the previous behaviour (defaults after a timeout, or all off with
     *     `failClosed` after an error); shadow logs that enforcing would close them.
     * A company without a settings document legitimately gets the defaults.
     */
    static async getCompanyFeatureFlags(
        companyId: string,
        options: { failClosed?: boolean } = {}
    ): Promise<ICompanyFeatureFlags> {
        return (await this.readFlags(companyId, options)).features;
    }

    /** As getCompanyFeatureFlags, and whether the settings could be read at all. */
    static async readFlags(
        companyId: string,
        options: { failClosed?: boolean } = {}
    ): Promise<{ features: ICompanyFeatureFlags; unavailable: boolean }> {
        const key = String(companyId);
        const cached = settingsCache.get(key);
        const now = Date.now();

        if (cached && now - cached.cachedAt < CACHE_TTL_MS) {
            return { features: cached.features, unavailable: false };
        }

        const allOff = () => {
            const disabled = {} as ICompanyFeatureFlags;
            for (const flag of Object.keys(DEFAULT_FEATURE_FLAGS) as FeatureFlagKey[]) disabled[flag] = false;
            return disabled;
        };
        const TIMEOUT = Symbol('timeout');
        let failure: 'TIMEOUT' | 'ERROR' | null = null;
        let settings: any = null;
        let timer: NodeJS.Timeout | undefined;
        const read = sharedSettingsRead(key, companyId);
        const startedAt = evictions;
        try {
            const result: any = await Promise.race([
                read,
                new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), 1500); }),
            ]);
            if (result === TIMEOUT) failure = 'TIMEOUT';
            else settings = result;
        } catch {
            failure = 'ERROR';
        } finally {
            if (timer) clearTimeout(timer);
            // Also after a timeout, so that the next request reads again instead of joining a stuck read.
            forgetRead(key, read);
        }

        if (!failure) {
            const features: ICompanyFeatureFlags = {
                ...DEFAULT_FEATURE_FLAGS,
                ...(settings?.features || {}),
            };
            // An answer read before an eviction is returned to its callers but not stored.
            if (startedAt === evictions) settingsCache.set(key, { features, cachedAt: now });
            return { features, unavailable: false };
        }

        const mode = getRuleMode('entitlement-resolution', key);
        logger.warn({ companyId: /^[a-f0-9]{24}$/i.test(key) ? key : '[not-an-id]', failure, mode }, '[FeatureAccess] Company settings could not be read');
        if (mode === 'enforce') return { features: allOff(), unavailable: true };
        noteRuleDifference('entitlement-resolution', { reason: 'SETTINGS_UNAVAILABLE_WOULD_CLOSE', companyId: key });
        // Previous behaviour: a timeout fell back to the defaults; an error to the defaults, or all off with failClosed.
        if (failure === 'ERROR' && options.failClosed) return { features: allOff(), unavailable: true };
        return { features: { ...DEFAULT_FEATURE_FLAGS }, unavailable: true };
    }

    /**
     * Multi-tier feature check:
     * 1. Check Company-level toggle in CompanySettings
     * 2. Check Plan-level Entitlement in Subscription
     */
    static async checkAccess(
        companyId: string,
        featureKey: FeatureFlagKey
    ): Promise<FeatureAccessResult> {
        if (!companyId) {
            return {
                allowed: false,
                reason: 'COMPANY_NOT_FOUND',
                message: 'Company context is missing.',
            };
        }

        // Tier 1: Check Plan Entitlement (Subscription validity & Plan Feature Inclusion)
        const entitlementKey = FEATURE_ENTITLEMENT_MAP[featureKey];
        if (entitlementKey) {
            const hasEntitlement = await EntitlementService.hasFeature(companyId, entitlementKey);
            if (!hasEntitlement) {
                return {
                    allowed: false,
                    reason: 'PLAN_UPGRADE_REQUIRED',
                    message: `Your current subscription plan does not include '${featureKey}'. Please upgrade your subscription.`,
                };
            }
        }

        // Tier 2: Check Company Feature Toggle
        const { features: companyFeatures, unavailable } = await this.readFlags(companyId, {
            failClosed: featureKey === 'enableManagerDashboard',
        });
        if (unavailable && getRuleMode('entitlement-resolution', String(companyId)) === 'enforce') {
            return {
                allowed: false,
                reason: 'FEATURE_CONFIGURATION_UNAVAILABLE',
                message: 'This feature is temporarily unavailable because your organization settings could not be loaded. Please try again shortly.',
            };
        }
        const isEnabledInCompany = companyFeatures[featureKey] ?? true;

        if (!isEnabledInCompany) {
            const message = featureKey === 'enableManagerDashboard'
                ? 'Manager Dashboard is currently disabled by your organization administrator.'
                : `The feature '${featureKey}' has been disabled in your company settings.`;
            return {
                allowed: false,
                reason: 'FEATURE_DISABLED_BY_COMPANY',
                message,
            };
        }

        return { allowed: true };
    }

    /**
     * Convenience method returning boolean
     */
    static async canAccess(companyId: string, featureKey: FeatureFlagKey): Promise<boolean> {
        const result = await this.checkAccess(companyId, featureKey);
        return result.allowed;
    }

    /**
     * Throws an AppError if feature is not accessible
     */
    static async assertAccess(companyId: string, featureKey: FeatureFlagKey): Promise<void> {
        const result = await this.checkAccess(companyId, featureKey);
        if (!result.allowed) {
            if (result.reason === 'PLAN_UPGRADE_REQUIRED') {
                throw AppError.forbidden(result.message || 'Feature not available in your subscription plan');
            }
            throw AppError.forbidden(result.message || 'Feature is disabled for this organization');
        }
    }
}
