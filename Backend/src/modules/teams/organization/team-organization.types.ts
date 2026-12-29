/**
 * Team organization contract (ORG 4): the shapes the organization team endpoints return. Shared
 * in spirit with the web and mobile contract (department.contract.ts parses them fail-closed).
 */
import type { PaginationMeta, LeadershipIssue } from '../../organization/department.types';
import type { TeamPosition } from './team-membership.model';

export type { TeamPosition } from './team-membership.model';
export const TEAM_STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];
/** Position a replaced or demoted lead continues with. */
export type TeamResultingPosition = 'TEAM_OPERATOR' | 'TEAM_MEMBER';

export interface TeamPersonRef { companyMemberId: string; name: string | null }

export interface TeamLeadBrief {
    companyMemberId: string | null;
    name: string | null;
    avatar: string | null;
    /** False when suspended, removed or deactivated: the team is shown as without a lead. */
    effective: boolean;
}

export interface TeamActions {
    canEdit: boolean;
    canActivate: boolean;
    canDeactivate: boolean;
    canArchive: boolean;
    canRestore: boolean;
    canLinkDepartment: boolean;
    canManagePositions: boolean;
    canAddMembers: boolean;
    canViewHistory: boolean;
}

export interface TeamOrgSummary {
    id: string;
    name: string;
    code: string | null;
    description: string | null;
    color: string | null;
    icon: string | null;
    sortOrder: number;
    status: TeamStatus;
    version: number;
    leadershipVersion: number;
    department: { id: string; name: string; status: string } | null;
    /** The legacy reference (a designation or free text), shown only; never reinterpreted. */
    legacyDepartmentName: string | null;
    lead: TeamLeadBrief | null;
    leadVacant: boolean;
    operatorCount: number;
    memberCount: number;
    peopleCount: number;
    projectCount: number;
    createdAt: string | null;
    updatedAt: string | null;
    actions?: TeamActions;
}

export interface TeamOrgDetail extends TeamOrgSummary {
    createdBy: TeamPersonRef | null;
    updatedBy: TeamPersonRef | null;
    departmentPath: { id: string; name: string }[];
}

export interface TeamPositionView {
    companyMemberId: string;
    /** ORG 6C: the account id (Company Admin views only). */
    userId?: string | null;
    name: string | null;
    avatar: string | null;
    designation: string | null;
    position: TeamPosition;
    /** False for people added by the older team screens (no position record yet). */
    recorded: boolean;
    assignedAt: string | null;
    assignedBy: TeamPersonRef | null;
    startDate: string | null;
    reportsTo: TeamPersonRef | null;
    /** Operators: how many members report to them. */
    reportsCount: number;
    status: 'ACTIVE' | 'INVALID';
    issue: LeadershipIssue | null;
    issueMessage: string | null;
}

export interface PreviousTeamLeadView {
    companyMemberId: string | null;
    name: string | null;
    avatar: string | null;
    since: string | null;
    until: string | null;
    endedBy: TeamPersonRef | null;
    becamePosition: string | null;
    reason: string | null;
}

export interface TeamPositionsResponse {
    team: { id: string; name: string; status: TeamStatus; version: number };
    leadershipVersion: number;
    lead: TeamPositionView | null;
    vacancy: { leadVacant: boolean; reason: 'NO_LEAD' | 'LEAD_NOT_EFFECTIVE' | null };
    operators: TeamPositionView[];
    members: { items: TeamPositionView[]; pagination: PaginationMeta };
    previousLeads: PreviousTeamLeadView[];
    actions: TeamActions;
}

export type TeamEligibility =
    | 'ELIGIBLE'
    | 'MEMBER_SUSPENDED'
    | 'MEMBER_INACTIVE'
    | 'ACCOUNT_INACTIVE'
    | 'ALREADY_IN_TEAM'
    | 'ALREADY_LEAD'
    | 'ALREADY_OPERATOR'
    | 'TEAM_NOT_ACTIVE';

export interface EligibleTeamMemberView {
    companyMemberId: string;
    name: string | null;
    avatar: string | null;
    designation: string | null;
    primaryDepartment: { id: string; name: string } | null;
    positionHere: TeamPosition | null;
    otherTeams: { teamId: string; teamName: string; position: TeamPosition }[];
    otherTeamCount: number;
    eligible: boolean;
    eligibility: TeamEligibility;
    message: string;
    /** The team's department differs from the person's primary department (nothing is changed). */
    departmentNote: string | null;
}

