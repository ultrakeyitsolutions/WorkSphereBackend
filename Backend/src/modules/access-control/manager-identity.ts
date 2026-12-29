/**
 * Manager identity, permissions and access levels (rule: manager-identity, PR 6).
 *
 * Six separate things, each decided on its own:
 *
 *   1. Identity          CompanyMember.memberType === 'MANAGER' with an ACTIVE membership, in
 *                        THIS company. User.role (global) and Team.leadId do not make a manager.
 *   2. Workspace access  the per-member 'manager' module grant (Module Access). Never implied.
 *   3. Action permissions the ManagerPermission record (permissions minus restrictions).
 *   4. Resource scope    ManagerAssignment rows, teams they lead or co-manage, projects in charge.
 *   5. Team Lead         Team.leadId: a team relationship, not manager identity.
 *   6. Project roles     creator / in-charge / member, decided by ProjectAccessService.
 *
 * Nothing here reads the database: TeamAccessService and the lifecycle service supply the facts.
 */
import { MANAGER_PERMISSIONS, ManagerAccessLevel } from '../manager/constants/manager.constants';

export const MANAGER_IDENTITY_RULE = 'manager-identity' as const;
export const MANAGER_MEMBER_TYPE = 'MANAGER';

/** Identity: typed Manager, with an active membership, in this company. */
export function isManagerIdentity(member: { memberType?: unknown; status?: unknown } | null | undefined): boolean {
    if (!member) return false;
    const status = String(member.status ?? 'ACTIVE').toUpperCase();
    return String(member.memberType ?? '').toUpperCase() === MANAGER_MEMBER_TYPE && status === 'ACTIVE';
}

/**
 * What a manager may do when no permission record exists, or when promoted without a choice
 * (rule in enforce). Viewing only: nothing sensitive, nothing that changes data.
 */
export const MANAGER_BASELINE_PERMISSIONS: string[] = [
    MANAGER_PERMISSIONS.DASHBOARD_VIEW,
    MANAGER_PERMISSIONS.TEAMS_VIEW,
    MANAGER_PERMISSIONS.TEAM_MEMBERS_VIEW,
    MANAGER_PERMISSIONS.PROJECTS_VIEW,
    MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW,
    MANAGER_PERMISSIONS.TASKS_VIEW,
];

/** Permissions that change data. READ_ONLY assignments never carry them. */
export const MANAGER_WRITE_PERMISSIONS = new Set<string>([
    MANAGER_PERMISSIONS.PROJECT_CREATE,
    MANAGER_PERMISSIONS.PROJECT_ASSIGN,
    MANAGER_PERMISSIONS.TASKS_CREATE,
    MANAGER_PERMISSIONS.TASKS_ASSIGN,
    MANAGER_PERMISSIONS.TASKS_UPDATE,
    MANAGER_PERMISSIONS.TASKS_REVIEW,
    MANAGER_PERMISSIONS.CALENDAR_MANAGE,
    MANAGER_PERMISSIONS.MEETINGS_MANAGE,
    MANAGER_PERMISSIONS.LEAVES_REVIEW,
    MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW,
]);

/**
 * What one assignment allows on its resource (team, employee, project), beyond viewing it.
 *
 *   READ_ONLY  view only: no write permission at all
 *   LIMITED    only the write permissions listed on the assignment itself
 *   FULL       every write permission the manager holds (still only inside this resource)
 *
 * The manager's own permission record always applies too: a level never adds a permission
 * the manager does not hold.
 */
export type WriteGrant = '*' | string[];

export function writeGrantFor(level: unknown, assignmentPermissions: unknown): WriteGrant {
    switch (String(level ?? ManagerAccessLevel.FULL).toUpperCase()) {
        case ManagerAccessLevel.READ_ONLY:
            return [];
        case ManagerAccessLevel.LIMITED:
            return (Array.isArray(assignmentPermissions) ? assignmentPermissions.map(String) : [])
                .filter((p) => MANAGER_WRITE_PERMISSIONS.has(p));
        default:
            return '*';
    }
}

