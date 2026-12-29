/**
 * Department API contract (ORG 1L). The web app (app/shared/organization/department.contract.ts)
 * and the mobile app (src/features/organization/department.contract.ts) keep identical copies of
 * these response shapes; tests/organization-department.contract.test.ts pins the field names.
 *
 * Department      an organizational business unit (Engineering, Finance…). Not a Designation:
 *                 a Designation is a professional job title (Frontend Developer, HR Executive).
 * Subdepartment   a Department with a parentDepartmentId. Same model, same endpoints.
 */
import type { Types } from 'mongoose';

// ── Stored values ───────────────────────────────────────────────────────────────

export const DEPARTMENT_STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;
export type DepartmentStatus = (typeof DEPARTMENT_STATUSES)[number];

/**
 * Organizational positions inside a department. Stored as a plain code on the membership, so
 * company-defined positions can be added later without changing how memberships are stored.
 * A position is a place in the structure, never a permission: nothing is granted from it.
 */
export const ORGANIZATIONAL_POSITIONS = ['HEAD', 'ASSISTANT_HEAD', 'MEMBER'] as const;
export type OrganizationalPosition = (typeof ORGANIZATIONAL_POSITIONS)[number];

/** ORG 7B: SUSPENDED keeps the membership (and its history) but gives nothing: every authorization read uses ACTIVE only. */
export const DEPARTMENT_MEMBERSHIP_STATUSES = ['ACTIVE', 'SUSPENDED', 'ENDED'] as const;
export type DepartmentMembershipStatus = (typeof DEPARTMENT_MEMBERSHIP_STATUSES)[number];

/** How a membership came to be. Only PERMANENT is written in ORG 1; the others are for transfers and acting heads. */
export const DEPARTMENT_ASSIGNMENT_KINDS = ['PERMANENT', 'TEMPORARY', 'ACTING'] as const;
export type DepartmentAssignmentKind = (typeof DEPARTMENT_ASSIGNMENT_KINDS)[number];

export interface IDepartment {
    companyId: Types.ObjectId;
    name: string;
    normalizedName: string;
    code?: string | null;
    normalizedCode?: string | null;
    description?: string | null;
    parentDepartmentId?: Types.ObjectId | null;
    icon?: string | null;
    color?: string | null;
    status: DepartmentStatus;
    sortOrder: number;
    createdBy: Types.ObjectId;
    updatedBy?: Types.ObjectId | null;
    archivedAt?: Date | null;
    archivedBy?: Types.ObjectId | null;
    /** ORG 2: `<parentId|root>|<normalizedName>` while live, null when archived (unique per company). */
    nameKey?: string | null;
    deactivatedAt?: Date | null;
    deactivatedBy?: Types.ObjectId | null;
    /** ORG 3: bumped by every leadership change (optimistic concurrency of leadership, separate from `version`). */
    leadershipVersion?: number;
    membershipVersion?: number;
    version?: number;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IDepartmentMembership {
    companyId: Types.ObjectId;
    departmentId: Types.ObjectId;
    companyMemberId: Types.ObjectId;
    organizationalPosition: string;
    isPrimary: boolean;
    status: DepartmentMembershipStatus;
    assignmentKind: DepartmentAssignmentKind;
    startDate: Date;
    endDate?: Date | null;
    assignedBy: Types.ObjectId;
    updatedBy?: Types.ObjectId | null;
    endedBy?: Types.ObjectId | null;
    endReason?: string | null;
    /** ORG 3: when the current position started, who set it and why (null for older records: startDate applies). */
    positionAssignedAt?: Date | null;
    positionAssignedBy?: Types.ObjectId | null;
    positionReason?: string | null;
    /** ORG 7B: suspension (the membership gives nothing while SUSPENDED; reactivation restores MEMBER only). */
    suspendedAt?: Date | null;
    suspendedBy?: Types.ObjectId | null;
    /** ORG 7B: reason of the last lifecycle change (assign, primary change, suspend, reactivate, end). */
    changeReason?: string | null;
    version?: number;
    createdAt?: Date;
    updatedAt?: Date;
}

// ── Capabilities ────────────────────────────────────────────────────────────────

/**
 * Department capability keys. Only those backed by an implemented operation are ever `true`
 * (DEPARTMENT_CAPABILITY_STATUS in department-capabilities.ts); the others are always `false`
 * until their ORG phase implements them. A missing key means "no".
 */
export const DEPARTMENT_CAPABILITY_KEYS = [
    'DEPARTMENT_VIEW',
    'DEPARTMENT_VIEW_HIERARCHY',
    'DEPARTMENT_CREATE',
    'DEPARTMENT_UPDATE',
    'DEPARTMENT_ARCHIVE',
    'DEPARTMENT_RESTORE',
    'DEPARTMENT_ASSIGN_HEAD',
    'DEPARTMENT_MANAGE_MEMBERS',
    'DEPARTMENT_MANAGE_TEAMS',
    'DEPARTMENT_MANAGE_PERMISSIONS',
    'DEPARTMENT_TRANSFER_MEMBERS',
] as const;
export type DepartmentCapabilityKey = (typeof DEPARTMENT_CAPABILITY_KEYS)[number];
export type DepartmentCapabilities = Record<DepartmentCapabilityKey, boolean>;

/** Why department information is limited or unavailable. Plain codes; the message is separate. */
export type DepartmentRestrictionReason =
    | 'ORGANIZATION_FOUNDATION_DISABLED'
    | 'CLIENT_NOT_ELIGIBLE'
    | 'NO_MEMBERSHIP'
    | 'MEMBERSHIP_NOT_ACTIVE'
    | 'NOT_AUTHORIZED';

/** COMPANY: every department. RELATIONSHIP: departments reached through own memberships and teams. */
export type DepartmentViewScope = 'COMPANY' | 'RELATIONSHIP' | 'NONE';

// ── Responses ───────────────────────────────────────────────────────────────────

export interface PaginationMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNextPage: boolean;
}

