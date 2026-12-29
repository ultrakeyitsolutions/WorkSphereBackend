/**
 * Shared types of the centralized access-control engine (PR 8).
 *
 * The engine does not add a permission system. It describes, in one vocabulary, decisions
 * that the existing services already make (CompanyActorService, AdminAccessService,
 * ProjectAccessService, TaskAccessService, TeamAccessService, MemberPermissionService,
 * ManagerPermissionGate, evaluateManagerWorkspace, ModuleAccessService, EntitlementService,
 * FeatureAccessService). See docs/ACCESS_CONTROL_BASELINE.md, "Centralized access engine (PR 8)".
 */
import type { CompanyActor as ResolvedCompanyActor } from './actor.service';
import type { RuleMode } from './access-rules';
import type { AccessReason } from './access-decision';
import type { PermissionSource } from './grant-source.types';

/** The role a person holds in one company, as CompanyActorService resolves it. */
export type CompanyActor = ResolvedCompanyActor;

/**
 * The verified identity a decision is about. Always taken from `authenticate`
 * (req.user) or, for administrative explanations, from the database: never from a request body.
 */
export interface AccessSubject {
    userId: string;
    companyId: string;
    /** Session role (token role, already narrowed by rule company-role when enforced). */
    role: string;
    /** Set for impersonation sessions: decisions are made for the impersonated person. */
    impersonatedBy?: string;
}

/** Business domains with a registered resource policy (resource-policies.ts). */
export type AccessResourceType =
    | 'PROJECT'
    | 'TASK'
    | 'TEAM'
    | 'MEETING'
    | 'CALENDAR'
    | 'MANAGER_WORKSPACE'
    | 'ATTENDANCE'
    | 'LEAVE'
    | 'TIMESHEET'
    | 'REPORT'
    | 'MONITORING'
    | 'STATUS_UPDATE'
    | 'USER_REVIEW'
    | 'ESCALATION'
    | 'TASK_TEMPLATE'
    | 'COMPANY_DIRECTORY'
    | 'MEMBER_MANAGEMENT'
    | 'MODULE_ACCESS'
    | 'PERMISSION_MANAGEMENT'
    // ORG 1: read-only departments (organization/department-access.service.ts).
    | 'DEPARTMENT';

/**
 * Actions understood by the engine. Resource policies map them to their own vocabulary
 * (ProjectWriteAction, TaskAction, manager permission keys).
 */
export type AccessAction =
    | 'VIEW'
    | 'CREATE'
    | 'EDIT'
    | 'MANAGE'
    | 'DELETE'
    | 'ASSIGN'
    | 'WORK'
    | 'CONTRIBUTE'
    | 'STRUCTURE'
    | 'REVIEW'
    | 'EXPORT'
    | 'USE';

/** One question put to the engine. */
export interface AccessRequest {
    subject: AccessSubject;
    resourceType: AccessResourceType;
    action: AccessAction;
    /** Module of Module Access to check (module-access.constants), when the operation has one. */
    module?: string;
    resourceId?: string;
    /** A permission key from the catalogue, when the operation requires one. */
    permission?: string;
    /** Operation-specific inputs: the loaded resource, people concerned, legacy answer… */
    context?: AccessRequestContext;
}

export interface AccessRequestContext {
    /** A project or task already loaded by the caller (saves a query). */
    resource?: Record<string, unknown> | null;
    /** For manager decisions: who or what the operation concerns. */
    targets?: { employeeIds?: unknown[]; projectIds?: unknown[]; teamIds?: unknown[] };
    /** Forbid acting on one's own request (reviews). */
    forbidSelf?: boolean;
    /** Company feature flag to check (FeatureAccessService). */
    feature?: string;
    /** Subscription feature key to check (EntitlementService). */
    entitlement?: string;
}

/**
 * Where a decision was taken, in evaluation order (docs: "Authorization evaluation flow").
 * A decision names the first layer that refused, or RESOURCE / PERMISSION when allowed.
 */
