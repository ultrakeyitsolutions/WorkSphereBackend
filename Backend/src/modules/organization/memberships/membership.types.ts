/**
 * Multiple department memberships (ORG 7B–7D): API shapes. The web and mobile contract files
 * (org-membership.contract.ts) describe the same shapes.
 *
 * One person (CompanyMember) belongs to departments through DepartmentMembership only:
 *   PRIMARY    at most one ACTIVE per person
 *   SECONDARY  any number, one per department
 * Lifecycle ACTIVE → SUSPENDED → ACTIVE (as MEMBER) → ENDED. Ended records stay as history.
 * Team assignments never create department memberships on their own (only when the admin picks
 * "add secondary department" for a team in another department).
 */
import type { PermissionImpact, TransferIssue } from '../transfers/org-transfer.types';

export type MembershipStatus = 'ACTIVE' | 'SUSPENDED' | 'ENDED';
export type TeamLinkPosition = 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'TEAM_MEMBER';

export interface PersonRef { companyMemberId: string; userId: string; name: string | null; avatar: string | null; designation: string | null; status: string; memberType: string }

export interface TeamLinkView {
    teamId: string;
    teamName: string;
    teamStatus: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
    departmentId: string | null;
    departmentName: string | null;
    position: TeamLinkPosition;
    /** Whom the person reports to in this team (operator or lead); null for the lead. */
    reportsTo: { companyMemberId: string | null; name: string | null } | null;
    /** People who report to this person in this team. */
    reportsFromCount: number;
    since: string | null;
}

export interface MembershipView {
    id: string;
    departmentId: string;
    departmentName: string;
    departmentPath: string[];
    departmentStatus: string;
    isPrimary: boolean;
    position: string;
    status: MembershipStatus;
    startDate: string | null;
    endDate: string | null;
    suspendedAt: string | null;
    positionSince: string | null;
    assignedBy: { id: string | null; name: string | null };
    changeReason: string | null;
    /** The department's head (null when vacant). */
    head: { companyMemberId: string; name: string | null } | null;
    /** The person's teams in this department. */
    teams: TeamLinkView[];
    version: number;
}

export interface EmployeeOrganization {
    person: PersonRef;
    primary: MembershipView | null;
    secondary: MembershipView[];
    suspended: MembershipView[];
    /** Teams without a department, or in departments the person does not belong to. */
    otherTeams: TeamLinkView[];
    positions: Array<{ unitKind: 'DEPARTMENT' | 'TEAM'; unitId: string; unitName: string; position: string }>;
    counts: { active: number; suspended: number; ended: number; teams: number };
    canManage: boolean;
    rolloutMode: string;
}

export interface MembershipHistoryEntry {
    id: string;
    action: string;
    departmentId: string;
    departmentName: string;
    before: { status: string; isPrimary: boolean; position: string } | null;
    after: { status: string; isPrimary: boolean; position: string } | null;
    actor: { id: string | null; name: string | null };
    reason: string | null;
    createdAt: string | null;
    permissionImpact: { gained: string[]; lost: string[]; basis: string } | null;
}

/** ORG 7C: one change of one person's memberships. */
export type MembershipChange =
    | { kind: 'ADD'; companyMemberId: string; departments: Array<{ departmentId: string; primary?: boolean }> }
    | { kind: 'CHANGE_PRIMARY'; companyMemberId: string; departmentId: string; previousPrimary: 'KEEP_AS_SECONDARY' | 'END'; resolution?: MembershipResolution }
    | { kind: 'CONVERT_TO_SECONDARY'; companyMemberId: string; membershipId: string; replacementPrimaryMembershipId: string | null }
    | { kind: 'SUSPEND'; companyMemberId: string; membershipId: string; resolution?: MembershipResolution }
    | { kind: 'REACTIVATE'; companyMemberId: string; membershipId: string; asPrimary?: boolean }
    | { kind: 'END'; companyMemberId: string; membershipId: string; resolution?: MembershipResolution };

/** Explicit decisions for the dependencies of a membership that is suspended or ended. */
export interface MembershipResolution {
    /** The person's teams in this department: stay in them (department-derived access stops) or leave them. */
    teams?: 'KEEP' | 'END';
    /** Department leadership held through this membership: it must end (never kept, never restored). */
    leadership?: 'END';
    /** When the primary membership is suspended or ended and others remain: the new primary (null: none). */
    replacementPrimaryMembershipId?: string | null;
}