/** Aggregate counts only, never people. `null` when the caller may not see counts. */
export interface DepartmentCounts {
    activeMembers: number;
    teams: number;
    subdepartments: number;
}

export interface DepartmentOption {
    id: string;
    name: string;
    code: string | null;
    status: DepartmentStatus;
    parentDepartmentId: string | null;
}

export interface DepartmentSummary extends DepartmentOption {
    description: string | null;
    icon: string | null;
    color: string | null;
    sortOrder: number;
    counts: DepartmentCounts | null;
    createdAt: string | null;
    updatedAt: string | null;
    version: number;
    /** ORG 2: present only for callers who may manage departments. */
    actions?: DepartmentActions;
    /** ORG 3: current head and assistant heads, for Company Admins only (absent otherwise). */
    leadership?: DepartmentLeadershipSummary | null;
}

export interface DepartmentDetail extends DepartmentSummary {
    /** Ancestors from the root down to the parent, as far as the caller may see them. */
    path: DepartmentOption[];
}

export interface DepartmentAccessResponse {
    enabled: boolean;
    scope: DepartmentViewScope;
    capabilities: DepartmentCapabilities;
    restriction: DepartmentRestrictionReason | null;
    message: string | null;
}

export interface DepartmentListResponse {
    items: DepartmentSummary[];
    pagination: PaginationMeta;
    scope: DepartmentViewScope;
    capabilities: DepartmentCapabilities;
}

export interface DepartmentDetailResponse {
    department: DepartmentDetail;
    scope: DepartmentViewScope;
    capabilities: DepartmentCapabilities;
}

export interface DepartmentOptionsResponse {
    items: DepartmentOption[];
    pagination: PaginationMeta;
}

export interface DepartmentHierarchyNode {
    id: string;
    name: string;
    code: string | null;
    status: DepartmentStatus;
    parentDepartmentId: string | null;
    depth: number;
    sortOrder: number;
    counts: DepartmentCounts | null;
    /** ORG 3: Company Admins only, when counts are asked for. */
    leadership?: DepartmentLeadershipSummary | null;
    children: DepartmentHierarchyNode[];
}

export interface DepartmentHierarchyResponse {
    roots: DepartmentHierarchyNode[];
    total: number;
    maxDepth: number;
    scope: DepartmentViewScope;
}

export interface DepartmentMembershipView {
    id: string;
    departmentId: string;
    organizationalPosition: string;
    isPrimary: boolean;
    status: DepartmentMembershipStatus;
    assignmentKind: DepartmentAssignmentKind;
    startDate: string | null;
    endDate: string | null;
    /** ORG 3: when the current position started (startDate for older records). */
    positionSince?: string | null;
}

export interface EmployeeDepartmentEntry {
    membership: DepartmentMembershipView;
    department: DepartmentOption;
}

export interface EmployeeDepartmentSummary {
    primary: EmployeeDepartmentEntry | null;
    memberships: EmployeeDepartmentEntry[];
    restriction: DepartmentRestrictionReason | null;
}

