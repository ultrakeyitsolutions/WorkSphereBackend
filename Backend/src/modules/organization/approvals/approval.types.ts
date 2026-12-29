/**
 * Organizational approval workflows (ORG 9): shared vocabulary. The web and mobile contract files
 * (org-approval.contract.ts) describe the same shapes.
 *
 * A request carries one organizational operation that an existing service performs (transfers,
 * swaps, memberships, delegations). Nothing is changed before the final approval; the operation
 * is validated again and executed exactly once by its own service. Workflows never replace the
 * leave, attendance or other existing approval flows.
 */
import type { SwapInput, TransferBasis, TransferInput } from '../transfers/org-transfer.types';
import type { BulkMembershipInput, MembershipBasis, MembershipChange } from '../memberships/membership.types';

/** ORG 10A: the body of POST /teams/org without the reason (the request carries its own reason). */
export interface TeamCreationInput {
    name: string;
    departmentId: string;
    subDepartmentId?: string | null;
    code?: string | null;
    description?: string | null;
    color?: string | null;
    icon?: string | null;
    sortOrder?: number;
    status?: 'ACTIVE' | 'INACTIVE';
    leadCompanyMemberId?: string | null;
    operatorCompanyMemberIds?: string[];
    memberCompanyMemberIds?: string[];
    projectIds?: string[];
    [key: string]: unknown;
}

/** Every request type the specification names. `supported: false` ones have no executor yet. */
export const REQUEST_TYPES = [
    'DEPARTMENT_MEMBERSHIP', 'SECONDARY_DEPARTMENT', 'MEMBERSHIP_REMOVAL',
    'EMPLOYEE_TRANSFER', 'BULK_TRANSFER', 'CROSS_DEPARTMENT_TRANSFER', 'TEAM_TRANSFER',
    'TEAM_CREATION', 'TEAM_LEAD_ASSIGNMENT', 'OPERATOR_ASSIGNMENT', 'DEPARTMENT_HEAD_REPLACEMENT',
    'LEADERSHIP_SWAP', 'MEMBER_SWAP',
    'TEMPORARY_DELEGATION', 'DELEGATION_EXTENSION', 'SELECTED_PERMISSION_REQUEST',
] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_TYPE_INFO: Record<RequestType, { label: string; supported: boolean; executor: string; note?: string }> = {
    DEPARTMENT_MEMBERSHIP: { label: 'Department membership (primary)', supported: true, executor: 'MembershipService (ADD primary / CHANGE_PRIMARY)' },
    SECONDARY_DEPARTMENT: { label: 'Secondary department', supported: true, executor: 'MembershipService (ADD secondary)' },
    MEMBERSHIP_REMOVAL: { label: 'Membership removal', supported: true, executor: 'MembershipService (END / SUSPEND)' },
    EMPLOYEE_TRANSFER: { label: 'Employee transfer', supported: true, executor: 'OrgTransferService (EMPLOYEE)' },
    BULK_TRANSFER: { label: 'Bulk transfer', supported: true, executor: 'OrgTransferService (EMPLOYEE, several people)' },
    CROSS_DEPARTMENT_TRANSFER: { label: 'Cross-department transfer', supported: true, executor: 'OrgTransferService (EMPLOYEE across departments)' },
    TEAM_TRANSFER: { label: 'Team transfer', supported: true, executor: 'OrgTransferService (TEAM)' },
    TEAM_CREATION: { label: 'Team creation', supported: true, executor: 'TeamOrganizationService.create (the unified team creation; nothing is created before approval)' },
    TEAM_LEAD_ASSIGNMENT: { label: 'Team lead assignment', supported: true, executor: 'OrgTransferService (EMPLOYEE to TEAM_LEAD)' },
    OPERATOR_ASSIGNMENT: { label: 'Operator assignment', supported: true, executor: 'OrgTransferService (EMPLOYEE to TEAM_OPERATOR)' },
    DEPARTMENT_HEAD_REPLACEMENT: { label: 'Department head replacement', supported: true, executor: 'OrgTransferService (DEPARTMENT_HEAD)' },
    LEADERSHIP_SWAP: { label: 'Leadership swap', supported: true, executor: 'OrgTransferService swap (DEPARTMENT_HEAD / TEAM_LEAD)' },
    MEMBER_SWAP: { label: 'Member swap', supported: true, executor: 'OrgTransferService swap (TEAM_OPERATOR / TEAM_MEMBER)' },
    TEMPORARY_DELEGATION: { label: 'Temporary delegation', supported: true, executor: 'DelegationService.approve' },
    DELEGATION_EXTENSION: { label: 'Delegation extension', supported: true, executor: 'DelegationService.extend' },
    SELECTED_PERMISSION_REQUEST: { label: 'Selected permission request', supported: true, executor: 'DelegationService.approve (SELECTED_PERMISSIONS)' },
};