export type DecisionLayer =
    | 'AUTHENTICATION'
    | 'TENANT'
    | 'MEMBERSHIP'
    | 'ACCOUNT_STATUS'
    | 'ENTITLEMENT'
    | 'SUBSCRIPTION_LIMIT'
    | 'COMPANY_FEATURE'
    | 'MODULE'
    | 'MANAGER_IDENTITY'
    | 'ROLE'
    | 'PERMISSION'
    | 'GRANT'
    | 'ASSIGNMENT_LEVEL'
    | 'RELATIONSHIP'
    | 'RESOURCE'
    | 'CONFIDENTIALITY';

/** Whose scope a decision covers. */
export type AccessScope =
    | { kind: 'PLATFORM' }
    | { kind: 'COMPANY' }
    | { kind: 'MANAGER_SCOPE'; level?: 'READ_ONLY' | 'LIMITED' | 'FULL' }
    | { kind: 'RELATIONSHIP'; relationship: string }
    | { kind: 'SELF' }
    | { kind: 'NONE' };

/** How the legacy HTTP refusal looked, so adapters answer exactly as before. */
export interface HttpRefusal {
    status: number;
    message: string;
    /** Extra fields of the JSON error body (`code`, `featureKey`, `moduleKey`…). */
    errors?: Record<string, unknown>;
    /** Some middleware answered `{ success, code, message, errors }` directly. */
    body?: Record<string, unknown>;
}

/** The engine's answer. */
export interface AccessDecision {
    allowed: boolean;
    reason: AccessReason;
    layer: DecisionLayer;
    /** The permission the decision turned on, if any. */
    permission?: string;
    /** Which policy decided (`PROJECT`, `middleware:authorizePermissions`…). */
    policy: string;
    /** The existing service or function that decided (for diagnostics). */
    source?: string;
    scope?: AccessScope;
    /** Mode of the correction rule that governs this decision, where one does. */
    rolloutMode?: RuleMode;
    /** The rule that governs it. */
    rule?: string;
    /** For adapters: the response the legacy middleware sent for this refusal. */
    http?: HttpRefusal;
    /** Administrative diagnostics only (explainAccess); stripped from public answers. */
    trace?: AccessTraceStep[];
    /** Administrative diagnostics only: where the permission came from. */
    sources?: PermissionSource[];
}

/** One evaluated layer, for explanations. */
export interface AccessTraceStep {
    layer: DecisionLayer;
    outcome: 'PASS' | 'FAIL' | 'SKIPPED' | 'NOT_APPLICABLE';
    reason?: AccessReason;
    detail?: string;
}

/** A decision safe to return to the person it concerns: no policy internals. */
export interface PublicAccessDecision {
    allowed: boolean;
    reason: AccessReason | null;
    /** Plain-language explanation, already shown by the existing screens. */
    message: string | null;
}

/**
 * Capabilities for one resource, in the field names existing responses already use.
 * Only the fields that apply to the resource type are present.
 */
export interface AccessCapabilities {
    canView?: boolean;
    canEdit?: boolean;
    canManage?: boolean;
    canDelete?: boolean;
    canAssign?: boolean;
    canUpdateStatus?: boolean;
    canComment?: boolean;
    canCreateTask?: boolean;
    hasAccess?: boolean;
}

/**
 * A domain's policy: adapts the existing service of that domain. Policies never repeat
 * domain logic; they call the service that owns it.
 */
export interface ResourcePolicy {
    resourceType: AccessResourceType;
    /** Module of Module Access that guards the domain's routes, if any. */
    module?: string;
    /** Company feature flags its routes check. */
    features?: string[];
    /** Subscription feature keys its routes check. */
    entitlements?: string[];
    /** Permission keys from the catalogue that apply. */
    permissionKeys: string[];
    /** The existing function(s) that decide today. */
    existingAuthorization: string[];
    /** The engine entry point. */
    centralEntryPoint: string;
    /** Middleware on its routes. */
    middleware: string[];
    /** Correction rules its decisions depend on. */
    ruleDependencies: string[];
    /** Regression tests that cover it. */
    tests: string[];
    /** Actions the engine can evaluate for it now; others are documented only. */
    actions: AccessAction[];
    /** What is not integrated yet, and why. */
    limitations?: string;
    evaluate?: (request: AccessRequest) => Promise<AccessDecision>;
}
