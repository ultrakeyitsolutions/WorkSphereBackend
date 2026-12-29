/**
 * Decisions and reason codes of the centralized access engine (PR 8).
 *
 * Reason codes are the ones the existing services already return wherever one exists
 * (module access, feature access, manager workspace, manager permission gate, company
 * role); the few new ones name checks that had no code. Nothing here reads the database.
 */
import type {
    AccessDecision,
    AccessScope,
    AccessTraceStep,
    DecisionLayer,
    HttpRefusal,
    PublicAccessDecision,
} from './access.types';
import type { RuleMode } from './access-rules';

export const ACCESS_REASONS = [
    'ALLOWED',
    // Authentication, tenant and membership (auth.middleware, CompanyActorService)
    'NOT_AUTHENTICATED',
    'NO_COMPANY_CONTEXT',
    'OTHER_COMPANY',
    'NO_MEMBERSHIP',
    'MEMBERSHIP_NOT_ACTIVE',
    'ADMIN_ROLE_NOT_HELD_IN_COMPANY',
    'ROLE_NOT_HELD_IN_COMPANY',
    'ACCOUNT_INACTIVE',
    'COMPANY_INACTIVE',
    // Subscription, company features, modules (EntitlementService, FeatureAccessService, ModuleAccessService)
    'PLAN_NOT_INCLUDED',
    'PLAN_UPGRADE_REQUIRED',
    'LIMIT_REACHED',
    'FEATURE_DISABLED_BY_COMPANY',
    'FEATURE_ACCESS_DENIED',
    'MODULE_ACCESS_RESTRICTED',
    // Manager Workspace and manager permissions (evaluateManagerWorkspace, ManagerPermissionGate)
    'NO_WORKSPACE_GRANT',
    'NOT_A_MANAGER',
    'SUSPENDED',
    'SELF_REVIEW',
    'OUT_OF_SCOPE',
    'ASSIGNMENT_READ_ONLY',
    // Roles and permissions
    'INSUFFICIENT_ROLE',
    'NO_ROLE',
    'MISSING_PERMISSION',
    'PERMISSION_REVOKED',
    'PERMISSION_NOT_ACTIVE',
    'CLIENT_NEEDS_EXPLICIT_GRANT',
    // Resources
    'NOT_AUTHORIZED_FOR_RESOURCE',
    'CONFIDENTIAL_PROJECT',
    'RESOURCE_NOT_FOUND',
    'NOT_IMPLEMENTED',
    // Failures
    'LOOKUP_FAILED',
] as const;
export type AccessReason = (typeof ACCESS_REASONS)[number];

/**
 * What an ordinary user may be told. Plain language, no policy or resource details. The texts
 * follow the messages the existing endpoints already send.
 */
const PUBLIC_MESSAGES: Partial<Record<AccessReason, string>> = {
    NOT_AUTHENTICATED: 'Please sign in again.',
    NO_COMPANY_CONTEXT: 'Choose an organization first.',
    OTHER_COMPANY: 'This belongs to another organization.',
    NO_MEMBERSHIP: 'You no longer have access to this organization.',
    MEMBERSHIP_NOT_ACTIVE: 'You no longer have access to this organization.',
    ACCOUNT_INACTIVE: 'Your account is not active.',
    COMPANY_INACTIVE: 'Your organization account is not active.',
    PLAN_NOT_INCLUDED: 'Your organization\u2019s subscription does not include this.',
    PLAN_UPGRADE_REQUIRED: 'Your organization\u2019s subscription does not include this.',
    LIMIT_REACHED: 'Your organization has reached its subscription limit for this.',
    FEATURE_DISABLED_BY_COMPANY: 'Your organization administrator has turned this off.',
    FEATURE_ACCESS_DENIED: 'This is not available in your organization.',
    MODULE_ACCESS_RESTRICTED: 'Access to this module has been restricted for your account.',
    NO_WORKSPACE_GRANT: 'The Manager Workspace has not been enabled for you.',
    NOT_A_MANAGER: 'Only managers of this organization can do this.',
    SUSPENDED: 'Your manager access is suspended.',
    SELF_REVIEW: 'You cannot review your own request.',
    OUT_OF_SCOPE: 'This is outside your assigned scope.',
    ASSIGNMENT_READ_ONLY: 'Your assignment here is view only.',
    INSUFFICIENT_ROLE: 'Your role does not allow this.',
    NO_ROLE: 'Your account has no role in this organization.',
    MISSING_PERMISSION: 'You do not have permission to do this.',
    PERMISSION_REVOKED: 'Your administrator has turned this off for you.',
    PERMISSION_NOT_ACTIVE: 'This permission is not active yet.',
    CLIENT_NEEDS_EXPLICIT_GRANT: 'Clients need this to be granted by an administrator.',
    NOT_AUTHORIZED_FOR_RESOURCE: 'You do not have permission to do this.',
    CONFIDENTIAL_PROJECT: 'You do not have permission to do this.',
    RESOURCE_NOT_FOUND: 'Not found.',
    NOT_IMPLEMENTED: 'This is not available yet.',
    LOOKUP_FAILED: 'Access could not be checked. Try again.',
};

