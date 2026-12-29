/**
 * Organization transfers and swaps (ORG 6E / 6F): the request and response contract shared in
 * spirit with web and mobile (org-transfer.contract.ts there).
 */
export const TRANSFER_KINDS = ['EMPLOYEE', 'TEAM', 'DEPARTMENT_HEAD'] as const;
export type TransferKind = (typeof TRANSFER_KINDS)[number];
export const SWAP_KINDS = ['DEPARTMENT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'] as const;
export type SwapKind = (typeof SWAP_KINDS)[number];
/** Heads and leads: whether only the leadership changes hands, or the people also change units. */
export const SWAP_MODES = ['LEADERSHIP_ONLY', 'WITH_MEMBERSHIP'] as const;
export type SwapMode = (typeof SWAP_MODES)[number];
/** What happens to a person's department membership when the destination is another department. */
export const MEMBERSHIP_ACTIONS = ['MOVE', 'ADD', 'KEEP'] as const;
export type MembershipAction = (typeof MEMBERSHIP_ACTIONS)[number];
export type TeamResultPosition = 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'TEAM_MEMBER';

/** Versions the preview was computed on; execution refuses with STALE_PREVIEW when any moved. */
export interface TransferBasis {
    teams: Record<string, { version: number; leadershipVersion: number }>;
    /** ORG 7A: membershipVersion moves with every membership change of the department. */
    departments: Record<string, { version: number; leadershipVersion: number; membershipVersion?: number }>;
}

export interface EmployeeTransferInput {
    kind: 'EMPLOYEE';
    companyMemberIds: string[];
    source: { departmentId?: string | null; teamId?: string | null };
    destination: {
        departmentId?: string | null;
        teamId?: string | null;
        position?: TeamResultPosition | null;
        reportsToCompanyMemberId?: string | null;
        previousLeadPosition?: 'TEAM_OPERATOR' | 'TEAM_MEMBER' | null;
    };
    departmentMembership: MembershipAction;
}

export interface TeamTransferInput {
    kind: 'TEAM';
    teamId: string;
    destination: { departmentId: string };
    memberResolution: 'KEEP_CURRENT' | 'ADD_SECONDARY_MEMBERSHIP';
}

export interface HeadTransferInput {
    kind: 'DEPARTMENT_HEAD';
    companyMemberId: string;
    source: { departmentId: string };
    destination: { departmentId: string; previousHeadPosition?: 'ASSISTANT_HEAD' | 'MEMBER' | null };
    /** The person's membership in the source department after the transfer. */
    sourceMembership: 'END' | 'KEEP_AS_MEMBER';
}

export type TransferInput = EmployeeTransferInput | TeamTransferInput | HeadTransferInput;

export interface SwapInput {
    kind: SwapKind;
    mode: SwapMode;
    a: { companyMemberId: string; unitId: string };
    b: { companyMemberId: string; unitId: string };
    /** LEADERSHIP_ONLY: what each leader continues as in their current unit. */
    previousPosition?: 'ASSISTANT_HEAD' | 'MEMBER' | 'TEAM_OPERATOR' | 'TEAM_MEMBER' | null;
    /** Team swaps across departments (WITH_MEMBERSHIP): move department memberships too, or keep them. */
    departmentMembership?: 'MOVE' | 'KEEP';
}

export type IssueSeverity = 'BLOCKING' | 'WARNING' | 'INFO';
export interface TransferIssue { code: string; severity: IssueSeverity; message: string; companyMemberId?: string | null }

export interface UnitRef { id: string; name: string; kind: 'DEPARTMENT' | 'TEAM'; path?: string | null }
export interface PersonPlacement {
    departments: { id: string; name: string; position: string; isPrimary: boolean }[];
    teams: { id: string; name: string; position: TeamResultPosition; department: string | null }[];
}

export interface PermissionImpact {
    gained: string[];
    lost: string[];
    scopeChanged: string[];
    /** ENFORCED: organization policies apply now (rule enforced). ESTIMATE: what they would do; nothing changes today. */
    basis: 'ENFORCED' | 'ESTIMATE';
    policiesBefore: string[];
    policiesAfter: string[];
}

export interface SubjectImpact {
    companyMemberId: string;
    userId: string;
    name: string | null;
    avatar: string | null;
    side?: 'A' | 'B';
    current: PersonPlacement;
    after: PersonPlacement;
    leadership: { unit: string; position: string }[];
    reporting: { reportsTo: string | null; reportsFromCount: number; after: string | null };
    projects: { assigned: number; inCharge: number; throughSourceTeam: number };
    tasks: { open: number };
    permissions: PermissionImpact;
    issues: TransferIssue[];
}

export interface SubjectTotals {
    total: number; gaining: number; losing: number; scopeChanged: number; blocked: number; withLeadership: number;
    openTasks: number; projectsThroughSourceTeam: number;
    pagination: { page: number; limit: number; total: number; totalPages: number; hasNextPage: boolean };
}

export interface TransferPreview {
    operation: 'TRANSFER' | 'SWAP';
    kind: TransferKind | SwapKind;
    mode: SwapMode | null;
    summary: string;
    source: UnitRef | null;
    destination: UnitRef | null;
    /** ORG 7A: one page of per-person details (subjectTotals.pagination says which). */
    subjects: SubjectImpact[];
    /** ORG 7A: exact totals over every person involved, whatever the page. */
    subjectTotals: SubjectTotals;
    team: { id: string; name: string; people: number; projects: number; policies: number } | null;
    issues: TransferIssue[];
    basis: TransferBasis;
    canExecute: boolean;
    rolloutMode: string;
    enforced: boolean;
    note: string;
}

export interface TransferRecordView {
    id: string;
    operation: 'TRANSFER' | 'SWAP';
    kind: string;
    mode: string | null;
    summary: string;
    actor: { id: string | null; name: string | null };
    reason: string | null;
    createdAt: string | null;
    subjects: { companyMemberId: string; name: string | null; from: string | null; to: string | null }[];
    teamIds: string[];
    departmentIds: string[];
    impact: { gained: number; lost: number; basis: string };
}
