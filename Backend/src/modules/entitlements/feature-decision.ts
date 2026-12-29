/**
 * Feature availability decision (PR 10I). Pure: the caller supplies what each layer decided,
 * using the existing services; this only orders them and names the result.
 *
 * Layers, in order (the first that refuses decides):
 *   1 subscription currently valid       SUBSCRIPTION_EXPIRED      → SUBSCRIPTION_INACTIVE
 *   2 feature configured in the catalogue FEATURE_CONFIGURATION_MISSING → PENDING_CONFIGURATION
 *   3 subscription includes the feature  PLAN_UPGRADE_REQUIRED     → UNAVAILABLE_UNDER_PLAN
 *   4 company settings could be read     FEATURE_CONFIGURATION_UNAVAILABLE → TEMPORARILY_UNAVAILABLE
 *   5 company feature enabled            FEATURE_DISABLED_BY_ADMIN → DISABLED_BY_COMPANY
 *   6 module available to the member     MODULE_ACCESS_RESTRICTED  → RESTRICTED_BY_PERMISSIONS
 *   7 the member's permission            INSUFFICIENT_PERMISSION   → RESTRICTED_BY_PERMISSIONS
 *   8 quota available                    QUOTA_LIMIT_REACHED       → LIMIT_REACHED
 *
 * Subscription entitlement and employee authorization stay separate: a valid subscription that
 * includes a feature is never permission to use it (layers 6–7 still apply), and an individual
 * grant never opens what layers 1–5 closed. Resource authorization (who may edit THIS project)
 * is not decided here; the access engine decides it per resource.
 * A layer given as `undefined` was not evaluated (for example no member for a company view).
 */

export type FeatureState =
    | 'ENABLED'
    | 'SUBSCRIPTION_INACTIVE'
    | 'PENDING_CONFIGURATION'
    | 'UNAVAILABLE_UNDER_PLAN'
    | 'TEMPORARILY_UNAVAILABLE'
    | 'DISABLED_BY_COMPANY'
    | 'RESTRICTED_BY_PERMISSIONS'
    | 'LIMIT_REACHED';

export type FeatureReason =
    | 'SUBSCRIPTION_EXPIRED'
    | 'FEATURE_CONFIGURATION_MISSING'
    | 'PLAN_UPGRADE_REQUIRED'
    | 'FEATURE_CONFIGURATION_UNAVAILABLE'
    | 'FEATURE_DISABLED_BY_ADMIN'
    | 'MODULE_ACCESS_RESTRICTED'
    | 'INSUFFICIENT_PERMISSION'
    | 'QUOTA_LIMIT_REACHED';

export interface FeatureLayers {
    subscriptionValid: boolean;
    /** false: the entitlement key resolves to no feature; undefined: no entitlement needed. */
    configured?: boolean;
    /** The plan includes it (as currently enforced); undefined: no entitlement needed. */
    planIncluded?: boolean;
    settingsAvailable?: boolean;
    /** The company toggle; undefined: the feature has no toggle. */
    companyEnabled?: boolean;
    moduleAllowed?: boolean;
    permissionHeld?: boolean;
    quotaAvailable?: boolean;
}

export interface FeatureDecision {
    available: boolean;
    state: FeatureState;
    reason: FeatureReason | null;
    /** Plain text for members; never plan names, prices or billing details. */
    message: string | null;
}

export const FEATURE_MESSAGES: Record<FeatureReason, string> = {
    SUBSCRIPTION_EXPIRED: "This feature is unavailable because your company's subscription is not active.",
    FEATURE_CONFIGURATION_MISSING: 'This feature is not configured for your company yet.',
    PLAN_UPGRADE_REQUIRED: "This feature is unavailable under your company's current subscription.",
    FEATURE_CONFIGURATION_UNAVAILABLE: 'This feature is temporarily unavailable. Please try again shortly.',
    FEATURE_DISABLED_BY_ADMIN: 'This feature is disabled by your Company Admin.',
    MODULE_ACCESS_RESTRICTED: 'Your Company Admin has not given you access to this feature.',
    INSUFFICIENT_PERMISSION: 'You do not have permission to use this feature.',
    QUOTA_LIMIT_REACHED: 'Your company has reached its limit for this feature.',
};

const STATE_OF: Record<FeatureReason, FeatureState> = {
    SUBSCRIPTION_EXPIRED: 'SUBSCRIPTION_INACTIVE',
    FEATURE_CONFIGURATION_MISSING: 'PENDING_CONFIGURATION',
    PLAN_UPGRADE_REQUIRED: 'UNAVAILABLE_UNDER_PLAN',
    FEATURE_CONFIGURATION_UNAVAILABLE: 'TEMPORARILY_UNAVAILABLE',
    FEATURE_DISABLED_BY_ADMIN: 'DISABLED_BY_COMPANY',
    MODULE_ACCESS_RESTRICTED: 'RESTRICTED_BY_PERMISSIONS',
    INSUFFICIENT_PERMISSION: 'RESTRICTED_BY_PERMISSIONS',
    QUOTA_LIMIT_REACHED: 'LIMIT_REACHED',
};

const refuse = (reason: FeatureReason): FeatureDecision => ({ available: false, state: STATE_OF[reason], reason, message: FEATURE_MESSAGES[reason] });

export function decideFeature(layers: FeatureLayers): FeatureDecision {
    if (!layers.subscriptionValid) return refuse('SUBSCRIPTION_EXPIRED');
    if (layers.configured === false && layers.planIncluded !== true) return refuse('FEATURE_CONFIGURATION_MISSING');
    if (layers.planIncluded === false) return refuse('PLAN_UPGRADE_REQUIRED');
    if (layers.settingsAvailable === false) return refuse('FEATURE_CONFIGURATION_UNAVAILABLE');
    if (layers.companyEnabled === false) return refuse('FEATURE_DISABLED_BY_ADMIN');
    if (layers.moduleAllowed === false) return refuse('MODULE_ACCESS_RESTRICTED');
    if (layers.permissionHeld === false) return refuse('INSUFFICIENT_PERMISSION');
    if (layers.quotaAvailable === false) return refuse('QUOTA_LIMIT_REACHED');
    return { available: true, state: 'ENABLED', reason: null, message: null };
}

/** Module access denial codes (ModuleAccessService.denialReasons) as feature reasons. */
export function reasonFromModuleDenial(code: string | undefined, subscriptionValid: boolean): FeatureReason | null {
    switch (code) {
        case undefined:
        case null as any:
            return null;
        case 'PLAN_NOT_INCLUDED':
            return subscriptionValid ? 'PLAN_UPGRADE_REQUIRED' : 'SUBSCRIPTION_EXPIRED';
        case 'FEATURE_DISABLED_BY_COMPANY':
            return 'FEATURE_DISABLED_BY_ADMIN';
        default:
            return 'MODULE_ACCESS_RESTRICTED';
    }
}

export function decisionFromReason(reason: FeatureReason | null): FeatureDecision {
    return reason ? refuse(reason) : { available: true, state: 'ENABLED', reason: null, message: null };
}
