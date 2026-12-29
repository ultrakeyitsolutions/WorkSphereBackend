/**
 * Organization permission policies (ORG 5): shared vocabulary.
 *
 * A policy is a company-scoped, versioned set of rules attached to one organization target
 * (the company, a department, a sub-department, a team, or a position in a context). Each rule
 * says, for one catalogue permission, ALLOW (with a resource scope), DENY or INHERIT.
 *
 * Individual overrides are NOT stored here: they stay where PR 9 keeps them (CompanyMember
 * grantedPermissions / revokedPermissions, MembershipPermissionService). The resolver reads them
 * as the individual layer, so there is one source of individual grants.
 *
 * See docs/ORGANIZATION_PERMISSIONS.md for the precedence and scope rules.
 */

export const ORG_POLICY_TARGETS = ['COMPANY', 'DEPARTMENT', 'SUB_DEPARTMENT', 'TEAM', 'ORGANIZATION_POSITION', 'INDIVIDUAL'] as const;
export type OrgPolicyTarget = (typeof ORG_POLICY_TARGETS)[number];

/** Targets stored as policies (INDIVIDUAL is the PR 9 membership storage). */
export const STORED_POLICY_TARGETS = ['COMPANY', 'DEPARTMENT', 'SUB_DEPARTMENT', 'TEAM', 'ORGANIZATION_POSITION'] as const;
export type StoredPolicyTarget = (typeof STORED_POLICY_TARGETS)[number];

export const ORG_POSITIONS = ['HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER'] as const;
export type OrgPosition = (typeof ORG_POSITIONS)[number];

/** Department positions apply in department contexts; team positions in team contexts; MEMBER in both. */
export const DEPARTMENT_POSITIONS: readonly OrgPosition[] = ['HEAD', 'ASSISTANT_HEAD', 'MEMBER'];
export const TEAM_POSITIONS_ORG: readonly OrgPosition[] = ['TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER'];

/** Where a position policy applies: the whole company, one department (and below), or one team. */
export const POSITION_CONTEXTS = ['COMPANY', 'DEPARTMENT', 'TEAM'] as const;
export type PositionContext = (typeof POSITION_CONTEXTS)[number];

export const PERMISSION_STATES = ['ALLOW', 'DENY', 'INHERIT'] as const;
export type PermissionState = (typeof PERMISSION_STATES)[number];

/** Narrowest first: a smaller index is a narrower scope. */
export const RESOURCE_SCOPES = ['OWN', 'ASSIGNED', 'TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS', 'COMPANY'] as const;
export type ResourceScope = (typeof RESOURCE_SCOPES)[number];

export const POLICY_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const;
export type PolicyStatus = (typeof POLICY_STATUSES)[number];

export const scopeRank = (scope: ResourceScope): number => RESOURCE_SCOPES.indexOf(scope);
/** The narrower of two scopes. */
export const narrower = (a: ResourceScope, b: ResourceScope): ResourceScope => (scopeRank(a) <= scopeRank(b) ? a : b);

export interface PolicyRule {
    permission: string;
    state: PermissionState;
    /** ALLOW only; absent means the widest scope the permission supports (bounded by parents). */
    scope?: ResourceScope | null;
}

/** Identifies one policy target. `targetId` is null for COMPANY and COMPANY-context positions. */
export interface PolicyTargetRef {
    targetType: StoredPolicyTarget;
    targetId: string | null;
    position: OrgPosition | null;
    /** ORGANIZATION_POSITION only: the context the position policy applies in. */
    contextType: PositionContext | null;
}

/** A stable key for one target (unique per company and status). */
export function targetKeyOf(ref: PolicyTargetRef): string {
    switch (ref.targetType) {
        case 'COMPANY':
            return 'COMPANY';
        case 'DEPARTMENT':
        case 'SUB_DEPARTMENT':
            // Department and sub-department are the same record kind: one key space.
            return `DEPARTMENT:${ref.targetId}`;
        case 'TEAM':
            return `TEAM:${ref.targetId}`;
        case 'ORGANIZATION_POSITION':
            return `POSITION:${ref.contextType}:${ref.contextType === 'COMPANY' ? '-' : ref.targetId}:${ref.position}`;
    }
}

/** A published policy as the resolver needs it. */
export interface ResolvedPolicy {
    id: string;
    key: string;
    ref: PolicyTargetRef;
    revision: number;
    rules: Map<string, PolicyRule>;
}

/** The published policies of one company, indexed by target key. */
export interface PolicySet {
    companyId: string;
    companyRevision: number;
    byKey: Map<string, ResolvedPolicy>;
    /**
     * Simple switches ("closest setting wins"), turned on per company (OrgPermissionState.precedence):
     * team over department over company, and a person's own setting over all of them. Absent: a DENY
     * always wins. Never applies to unit capabilities (ORG_*).
     */
    closest?: boolean;
}