// ── Management (ORG 2) ──────────────────────────────────────────────────────────

/** What a Company Admin may do with one department in its current state (server-calculated). */
export interface DepartmentActions {
    canEdit: boolean;
    canAddSubdepartment: boolean;
    canActivate: boolean;
    canDeactivate: boolean;
    /** Allowed by status; dependencies may still block it (GET /:id/dependencies). */
    canArchive: boolean;
    canRestore: boolean;
    canViewHistory: boolean;
    /** ORG 3: assign, replace, change and remove heads and assistant heads (department not archived). */
    canManageLeadership: boolean;
}

/** ORG 3 adds the leadership actions; every leadership record carries `leadership` details. */
export const DEPARTMENT_LEADERSHIP_HISTORY_ACTIONS = ['LEADER_ASSIGNED', 'LEADER_POSITION_CHANGED', 'LEADER_REMOVED', 'HEAD_REPLACED'] as const;
export const DEPARTMENT_HISTORY_ACTIONS = ['CREATED', 'UPDATED', 'PARENT_CHANGED', 'ACTIVATED', 'DEACTIVATED', 'ARCHIVED', 'RESTORED', ...DEPARTMENT_LEADERSHIP_HISTORY_ACTIONS] as const;
export type DepartmentHistoryAction = (typeof DEPARTMENT_HISTORY_ACTIONS)[number];

export interface DepartmentFieldChange {
    field: string;
    from: string | number | null;
    to: string | number | null;
}

export interface DepartmentHistoryEntry {
    id: string;
    departmentId: string;
    action: DepartmentHistoryAction;
    actor: { id: string | null; name: string | null };
    changes: DepartmentFieldChange[];
    reason: string | null;
    /** Department version after the change. */
    version: number;
    createdAt: string | null;
    /** ORG 3: who changed position and how (leadership actions only). */
    leadership?: DepartmentLeadershipChangeView | null;
}

export interface DepartmentHistoryResponse {
    items: DepartmentHistoryEntry[];
    pagination: PaginationMeta;
}

/** Why an operation cannot go ahead, and what resolves it. */
export type DepartmentBlockerCode =
    | 'ACTIVE_SUBDEPARTMENTS'
    | 'LIVE_SUBDEPARTMENTS'
    | 'ACTIVE_MEMBERSHIPS'
    | 'LINKED_TEAMS'
    | 'PARENT_INACTIVE'
    | 'PARENT_UNAVAILABLE'
    | 'NAME_TAKEN'
    | 'INVALID_STATUS'
    | 'ACTIVE_LEADERSHIP';

export interface DepartmentBlocker {
    code: DepartmentBlockerCode;
    message: string;
    resolution: string;
    count: number;
}

export interface DepartmentOperationCheck {
    allowed: boolean;
    blockers: DepartmentBlocker[];
}

/** Impact preview: what depends on a department, and what each lifecycle operation would do. */
export interface DepartmentDependencies {
    department: DepartmentOption & { version: number };
    subdepartments: { active: number; inactive: number; archived: number; items: DepartmentOption[]; truncated: boolean };
    teams: { total: number; items: { id: string; name: string }[]; truncated: boolean };
    memberships: { active: number; primary: number; ended: number };
    deactivate: DepartmentOperationCheck & { cascadeCount: number };
    archive: DepartmentOperationCheck;
    restore: DepartmentOperationCheck;
    activate: DepartmentOperationCheck;
    /** ORG 3: who leads the department now (kept by deactivation, blocks archival). */
    leadership: DepartmentLeadershipSummary;
}

export interface DepartmentStats {
    total: number;
    active: number;
    inactive: number;
    archived: number;
    /** Live (not archived) departments that have a parent. */
    subdepartments: number;
    /** ORG 3: live departments with an effective head, and without one. */
    withHead: number;
    withoutHead: number;
    /** ORG 3: effective (eligible, active) heads and assistant heads across the company. */
    activeHeads: number;
    activeAssistantHeads: number;
}

export interface DepartmentTeamView {
    id: string;
    name: string;
    memberCount: number;
}

/** A member of a department, for Company Admins only: name and position, no contact details. */
export interface DepartmentMemberView {
    membershipId: string;
    companyMemberId: string;
    name: string | null;
    organizationalPosition: string;
    isPrimary: boolean;
    startDate: string | null;
}