export const REQUEST_STATUSES = [
    'DRAFT', 'SUBMITTED', 'PENDING_APPROVAL', 'PARTIALLY_APPROVED', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'ESCALATED',
    'EXECUTING', 'COMPLETED', 'EXECUTION_FAILED', 'NEEDS_REVIEW',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/** Statuses in which approvers may still decide. */
export const OPEN_STATUSES: readonly RequestStatus[] = ['PENDING_APPROVAL', 'PARTIALLY_APPROVED', 'ESCALATED'];
/** Statuses after which the request can be resubmitted as a new revision. */
export const RESUBMITTABLE: readonly RequestStatus[] = ['REJECTED', 'CANCELLED', 'EXPIRED', 'EXECUTION_FAILED', 'NEEDS_REVIEW', 'DRAFT'];

export const APPROVER_TYPES = ['COMPANY_ADMIN', 'SOURCE_DEPARTMENT_HEAD', 'DESTINATION_DEPARTMENT_HEAD', 'TEAM_LEAD', 'EXPLICIT_EMPLOYEE', 'DELEGATED_APPROVER'] as const;
export type ApproverType = (typeof APPROVER_TYPES)[number];
export const STAGE_STRATEGIES = ['ANY_ONE', 'ALL'] as const;
export type StageStrategy = (typeof STAGE_STRATEGIES)[number];
export const STAGE_MODES = ['SEQUENTIAL', 'PARALLEL'] as const;
export type StageMode = (typeof STAGE_MODES)[number];

export interface ApproverRule { type: ApproverType; companyMemberId?: string | null }

export interface WorkflowStage {
    key: string;
    name: string;
    order: number;
    approvers: ApproverRule[];
    strategy: StageStrategy;
    /** Hours to decide once the stage starts (null: no deadline). */
    deadlineHours: number | null;
}

export interface WorkflowConfig {
    name: string;
    requestType: RequestType;
    departmentId: string | null;
    teamId: string | null;
    includeSubdepartments: boolean;
    enabled: boolean;
    stageMode: StageMode;
    stages: WorkflowStage[];
    reminder: { enabled: boolean; everyHours: number; maxReminders: number };
    escalation: { enabled: boolean; afterHours: number; to: 'COMPANY_ADMIN' | 'PARENT_DEPARTMENT_HEAD' };
    reasons: { submit: boolean; approve: boolean };
    cancellation: { requesterMayWithdraw: boolean; adminMayCancel: boolean };
    /** Company Admins must submit too (otherwise they keep executing directly). */
    requireForCompanyAdmins: boolean;
    /** A pending request expires after this many days (null: never). Expiry never approves. */
    expireAfterDays: number | null;
    /** One person decides at most once per request (separation of duties). */
    separateApprovers: boolean;
}

export interface WorkflowView extends WorkflowConfig {
    id: string;
    revision: number;
    version: number;
    department: { id: string; name: string } | null;
    team: { id: string; name: string } | null;
    createdBy: { id: string | null; name: string | null };
    updatedBy: { id: string | null; name: string | null } | null;
    createdAt: string | null;
    updatedAt: string | null;
    openRequests: number;
}

/** What a request carries: one operation of an existing service. */
export type RequestPayload =
    | { kind: 'TRANSFER'; swap: boolean; input: TransferInput | SwapInput; basis: TransferBasis }
    | { kind: 'MEMBERSHIP'; change: MembershipChange; basis: MembershipBasis }
    /** ORG 10A: bulk department assignment (MembershipService.bulkApply; duplicates and conflicts are skipped there). */
    | { kind: 'BULK_MEMBERSHIP'; bulk: BulkMembershipInput; basis: MembershipBasis }
    /** ORG 10A: a team to create (TeamOrganizationService.create input, validated again at execution). */
    | { kind: 'TEAM_CREATION'; team: TeamCreationInput }
    | { kind: 'DELEGATION'; delegationId: string; delegationVersion: number }
    | { kind: 'DELEGATION_EXTENSION'; delegationId: string; endAt: string; delegationVersion: number };

export interface ResolvedApprover {
    userId: string;
    companyMemberId: string | null;
    name: string | null;
    ruleType: ApproverType;
    /** Acting for someone through a delegation in force. */
    actingFor: { userId: string; name: string | null; delegationId: string } | null;
    /** Added by escalation or reassignment (Company Admins when nobody else is eligible). */
    fallback: boolean;
}

export interface StageDecision {
    userId: string;
    name: string | null;
    decision: 'APPROVED' | 'REJECTED';
    reason: string | null;
    at: string;
    actingFor: { userId: string; delegationId: string } | null;
}

export interface StageView {
    index: number;
    key: string;
    name: string;
    strategy: StageStrategy;
    status: 'WAITING' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SKIPPED';
    approvers: ResolvedApprover[];
    decisions: StageDecision[];
    startedAt: string | null;
    dueAt: string | null;
    overdue: boolean;
    escalationLevel: number;
    remindersSent: number;
}

export interface RequestCapabilities {
    canApprove: boolean;
    canReject: boolean;
    canComment: boolean;
    canWithdraw: boolean;
    canCancel: boolean;
    canResubmit: boolean;
    canEscalate: boolean;
    canReassign: boolean;
    canRetryExecution: boolean;
    /** Why the caller cannot decide (shown beside disabled buttons). */
    decisionBlockedReason: string | null;
}

export interface RequestView {
    id: string;
    number: string;
    requestType: RequestType;
    typeLabel: string;
    title: string;
    status: RequestStatus;
    requester: { userId: string; name: string | null };
    source: { departmentId: string | null; departmentName: string | null; teamId: string | null; teamName: string | null } | null;
    destination: { departmentId: string | null; departmentName: string | null; teamId: string | null; teamName: string | null } | null;
    summary: Record<string, unknown> | null;
    reason: string | null;
    workflow: { id: string; name: string; revision: number; stageMode: StageMode } | null;
    stages: StageView[];
    currentApprovers: Array<{ userId: string; name: string | null }>;
    dueAt: string | null;
    overdue: boolean;
    execution: { status: string; result: Record<string, unknown> | null; error: { code: string; message: string } | null; completedAt: string | null } | null;
    revision: number;
    previousRequestId: string | null;
    capabilities: RequestCapabilities;
    version: number;
    submittedAt: string | null;
    createdAt: string | null;
    updatedAt: string | null;
}

export interface TimelineEntry {
    id: string;
    type: string;
    actor: { id: string | null; name: string | null } | null;
    actingFor: { userId: string; name: string | null; delegationId: string | null } | null;
    stageIndex: number | null;
    fromStatus: string | null;
    toStatus: string | null;
    decision: string | null;
    comment: string | null;
    details: Record<string, unknown> | null;
    createdAt: string | null;
}

/** POST /check: what the caller may do with an operation right now. */
export interface OperationCheck {
    requestType: RequestType | null;
    supported: boolean;
    /** DIRECT: execute with confirmation; APPROVAL: submit for approval; NOT_ALLOWED: neither. */
    mode: 'DIRECT' | 'APPROVAL' | 'NOT_ALLOWED';
    workflow: { id: string; name: string; revision: number; stages: number } | null;
    reason: string | null;
    rolloutMode: string;
}