export const ORG_PRECEDENCES = ['DENY_WINS', 'CLOSEST'] as const;
export type OrgPrecedence = (typeof ORG_PRECEDENCES)[number];

/** One organizational path of a person: where they sit and in which position. */
export interface OrgPath {
    kind: 'DEPARTMENT' | 'TEAM';
    /** Department chain, root first, leaf last (only ACTIVE departments; an inactive link breaks the path). */
    departmentChain: string[];
    teamId: string | null;
    position: OrgPosition;
    /** ORG 7E: department paths: whether they come from the person's primary or a secondary membership. */
    membership?: 'PRIMARY' | 'SECONDARY' | null;
    /**
     * ORG 7E: team paths: false when the person's membership in the team's department is SUSPENDED
     * or ENDED (since they joined the team). The team still counts; grants derived from the
     * department (department policies, department position policies, DEPARTMENT scopes) do not.
     * Department restrictions (DENY) still apply. Undefined/true: ORG 5 behaviour.
     */
    departmentAccess?: boolean;
    /**
     * ORG 8D: a delegated path (temporary delegation in force). A copy of the source holder's
     * current path for the delegated unit, limited to `permissions`; its grants are capped at
     * `scope`; a DENY on it removes the delegated grant only (never the delegate's own access).
     */
    delegation?: { id: string; permissions: string[]; scope: ResourceScope; sourceUserId: string };
}

/** ORG 7E: options of one resolution. */
export interface ResolveOptions {
    /**
     * The permission is decided per record (projects, tasks). Grants on a SECONDARY department
     * path coming from that department's own layers are capped at DEPARTMENT_AND_DESCENDANTS, so a
     * secondary membership never gives company-wide record access by itself (company-level
     * policies may still grant it explicitly).
     */
    resourceScoped?: boolean;
    /** ORG 8D: the permission is decided per organization unit (capabilities): delegated scopes are capped too. */
    unitScoped?: boolean;
    /**
     * The permission has no record (creating a project, quick meetings), so there is no "work of
     * that team" to limit a team DENY to: it applies to the team's people. It also stands against
     * the wider ALLOWs it narrows (company, the team's own departments), however they reach them.
     */
    general?: boolean;
}

/** Where a decision came from (admin explanations). */
export interface DecisionSource {
    layer: 'COMPANY' | 'DEPARTMENT' | 'TEAM' | 'POSITION' | 'INDIVIDUAL' | 'ROLE' | 'DEFAULT';
    targetKey?: string;
    state: PermissionState | 'GRANTED' | 'REVOKED' | 'HELD' | 'NOT_HELD';
    scope?: ResourceScope | null;
    revision?: number;
}

/** The decision of one path for one permission. */
export interface PathDecision {
    state: 'ALLOW' | 'DENY' | 'NONE';
    scope: ResourceScope | null;
    /** The layer that set the state (DENY: the first deny; ALLOW: the last allow). */
    origin: DecisionSource | null;
    /** DENY from the company or a department layer applies organization-wide for the person. */
    originKind: 'COMPANY' | 'DEPARTMENT' | 'TEAM' | 'POSITION' | null;
    /** Every non-INHERIT layer met, in order (explanations). */
    trail: DecisionSource[];
    path: OrgPath | null;
}

/** The organization's answer for one permission, before individual overrides and role baseline. */
export interface OrgDecision {
    state: 'ALLOW' | 'DENY' | 'NONE';
    /** ALLOW: per path, the scope and the context it is measured from. */
    grants: Array<{ scope: ResourceScope; path: OrgPath | null; open?: boolean }>;
    /** DENY: whether it applies everywhere (company / department origin) or only to some teams. */
    denies: Array<{ path: OrgPath | null; teamOnly: boolean; relevance: { kind: 'ALL' } | { kind: 'DEPARTMENT' | 'TEAM'; id: string } | null }>;
    trail: PathDecision[];
    /** Decided by "closest setting wins": an individual grant then also wins over an organization DENY. */
    closest?: boolean;
}

/** Organizational facts of one resource, read from server-side records only. */
export interface ResourceOrgContext {
    resourceId: string;
    /** Active teams linked to the resource. */
    teamIds: Set<string>;
    /** Departments of those teams (the team's own department). */
    departmentIds: Set<string>;
    /** For each department id above: its chain, root first, itself last (DEPARTMENT_AND_DESCENDANTS). */
    departmentAncestry: Map<string, string[]>;
    /** The person created / owns it. */
    own: boolean;
    /** The person is directly assigned (member, in charge, assignee, participant). */
    assigned: boolean;
    confidential: boolean;
}