export interface DepartmentMutationResponse {
    department: DepartmentDetail;
    actions: DepartmentActions;
    /** Other departments changed by the same operation (cascade deactivation). */
    affectedIds: string[];
}

// ── Leadership (ORG 3) ──────────────────────────────────────────────────────────

/** Leadership positions. MEMBER is the regular position; a position never grants a permission. */
export const LEADERSHIP_POSITIONS = ['HEAD', 'ASSISTANT_HEAD'] as const;
export type LeadershipPosition = (typeof LEADERSHIP_POSITIONS)[number];
export const MAX_ASSISTANT_HEADS = 20;

/** Why a recorded leader is not an effective leader now (kept, shown to admins as needing attention). */
export type LeadershipIssue = 'MEMBER_SUSPENDED' | 'MEMBER_INACTIVE' | 'MEMBER_NOT_FOUND' | 'ACCOUNT_INACTIVE' | 'NOT_ELIGIBLE';

export interface LeaderBrief {
    companyMemberId: string;
    name: string | null;
    avatar: string | null;
    /** false: recorded, but suspended, removed or otherwise not an effective leader. */
    effective: boolean;
}

export interface DepartmentLeadershipSummary {
    head: LeaderBrief | null;
    assistantHeadCount: number;
    /** No head, or the recorded head is not effective. */
    headVacant: boolean;
    /** Recorded leaders who are not effective (suspended, removed…). */
    invalidAssignments: number;
}

export interface LeadershipAssignmentView {
    /** The department membership that holds the position. */
    assignmentId: string;
    companyMemberId: string;
    name: string | null;
    avatar: string | null;
    designation: string | null;
    position: LeadershipPosition;
    assignedAt: string | null;
    assignedBy: { id: string | null; name: string | null };
    membershipStartDate: string | null;
    isPrimary: boolean;
    status: 'ACTIVE' | 'INVALID';
    issue: LeadershipIssue | null;
    issueMessage: string | null;
    /** Membership version (informational; leadership changes are checked on leadershipVersion). */
    version: number;
}

export interface LeadershipActions {
    canAssignHead: boolean;
    canAddAssistant: boolean;
    canReplaceHead: boolean;
    canChangePositions: boolean;
    canRemove: boolean;
}

export interface PreviousLeaderView {
    companyMemberId: string;
    name: string | null;
    avatar: string | null;
    position: LeadershipPosition;
    since: string | null;
    until: string | null;
    endedBy: { id: string | null; name: string | null };
    reason: string | null;
}

export interface DepartmentLeadershipResponse {
    department: DepartmentOption & { version: number };
    leadershipVersion: number;
    head: LeadershipAssignmentView | null;
    assistantHeads: LeadershipAssignmentView[];
    vacancy: { headVacant: boolean; reason: 'NO_HEAD' | 'HEAD_NOT_EFFECTIVE' | null; invalidAssignments: number };
    previousHeads: PreviousLeaderView[];
    maxAssistantHeads: number;
    actions: LeadershipActions;
}

export type EligibilityCode =
    | 'ELIGIBLE'
    | 'MEMBER_SUSPENDED'
    | 'MEMBER_INACTIVE'
    | 'ACCOUNT_INACTIVE'
    | 'ALREADY_HEAD'
    | 'ALREADY_ASSISTANT_HEAD'
    | 'DEPARTMENT_NOT_ACTIVE';

export interface EligibleMemberView {
    companyMemberId: string;
    name: string | null;
    avatar: string | null;
    designation: string | null;
    primaryDepartment: { id: string; name: string } | null;
    /** Position in this department, null when not a member of it. */
    positionHere: string | null;
    /** Leadership positions held in other departments. */
    leadershipElsewhere: { departmentId: string; departmentName: string; position: LeadershipPosition }[];
    eligible: boolean;
    eligibility: EligibilityCode;
    /** Why unavailable, or what will happen (membership created, promoted…). */
    message: string;
    willCreateMembership: boolean;
    /** Whether the new membership may be made primary (the member has no primary department). */
    canBecomePrimary: boolean;
}

export interface DepartmentLeadershipChangeView {
    subject: { companyMemberId: string | null; name: string | null };
    fromPosition: string | null;
    toPosition: string | null;
    heldSince: string | null;
    membershipCreated: boolean;
    related: { companyMemberId: string | null; name: string | null } | null;
}

export interface LeadershipMutationResponse {
    leadership: DepartmentLeadershipResponse;
    affectedMemberIds: string[];
}
