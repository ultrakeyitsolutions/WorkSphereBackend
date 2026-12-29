/**
 * Interactive Organization Chart (ORG 10B): shared vocabulary. The web and mobile contract files
 * (org-chart.contract.ts) describe the same shapes.
 *
 * The chart is a READ MODEL built from the existing records (Department, DepartmentMembership,
 * Team, TeamMembership, CompanyMember, OrgDelegation, OrgApprovalRequest). It stores nothing and
 * changes nothing: every move, transfer or swap goes through the existing services.
 *
 * Node identifiers are stable (derived from record ids, never from positions on screen):
 *   company:<companyId>                     the company root
 *   dept:<departmentId>                     a department or sub-department
 *   team:<teamId>                           a team
 *   pos:dept:<departmentId>:<memberId>      a person's place in a department (head, assistant, member)
 *   pos:team:<teamId>:<memberId>            a person's place in a team (lead, operator, member)
 *   acting:<delegationId>                   an acting leader (temporary; separate from the permanent one)
 *   vacant:dept:<departmentId>:HEAD         a vacant head position
 *   vacant:team:<teamId>:TEAM_LEAD          a vacant team lead position
 * A person placed in several units appears once per placement; `person.companyMemberId` is the
 * same, so clients highlight every placement and totals count the person once.
 */

export const CHART_NODE_TYPES = [
    'COMPANY', 'DEPARTMENT', 'SUB_DEPARTMENT', 'DEPARTMENT_HEAD', 'ASSISTANT_HEAD', 'DEPARTMENT_MEMBER',
    'TEAM', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER', 'ACTING_LEADER', 'VACANT_POSITION',
] as const;
export type ChartNodeType = (typeof CHART_NODE_TYPES)[number];

export const CHART_RELATIONS = [
    'DEPARTMENT_HIERARCHY', 'TEAM_OWNERSHIP', 'PERMANENT_LEADERSHIP', 'TEMPORARY_LEADERSHIP',
    'PRIMARY_MEMBERSHIP', 'SECONDARY_MEMBERSHIP', 'REPORTING', 'PENDING_CHANGE',
] as const;
export type ChartRelation = (typeof CHART_RELATIONS)[number];

export const CHART_VIEWS = ['ORGANIZATION', 'PEOPLE', 'LEADERSHIP', 'LIST'] as const;
export type ChartView = (typeof CHART_VIEWS)[number];

/** Who sees what (decided by DepartmentAccessService + the viewer's own positions). */
export type ChartScope = 'COMPANY' | 'LEADER' | 'SELF' | 'NONE';

export interface ChartPerson {
    companyMemberId: string;
    userId: string;
    name: string | null;
    avatar: string | null;
    designation: string | null;
    /** ACTIVE, or the member status when not active (suspended / removed are labelled, never hidden from admins). */
    status: string;
}

export interface ChartPending {
    requestId: string;
    number: string;
    requestType: string;
    status: string;
    title: string;
}

export interface ChartNodeActions {
    /** Company Admin actions; the existing forms and services decide again. */
    canOpen: boolean;
    canEdit: boolean;
    canAddSubDepartment: boolean;
    canAddTeam: boolean;
    canAssignLeader: boolean;
    canAddMembers: boolean;
    canTransfer: boolean;
    canSwap: boolean;
    canDelegate: boolean;
    canSimulate: boolean;
    /** Drag source (a person or team that can be moved through the move workflow). */
    canDrag: boolean;
    /** Drop target (a department or team that can receive people or teams). */
    canDrop: boolean;
}

export interface ChartNode {
    id: string;
    type: ChartNodeType;
    parentId: string | null;
    relation: ChartRelation | null;
    label: string;
    subtitle: string | null;
    unit: { kind: 'COMPANY' | 'DEPARTMENT' | 'TEAM'; id: string } | null;
    person: ChartPerson | null;
    status: string;
    depth: number;
    color: string | null;
    icon: string | null;
    /** Structure children not included in this response (departments / teams / leaders). */
    childCount: number;
    /** Direct people of a unit (unique people, primary + secondary); null when not visible to the viewer. */
    memberCount: number | null;
    /** People are loaded on demand (GET /nodes/:id/children). */
    hasPeople: boolean;
    badges: string[];
    acting: { delegationId: string; forName: string | null; endAt: string; timezone: string } | null;
    pending: ChartPending[];
    actions: ChartNodeActions;
}

export interface ChartLink {
    id: string;
    from: string;
    to: string;
    type: ChartRelation;
}

export interface ChartGraph {
    view: ChartView;
    scope: ChartScope;
    rootId: string;
    nodes: ChartNode[];
    links: ChartLink[];
    /** The depth limit was reached: deeper nodes have childCount > 0 and load with /nodes/:id/children. */
    truncated: boolean;
    generatedAt: string;
    rolloutMode: string;
}

export interface ChartPage<T> {
    items: T[];
    pagination: { page: number; limit: number; total: number; totalPages: number; hasNextPage: boolean };
}

export interface ChartFilters {
    status?: 'ACTIVE' | 'INACTIVE' | 'ALL';
    departmentId?: string;
    teamId?: string;
    position?: 'HEAD' | 'ASSISTANT_HEAD' | 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'MEMBER';
    activeDelegation?: boolean;
    membership?: 'PRIMARY' | 'SECONDARY' | 'ALL';
}

export interface ChartSearchResult {
    person: ChartPerson | null;
    unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string; name: string } | null;
    /** Node ids from the root to the match (expand them in order). */
    path: string[];
    nodeId: string;
    positions: string[];
}

export interface ChartStatistics {
    /** Unique people with an active department membership (never counted twice). */
    people: number;
    departments: number;
    subDepartments: number;
    teams: number;
    heads: number;
    assistantHeads: number;
    teamLeads: number;
    operators: number;
    vacancies: { heads: number; teamLeads: number };
    secondaryMemberships: number;
    withoutDepartment: number | null;
    activeDelegations: number;
    pendingChanges: number;
    maxDepth: number;
}

export interface ChartVacancy {
    nodeId: string;
    unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string; name: string };
    position: 'HEAD' | 'TEAM_LEAD';
    path: string[];
    reason: 'NONE' | 'NOT_EFFECTIVE';
    acting: { delegationId: string; name: string | null } | null;
}

export interface ChartMembershipView {
    person: ChartPerson;
    placements: Array<{
        nodeId: string;
        unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string; name: string };
        position: string;
        primary: boolean;
        status: string;
        path: string[];
    }>;
    acting: Array<{ delegationId: string; type: string; unitName: string | null; forName: string | null; endAt: string }>;
}

export interface ChartReportingStep {
    nodeId: string;
    person: ChartPerson | null;
    position: string;
    unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string; name: string } | null;
    acting: boolean;
    vacant: boolean;
}

/** One exported row (privacy-safe: no email, phone, internal ids beyond the chart's own node ids). */
export interface ChartExportRow {
    path: string;
    unit: string;
    unitType: string;
    position: string;
    name: string;
    designation: string;
    membership: string;
    acting: string;
    status: string;
}
