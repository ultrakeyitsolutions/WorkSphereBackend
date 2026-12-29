/**
 * ORG 12C / 12D: organization analytics and health (read only, Company Admins).
 *
 * Counting conventions (stated in every response's `definitions`):
 *   - employees: distinct ACTIVE CompanyMember records of the company that are not clients.
 *   - memberships: DepartmentMembership / TeamMembership rows. One person may hold several.
 *   - positions: leadership seats (HEAD, ASSISTANT_HEAD, TEAM_LEAD, TEAM_OPERATOR).
 * Trends come only from stored events; each series says from when its history exists.
 */

export const HEALTH_SEVERITIES = ['CRITICAL', 'WARNING', 'INFORMATION'] as const;
export type HealthSeverity = (typeof HEALTH_SEVERITIES)[number];

export const HEALTH_ISSUE_TYPES = [
    'DEPARTMENT_WITHOUT_HEAD',
    'TEAM_WITHOUT_LEAD',
    'DUPLICATE_ACTIVE_HEAD',
    'DUPLICATE_ACTIVE_TEAM_LEAD',
    'TEAM_LEAD_RECORD_MISMATCH',
    'DUPLICATE_ACTIVE_PRIMARY',
    'EMPLOYEE_WITHOUT_PRIMARY',
    'EMPLOYEE_WITHOUT_DEPARTMENT',
    'ORPHANED_DEPARTMENT_MEMBERSHIP',
    'ORPHANED_TEAM_MEMBERSHIP',
    'UNMAPPED_TEAM',
    'TEAM_IN_INACTIVE_DEPARTMENT',
    'INACTIVE_EMPLOYEE_IN_POSITION',
    'INVALID_REPORTING_RELATIONSHIP',
    'CIRCULAR_HIERARCHY',
    'INCONSISTENT_COMPANY_REFERENCE',
    'EXPIRED_DELEGATION_NOT_CLOSED',
    'INVALID_DELEGATION_PARTICIPANT',
    'OVERDUE_APPROVAL',
    'APPROVAL_EXECUTION_FAILED',
    'APPROVAL_NEEDS_REVIEW',
    'UNPUBLISHED_PERMISSION_DRAFT',
    'ORPHANED_PERMISSION_POLICY',
    'UNSUPPORTED_POLICY_RULE',
] as const;
export type HealthIssueType = (typeof HEALTH_ISSUE_TYPES)[number];

/** Where an issue is resolved. Clients map a screen to their own route (web and mobile differ). */
export type ManagementScreen =
    | 'DEPARTMENTS' | 'DEPARTMENT' | 'TEAMS' | 'TEAM' | 'MEMBERS' | 'MEMBER_ORGANIZATION'
    | 'PERMISSIONS' | 'DELEGATIONS' | 'DELEGATION' | 'APPROVAL_WORKFLOWS' | 'REQUESTS' | 'REQUEST' | 'ORG_CHART' | 'TEAM_MAPPING';

export interface HealthLink { screen: ManagementScreen; id?: string | null; focus?: string | null }

export interface HealthUnit { kind: 'DEPARTMENT' | 'TEAM' | 'EMPLOYEE' | 'DELEGATION' | 'REQUEST' | 'POLICY' | 'COMPANY'; id: string | null; name: string | null }

export interface HealthIssue {
    type: HealthIssueType;
    severity: HealthSeverity;
    unit: HealthUnit;
    /** Names and record ids only (Company Admin view; the ids open the employee's organization screen): never emails or phones. */
    people: Array<{ companyMemberId: string; userId: string | null; name: string | null }>;
    explanation: string;
    resolution: string;
    link: HealthLink;
    detectedAt: string;
}

export interface HealthTypeSummary {
    type: HealthIssueType;
    severity: HealthSeverity;
    /** Exact number of affected records (from a count, never from the sample). */
    count: number;
    /** Issues returned for this type; `sampleLimited` says the list holds fewer than `count`. */
    sampleLimited: boolean;
    label: string;
}

export interface HealthReport {
    generatedAt: string;
    readOnly: true;
    totals: Record<HealthSeverity, number> & { all: number };
    types: HealthTypeSummary[];
    items: HealthIssue[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
    notes: string[];
}

export interface AnalyticsFilters {
    from: Date;
    to: Date;
    departmentId: string | null;
    includeSubdepartments: boolean;
    teamId: string | null;
    position: 'HEAD' | 'ASSISTANT_HEAD' | 'MEMBER' | 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'TEAM_MEMBER' | null;
    status: 'ACTIVE' | 'SUSPENDED' | 'ENDED' | 'ALL';
    teamPage: number;
    teamLimit: number;
}

export type TrendBucket = 'day' | 'week' | 'month';

export interface TrendSeries<P> {
    /** The oldest stored event of this kind for the company (null: none yet). Earlier buckets have no data, not zero activity. */
    availableSince: string | null;
    points: P[];
}

export const ACTIVITY_KINDS = ['STRUCTURE', 'LEADERSHIP', 'MEMBERSHIP', 'TRANSFER', 'PERMISSION', 'DELEGATION', 'APPROVAL', 'TEAM'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface ActivityItem {
    id: string;
    kind: ActivityKind;
    action: string;
    summary: string;
    at: string;
    actor: { name: string | null } | null;
    unit: HealthUnit | null;
    link: HealthLink | null;
}