/**
 * Reasons that would reveal more than "no" to someone without access to the resource:
 * a confidential project's existence, or another company's record. Ordinary users see the
 * generic refusal instead.
 */
const MASKED_FOR_PUBLIC: ReadonlySet<AccessReason> = new Set(['CONFIDENTIAL_PROJECT', 'OTHER_COMPANY', 'OUT_OF_SCOPE']);

export const publicMessage = (reason: AccessReason | null): string | null =>
    reason && reason !== 'ALLOWED' ? PUBLIC_MESSAGES[reason] ?? 'You do not have permission to do this.' : null;

interface DecisionFields {
    layer: DecisionLayer;
    policy: string;
    permission?: string;
    source?: string;
    scope?: AccessScope;
    rolloutMode?: RuleMode;
    rule?: string;
    http?: HttpRefusal;
    trace?: AccessTraceStep[];
}

export const allow = (fields: DecisionFields): AccessDecision => ({ allowed: true, reason: 'ALLOWED', ...fields });

export const deny = (reason: AccessReason, fields: DecisionFields): AccessDecision => ({ allowed: false, reason, ...fields });

/**
 * The part of a decision the person it concerns may see. Policy names, layers, sources,
 * traces and rollout modes stay on the server.
 */
export function toPublicDecision(decision: AccessDecision): PublicAccessDecision {
    if (decision.allowed) return { allowed: true, reason: null, message: null };
    const reason: AccessReason = MASKED_FOR_PUBLIC.has(decision.reason) ? 'NOT_AUTHORIZED_FOR_RESOURCE' : decision.reason;
    return { allowed: false, reason, message: publicMessage(reason) };
}

/** Strips administrative diagnostics (trace, sources, http) but keeps the layer and policy. */
export function withoutDiagnostics(decision: AccessDecision): AccessDecision {
    const rest: AccessDecision = { ...decision };
    delete rest.trace;
    delete rest.sources;
    delete rest.http;
    return rest;
}

/** Maps the Manager Workspace denial codes onto the engine's. */
export const fromWorkspaceDenial = (reason: string | null): AccessReason => {
    switch (reason) {
        case 'PLAN_NOT_INCLUDED': return 'PLAN_NOT_INCLUDED';
        case 'FEATURE_DISABLED': return 'FEATURE_DISABLED_BY_COMPANY';
        case 'NO_WORKSPACE_GRANT': return 'NO_WORKSPACE_GRANT';
        case 'SUSPENDED': return 'SUSPENDED';
        case 'NOT_A_MANAGER': return 'NOT_A_MANAGER';
        default: return 'NOT_AUTHORIZED_FOR_RESOURCE';
    }
};

/** Maps module-access denial reasons (ModuleAccessService.denialReasons). */
export const fromModuleDenial = (reason: string | undefined): AccessReason => {
    switch (reason) {
        case 'PLAN_NOT_INCLUDED': return 'PLAN_NOT_INCLUDED';
        case 'FEATURE_DISABLED_BY_COMPANY': return 'FEATURE_DISABLED_BY_COMPANY';
        default: return 'MODULE_ACCESS_RESTRICTED';
    }
};

/** Maps FeatureAccessService.checkAccess reasons. */
export const fromFeatureDenial = (reason: string | undefined): AccessReason => {
    switch (reason) {
        case 'FEATURE_DISABLED_BY_COMPANY': return 'FEATURE_DISABLED_BY_COMPANY';
        case 'PLAN_UPGRADE_REQUIRED': return 'PLAN_UPGRADE_REQUIRED';
        case 'FEATURE_CONFIGURATION_UNAVAILABLE': return 'LOOKUP_FAILED';
        default: return 'FEATURE_ACCESS_DENIED';
    }
};

/** Maps ManagerPermissionGate refusals. */
export const fromManagerRefusal = (reason: string | null): AccessReason => {
    switch (reason) {
        case 'NOT_A_MANAGER': return 'NOT_A_MANAGER';
        case 'SUSPENDED': return 'SUSPENDED';
        case 'MISSING_PERMISSION': return 'MISSING_PERMISSION';
        case 'SELF_REVIEW': return 'SELF_REVIEW';
        case 'OUT_OF_SCOPE': return 'OUT_OF_SCOPE';
        default: return 'NOT_AUTHORIZED_FOR_RESOURCE';
    }
};