export interface BulkPreviewEntry { companyMemberId: string; name: string | null; code: TeamEligibility | 'NOT_FOUND'; message: string; departmentNote: string | null }
export interface BulkPreviewResponse {
    position: TeamResultingPosition;
    eligible: BulkPreviewEntry[];
    alreadyAssigned: BulkPreviewEntry[];
    ineligible: BulkPreviewEntry[];
    departmentConflicts: number;
    /** ORG 7D: eligible people without an ACTIVE membership in the team's department (options: add secondary, transfer, cancel). */
    outsideDepartment?: string[];
}
export interface BulkAssignResponse {
    added: { companyMemberId: string; name: string | null }[];
    skipped: BulkPreviewEntry[];
    positions: TeamPositionsResponse;
}

export interface TeamReportingNode extends TeamPositionView { reports: TeamPositionView[]; reportsTotal: number }
export interface TeamReportingResponse {
    departmentHead: { companyMemberId: string; name: string | null; avatar: string | null } | null;
    lead: TeamPositionView | null;
    operators: TeamReportingNode[];
    directToLead: TeamPositionView[];
    directToLeadTotal: number;
    leadershipVersion: number;
}

export const TEAM_HISTORY_ACTIONS = [
    'CREATED', 'UPDATED', 'DEPARTMENT_LINKED', 'DEPARTMENT_UNLINKED', 'ACTIVATED', 'DEACTIVATED', 'ARCHIVED', 'RESTORED',
    'LEAD_ASSIGNED', 'LEAD_REPLACED', 'LEAD_REMOVED', 'OPERATOR_ASSIGNED', 'POSITION_CHANGED',
    'MEMBER_ADDED', 'MEMBER_REMOVED', 'BULK_ASSIGNED', 'REPORTING_CHANGED', 'POSITIONS_SYNCED',
    // ORG 6
    'PROJECTS_LINKED', 'PROJECTS_UNLINKED', 'MEMBER_TRANSFERRED_IN', 'MEMBER_TRANSFERRED_OUT', 'MEMBER_SWAPPED', 'TEAM_TRANSFERRED',
] as const;
export type TeamHistoryAction = (typeof TEAM_HISTORY_ACTIONS)[number];

export interface TeamHistoryEntryView {
    id: string;
    action: TeamHistoryAction;
    actor: TeamPersonRef | { id: string | null; name: string | null };
    createdAt: string | null;
    reason: string | null;
    version: number;
    leadershipVersion: number;
    changes: { field: string; from: string | number | null; to: string | number | null }[];
    subject: {
        companyMemberId: string | null; name: string | null;
        fromPosition: string | null; toPosition: string | null;
        fromReportsTo: TeamPersonRef | null; toReportsTo: TeamPersonRef | null;
    } | null;
    related: TeamPersonRef | null;
    bulk: { count: number; names: string[] } | null;
    department: { from: { id: string; name: string | null } | null; to: { id: string; name: string | null } | null } | null;
}

export interface TeamDependenciesView {
    team: { id: string; name: string; status: TeamStatus; version: number };
    lead: TeamLeadBrief | null;
    operatorCount: number;
    memberCount: number;
    members: { items: { companyMemberId: string; name: string | null; position: TeamPosition }[]; total: number; truncated: boolean };
    projects: { total: number; items: { id: string; name: string }[]; truncated: boolean };
    managerCount: number;
    managerAssignments: number;
    department: { id: string; name: string; status: string } | null;
    /** With ?departmentId=: who is not in that department, or has another primary department. */
    departmentConflicts: null | {
        departmentId: string;
        departmentName: string | null;
        notInDepartment: number;
        primaryElsewhere: number;
        samples: { companyMemberId: string; name: string | null; primaryDepartment: string | null; inDepartment: boolean }[];
    };
}

export interface MyTeamEntry {
    team: { id: string; name: string; code: string | null; status: TeamStatus; color: string | null; icon: string | null };
    department: { id: string; name: string } | null;
    position: TeamPosition;
    lead: { name: string | null; avatar: string | null } | null;
    reportsTo: { name: string | null; position: TeamPosition } | null;
    assignedAt: string | null;
}

export interface TeamStatsView {
    total: number; active: number; inactive: number; archived: number;
    unmapped: number; withLead: number; withoutLead: number; operators: number; members: number;
    /** ORG 6B: distinct linked projects of the teams counted. */
    linkedProjects?: number;
    /** ORG 6B: the filters the numbers were computed for (null: the whole company). */
    filtered?: boolean;
}

export interface TeamOrgListResponse { items: TeamOrgSummary[]; pagination: PaginationMeta }
export interface TeamOrgMutationResponse { team: TeamOrgDetail; affectedIds: string[]; notes: string[] }
export interface TeamPositionsMutationResponse { positions: TeamPositionsResponse; affectedMemberIds: string[]; notes: string[] }