/** Two ways to reach one resource: the wider wins. */
export function widerGrant(a: WriteGrant | undefined, b: WriteGrant): WriteGrant {
    if (a === '*' || b === '*') return '*';
    return [...new Set([...(a ?? []), ...b])];
}

/**
 * Manager permissions with no business operation to connect to (PR 7). Inactive in every mode,
 * shown as "Not active yet". Why, per key, in docs/ACCESS_CONTROL_BASELINE.md (PR 7):
 *   PROJECT_CREATE        creating a project is the member permission PROJECT_CREATE: one control only
 *   TASKS_REVIEW          tasks have no review or verification operation (statuses are company stages)
 *   LIVE_MONITORING_VIEW  monitoring is company-wide (Module Access); no per-employee monitoring exists
 */
export const NOT_IMPLEMENTED_MANAGER_PERMISSIONS: readonly string[] = [
    MANAGER_PERMISSIONS.PROJECT_CREATE,
    MANAGER_PERMISSIONS.TASKS_REVIEW,
    MANAGER_PERMISSIONS.LIVE_MONITORING_VIEW,
];

/**
 * Manager permissions connected in PR 7, behind rule `manager-permissions`: off and shadow keep
 * today's behaviour (they stay inactive), enforce applies them.
 */
export const RULE_GATED_MANAGER_PERMISSIONS: readonly string[] = [
    MANAGER_PERMISSIONS.PROJECT_ASSIGN,
    MANAGER_PERMISSIONS.CALENDAR_MANAGE,
    MANAGER_PERMISSIONS.MEETINGS_MANAGE,
    MANAGER_PERMISSIONS.LEAVES_REVIEW,
    MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW,
];

/** What the screens show as "Not active yet", for a mode of rule `manager-permissions`. */
export function inactiveManagerPermissions(mode: 'off' | 'shadow' | 'enforce'): string[] {
    return mode === 'enforce'
        ? [...NOT_IMPLEMENTED_MANAGER_PERMISSIONS]
        : [...NOT_IMPLEMENTED_MANAGER_PERMISSIONS, ...RULE_GATED_MANAGER_PERMISSIONS];
}

/**
 * Before PR 7: the eight permissions no endpoint checked. Kept for callers that list them all;
 * use inactiveManagerPermissions() for what is inactive now.
 */
export const UNENFORCED_MANAGER_PERMISSIONS: readonly string[] = [
    MANAGER_PERMISSIONS.PROJECT_CREATE,
    MANAGER_PERMISSIONS.PROJECT_ASSIGN,
    MANAGER_PERMISSIONS.TASKS_REVIEW,
    MANAGER_PERMISSIONS.LIVE_MONITORING_VIEW,
    MANAGER_PERMISSIONS.CALENDAR_MANAGE,
    MANAGER_PERMISSIONS.MEETINGS_MANAGE,
    MANAGER_PERMISSIONS.LEAVES_REVIEW,
    MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW,
];

/** Two explicit assignments on one resource: the more restrictive wins (PR 6.1). */
export function narrowerGrant(a: WriteGrant | undefined, b: WriteGrant): WriteGrant {
    if (a === undefined || a === '*') return b;
    if (b === '*') return a;
    return a.filter((p) => b.includes(p));
}

export function grantAllows(grant: WriteGrant | undefined, permission: string): boolean {
    if (grant === undefined) return false;
    return grant === '*' || grant.includes(permission);
}

/** Documented operations per access level (docs/ACCESS_CONTROL_BASELINE.md, report). */
export const ACCESS_LEVEL_OPERATIONS: Record<ManagerAccessLevel, string> = {
    [ManagerAccessLevel.READ_ONLY]: 'View the resource and its data. No create, update, assign, review or approval.',
    [ManagerAccessLevel.LIMITED]: 'View, plus only the write permissions listed on the assignment that the manager also holds.',
    [ManagerAccessLevel.FULL]: 'View, plus every write permission the manager holds, inside this resource only.',
};
