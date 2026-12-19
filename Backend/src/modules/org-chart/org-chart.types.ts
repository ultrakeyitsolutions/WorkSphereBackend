export type OrgTier = 'ADMIN' | 'MANAGER' | 'LEAD' | 'MEMBER';

export interface OrgPerson {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    avatar: string | null;
    /** Company role name (e.g. "Developer"), falls back to the member type. */
    role: string | null;
    designation: string | null;
    isActive: boolean;
}

export interface OrgTeam {
    id: string;
    name: string;
    code: string | null;
    lead: OrgPerson | null;
    /** Lead + members, unique, excluding the team's managers. */
    memberCount: number;
    /** null when the tree is served in lazy mode; load with GET /org-chart/teams/:teamId. */
    members: OrgPerson[] | null;
    managerIds: string[];
}

export interface OrgManager {
    person: OrgPerson;
    teamCount: number;
    /** Unique people across all of this manager's teams. */
    memberCount: number;
    teams: OrgTeam[];
}

export type OrgWarningType = 'LOOP' | 'MULTI_TEAM' | 'MULTI_MANAGER_TEAM' | 'STALE_TEAM_MEMBER' | 'TEAM_WITHOUT_MANAGER';

export interface OrgWarning {
    type: OrgWarningType;
    message: string;
    userIds?: string[];
    teamIds?: string[];
}

export interface OrgChart {
    company: { id: string; name: string; logoUrl: string | null; admin: OrgPerson | null };
    stats: { members: number; managers: number; teams: number; unassigned: number };
    managers: OrgManager[];
    unassigned: { people: OrgPerson[]; teams: OrgTeam[] };
    warnings: OrgWarning[];
    lazy: boolean;
    includeInactive: boolean;
}

export interface OrgSearchResult {
    person: OrgPerson;
    tier: OrgTier;
    /** Where the person sits in the tree, so the client can expand that path. */
    path: { managerId: string | null; teamId: string | null; unassigned: boolean };
}

export interface OrgPersonDetails {
    person: OrgPerson;
    tier: OrgTier;
    managers: OrgPerson[];
    teams: { id: string; name: string }[];
    openTasks: number;
}
