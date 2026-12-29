/**
 * Temporary delegation and acting leadership (ORG 8): shared vocabulary. The web and mobile
 * contract files (org-delegation.contract.ts) describe the same shapes.
 *
 * A delegation never changes permanent records: the department head, team lead and every
 * DepartmentMembership / TeamMembership stay as they are. While a delegation is in force, the
 * delegate receives *delegated paths*: copies of the source holder's current organizational
 * paths for the delegated unit, limited to the selected permissions (OrgPermissionEngine).
 * An acting title alone grants nothing; an empty permission list grants nothing.
 */
import type { ResourceScope } from '../permissions/org-permission.types';

export const DELEGATION_TYPES = ['ACTING_DEPARTMENT_HEAD', 'ACTING_ASSISTANT_HEAD', 'ACTING_TEAM_LEAD', 'ACTING_TEAM_OPERATOR', 'SELECTED_PERMISSIONS'] as const;
export type DelegationType = (typeof DELEGATION_TYPES)[number];

export const DELEGATION_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'EXPIRED', 'REVOKED', 'CANCELLED', 'REJECTED', 'SUSPENDED'] as const;
export type DelegationStatus = (typeof DELEGATION_STATUSES)[number];

/** Statuses that hold a delegation place (conflicts are checked against them). */
export const LIVE_DELEGATION_STATUSES: readonly DelegationStatus[] = ['PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE'];
/** Statuses in which the delegation may be in force (the time window decides). */
export const IN_FORCE_STATUSES: readonly DelegationStatus[] = ['SCHEDULED', 'ACTIVE'];
export const FINAL_DELEGATION_STATUSES: readonly DelegationStatus[] = ['EXPIRED', 'REVOKED', 'CANCELLED', 'REJECTED'];

/** Resource scopes a delegation can carry (never company-wide). */
export const DELEGATION_SCOPES = ['TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS'] as const satisfies readonly ResourceScope[];
export type DelegationScope = (typeof DELEGATION_SCOPES)[number];

/** Which permanent position the source must hold (and the delegate acts in). */
export const POSITION_OF_TYPE: Record<DelegationType, { unit: 'DEPARTMENT' | 'TEAM' | 'ANY'; position: string | null; label: string }> = {
    ACTING_DEPARTMENT_HEAD: { unit: 'DEPARTMENT', position: 'HEAD', label: 'Acting department head' },
    ACTING_ASSISTANT_HEAD: { unit: 'DEPARTMENT', position: 'ASSISTANT_HEAD', label: 'Acting assistant head' },
    ACTING_TEAM_LEAD: { unit: 'TEAM', position: 'TEAM_LEAD', label: 'Acting team lead' },
    ACTING_TEAM_OPERATOR: { unit: 'TEAM', position: 'TEAM_OPERATOR', label: 'Acting team operator' },
    SELECTED_PERMISSIONS: { unit: 'ANY', position: null, label: 'Selected permissions' },
};

/**
 * Authority that is never delegated, whatever is selected. Only organization-integrated
 * permissions (ORG_INTEGRATIONS) can be selected at all, so these are refused by construction;
 * they are listed so the refusal is explicit and reported by name.
 */
export const PROTECTED_AUTHORITY = [
    'SUPER_ADMIN', 'COMPANY_ADMIN', 'SUBSCRIPTION_MANAGE', 'BILLING_MANAGE', 'IMPERSONATE', 'SECURITY_SETTINGS_MANAGE',
    'USER_PERMISSIONS_MANAGE', 'ROLE_MANAGE', 'MODULE_ACCESS_MANAGE', 'ORG_PERMISSION_POLICY_MANAGE',
] as const;

export interface DelegationInput {
    type: DelegationType;
    sourceCompanyMemberId: string;
    delegateCompanyMemberId: string;
    departmentId?: string | null;
    teamId?: string | null;
    permissions: string[];
    resourceScope?: DelegationScope | null;
    startAt: string;
    endAt: string;
    reason?: string | null;
    leaveRequestId?: string | null;
}

export type DelegationIssueSeverity = 'BLOCKING' | 'WARNING' | 'INFO';
export interface DelegationIssue { code: string; severity: DelegationIssueSeverity; message: string }

export interface PersonLite { companyMemberId: string; userId: string; name: string | null; avatar: string | null }
export interface UnitLite { id: string; name: string; kind: 'DEPARTMENT' | 'TEAM'; status: string }

export interface DelegationView {
    id: string;
    type: DelegationType;
    typeLabel: string;
    status: DelegationStatus;
    /** In force right now (status SCHEDULED / ACTIVE and inside the time window). */
    inForce: boolean;
    source: PersonLite;
    delegate: PersonLite;
    department: UnitLite | null;
    team: UnitLite | null;
    permissions: string[];
    resourceScope: DelegationScope;
    startAt: string;
    endAt: string;
    timezone: string;
    reason: string | null;
    leaveRequestId: string | null;
    approvalRequestId: string | null;
    createdBy: { id: string | null; name: string | null };
    approvedBy: { id: string | null; name: string | null } | null;
    revokedBy: { id: string | null; name: string | null } | null;
    statusReason: string | null;
    leaveChanged: { at: string; startDate: string; endDate: string; status: string } | null;
    remainingSeconds: number | null;
    version: number;
    createdAt: string | null;
    updatedAt: string | null;
}

export interface DelegationPermissionImpact {
    /** Selected permissions the delegate would receive now (source holds them for the unit). */
    effective: string[];
    /** Selected but not held by the source for this unit (granted nothing). */
    notHeldBySource: string[];
    /** Selected but individually revoked from the delegate (granted nothing). */
    revokedForDelegate: string[];
    /** The delegate already holds them independently (unchanged). */
    alreadyHeld: string[];
    /** ENFORCED: delegated grants apply when in force. SHADOW / ESTIMATE: computed only. */
    basis: 'ENFORCED' | 'SHADOW' | 'ESTIMATE';
}

export interface DelegationPreview {
    input: DelegationInput;
    source: PersonLite | null;
    delegate: PersonLite | null;
    department: UnitLite | null;
    team: UnitLite | null;
    issues: DelegationIssue[];
    conflicts: Array<{ id: string; type: DelegationType; status: DelegationStatus; startAt: string; endAt: string; delegateName: string | null; sourceName: string | null }>;
    impact: DelegationPermissionImpact;
    requiresApproval: boolean;
    approvalWorkflow: { id: string; name: string; revision: number } | null;
    canSubmit: boolean;
    rolloutMode: string;
    note: string;
}

export interface DelegationDashboard {
    counts: { active: number; scheduled: number; pendingApproval: number; expiringSoon: number; expired: number; revoked: number; suspended: number; draft: number };
    rolloutMode: string;
    enforced: boolean;
}

export interface DelegationEventView {
    id: string;
    action: string;
    fromStatus: string | null;
    toStatus: string | null;
    actor: { id: string | null; name: string | null } | null;
    reason: string | null;
    details: Record<string, unknown> | null;
    createdAt: string | null;
}

export interface CoverageSuggestion {
    eligible: boolean;
    positions: Array<{ type: DelegationType; unit: UnitLite; position: string }>;
    note: string;
}