export interface MembershipBasis {
    /** Department.membershipVersion of every department involved. */
    departments: Record<string, number>;
    /** version of each of the person's ACTIVE / SUSPENDED memberships. */
    memberships: Record<string, number>;
}

export interface MembershipDependencies {
    teams: Array<TeamLinkView & { resolution: 'KEEP' | 'END' | null }>;
    departmentLeadership: Array<{ departmentId: string; departmentName: string; position: string }>;
    teamLeadership: Array<{ teamId: string; teamName: string }>;
    reporting: { reportsFromCount: number };
    projects: { assigned: number; inCharge: number; throughAffectedTeams: number };
    tasks: { open: number };
}

export interface MembershipPreview {
    kind: MembershipChange['kind'];
    summary: string;
    person: PersonRef;
    before: MembershipView[];
    after: Array<Pick<MembershipView, 'departmentId' | 'departmentName' | 'isPrimary' | 'position' | 'status'>>;
    dependencies: MembershipDependencies;
    /** Resolutions this change needs before it can be confirmed (field names of MembershipResolution). */
    requiredResolutions: string[];
    permissions: PermissionImpact;
    issues: TransferIssue[];
    basis: MembershipBasis;
    canExecute: boolean;
    rolloutMode: string;
    enforced: boolean;
    note: string;
}

export interface BulkMembershipInput {
    companyMemberIds: string[];
    departmentIds: string[];
    membershipType: 'PRIMARY' | 'SECONDARY';
}

export type BulkEntryCode = 'ELIGIBLE' | 'DUPLICATE' | 'SUSPENDED_EXISTS' | 'HAS_PRIMARY' | 'MEMBER_NOT_ELIGIBLE' | 'MEMBER_NOT_FOUND' | 'DEPARTMENT_NOT_ACTIVE';

export interface BulkMembershipEntry {
    companyMemberId: string;
    name: string | null;
    departmentId: string;
    departmentName: string;
    code: BulkEntryCode;
    message: string;
    permissions: { gained: string[]; lost: string[] } | null;
}

/** ORG 8A: which pairs a bulk preview page lists (issue details page across every pair). */
export type BulkPreviewFilter = 'ALL' | 'ISSUES' | 'ELIGIBLE';

export interface BulkIssueSummary {
    code: BulkEntryCode;
    count: number;
    message: string;
    /** Up to 20 people with this issue; page with `filter: 'ISSUES'` for every one. */
    people: Array<{ companyMemberId: string; name: string | null; departmentName: string }>;
}

export interface BulkMembershipPreview {
    membershipType: 'PRIMARY' | 'SECONDARY';
    totals: { pairs: number; eligible: number; duplicates: number; conflicts: number; ineligible: number; peopleGaining: number; peopleLosing: number };
    /** The page of pairs for `filter` (pagination counts the filtered pairs). */
    entries: BulkMembershipEntry[];
    /** ORG 8A: every skipped pair, grouped by code, whatever page is shown. */
    issueSummary: BulkIssueSummary[];
    filter: BulkPreviewFilter;
    pagination: { page: number; limit: number; total: number; totalPages: number; hasNextPage: boolean };
    basis: MembershipBasis;
    canExecute: boolean;
    rolloutMode: string;
    enforced: boolean;
    note: string;
}

export type DepartmentMemberFilter = 'ALL' | 'PRIMARY' | 'SECONDARY' | 'HEAD' | 'ASSISTANT_HEAD' | 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'MEMBER' | 'SUSPENDED';

export interface DepartmentMemberRow {
    membershipId: string;
    person: PersonRef;
    isPrimary: boolean;
    position: string;
    status: MembershipStatus;
    startDate: string | null;
    suspendedAt: string | null;
    teams: Array<{ teamId: string; teamName: string; position: TeamLinkPosition }>;
    reportsTo: string | null;
    version: number;
}

export interface EligiblePersonView extends PersonRef {
    primaryDepartment: { id: string; name: string } | null;
    departmentCount: number;
    /** With a department filter: their membership there (null: none). */
    inDepartment: { membershipId: string; status: MembershipStatus; isPrimary: boolean; position: string } | null;
    eligible: boolean;
    reason: string | null;
}
