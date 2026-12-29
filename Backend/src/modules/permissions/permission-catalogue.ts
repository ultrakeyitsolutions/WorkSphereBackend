/**
 * The permission catalogue (PR 7): what each company permission is, where it is checked, and
 * whether it does anything today. One entry per permission seeded with scope COMPANY_MEMBER
 * (src/database/seeds/seed-permissions.ts: name, description, scope and assignableBy come from
 * there and are not repeated). tests/access-permission-catalogue.test.ts keeps them in step.
 *
 * Not an authorization engine: nothing here decides a request. It describes the existing
 * checks for the screens, the reports and the centralized evaluator planned in PR 8.
 */
import { MEMBER_PERMISSIONS } from '../../database/seeds/seed-permissions';
import { REPORT_SWITCHES } from '../manager/constants/report.constants';
import { UNIT_SWITCHES } from '../organization/units/unit.permissions';
import { DEFAULT_ON_MEMBER_PERMISSION_NAMES } from '../../database/seeds/seed-roles';
import { getRuleMode, AccessRule, RuleMode } from '../access-control/access-rules';
import { NOT_IMPLEMENTED_MANAGER_PERMISSIONS, RULE_GATED_MANAGER_PERMISSIONS } from '../access-control/manager-identity';

export const PERMISSION_MODULES = [
    'Dashboard', 'Projects', 'Tasks', 'Meetings', 'Calendar', 'Attendance', 'Timesheets', 'Leave',
    'Reports', 'Monitoring', 'Reviews', 'Teams', 'Employees', 'Notifications', 'Administration',
] as const;
export type PermissionModule = (typeof PERMISSION_MODULES)[number];

export type PermissionAction = 'VIEW' | 'CREATE' | 'UPDATE' | 'DELETE' | 'ASSIGN' | 'APPROVE' | 'REVIEW' | 'EXPORT' | 'MANAGE';

/**
 * ACTIVE              checked by the backend in every mode
 * RULE_GATED          checked when its correction rule (`rule`) is enforced; stored either way
 * MODULE_CONTROLLED   stored, but Module Access decides the screen: not edited per member
 * NOT_CHECKED         stored, but no endpoint checks it (visibility comes from modules and relationships)
 * NOT_IMPLEMENTED     no business operation exists to connect it to
 */
export type PermissionStatus = 'ACTIVE' | 'RULE_GATED' | 'MODULE_CONTROLLED' | 'NOT_CHECKED' | 'NOT_IMPLEMENTED';

export interface PermissionDefinition {
    key: string;
    label: string;
    module: PermissionModule;
    action: PermissionAction;
    /** MEMBER: account permission (Settings → Member Permissions). MANAGER: ManagerPermission record. */
    kind: 'MEMBER' | 'MANAGER';
    status: PermissionStatus;
    /** For RULE_GATED: the switch that makes it effective. */
    rule?: AccessRule;
    /** Editable per member through PUT /company/users/permissions. */
    memberEditable?: boolean;
    /** Members have it through their role unless an admin turns it off. */
    defaultOn?: boolean;
    /** Opens personal data, monitoring, approvals or exports. Never selected automatically. */
    sensitive?: boolean;
    /** Where the backend checks it. */
    enforcedAt: string[];
    /** Screens that read it. */
    frontend: string[];
    /** What must also hold for it to have an effect. */
    requires: string[];
    /** Same-sounding keys and how they relate (backward-compatible mapping). */
    related?: string[];
    note?: string;
    /** From the permission seed. */
    description?: string;
}

type Entry = Omit<PermissionDefinition, 'key' | 'kind' | 'defaultOn'> & { kind?: 'MEMBER' | 'MANAGER' };

const PROJECT_REL = 'An authorized relationship to the project (creator, in charge, member, or manager scope)';
const TASK_REL = 'Taking part in the task or its project (rule task-write)';

const MEMBER: Record<string, Entry> = {
    DASHBOARD_READ: { label: 'View dashboard', module: 'Dashboard', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: dashboard'], note: 'Role baseline; the dashboard module decides.' },
    PROJECT_READ: { label: 'View projects', module: 'Projects', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: projects', PROJECT_REL], note: 'Role baseline; project visibility comes from relationships (PR 4).' },
    PROJECT_CREATE: { label: 'Create projects', module: 'Projects', action: 'CREATE', status: 'ACTIVE', memberEditable: true, enforcedAt: ['POST /company/projects (authorizePermissions)', 'ProjectAccessService.canCreate (project-write: clients need an explicit grant)'], frontend: ['Projects → New project'], requires: ['Module: projects', 'Subscription project limit'], related: ['MANAGER_PROJECT_CREATE (not used: this member permission is the only control for creating projects)'] },
    PROJECT_UPDATE: { label: 'Edit projects', module: 'Projects', action: 'UPDATE', status: 'ACTIVE', memberEditable: true, enforcedAt: ['Project routes (authorizePermissions)', 'ProjectAccessService EDIT / MANAGE (project-write)'], frontend: ['Projects: pin, archive, edit, members (canEdit / canManage)'], requires: ['Module: projects', PROJECT_REL] },
    PROJECT_DELETE: { label: 'Delete projects', module: 'Projects', action: 'DELETE', status: 'RULE_GATED', rule: 'project-write', memberEditable: true, sensitive: true, enforcedAt: ['ProjectAccessService DELETE (project-write)'], frontend: ['Projects → Delete (canDelete)'], requires: ['Module: projects', PROJECT_REL], note: 'Creators delete their own projects without it.' },
    TASK_READ: { label: 'View tasks', module: 'Tasks', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: tasks', TASK_REL], note: 'Role baseline; task visibility comes from the project.' },
    TASK_CREATE: { label: 'Create tasks', module: 'Tasks', action: 'CREATE', status: 'RULE_GATED', rule: 'task-write', memberEditable: true, enforcedAt: ['TaskAccessService CREATE (task-write)', 'TaskAccessService.createTurnedOff (an Off, where organization permissions are enforced)'], frontend: ['Tasks → New task'], requires: ['Module: tasks', TASK_REL], note: 'Employees create tasks unless it is turned off for them; clients need it granted explicitly.', related: ['MANAGER_TASKS_CREATE (Manager Workspace only)'] },
    TASK_UPDATE: { label: 'Edit others\u2019 tasks', module: 'Tasks', action: 'UPDATE', status: 'RULE_GATED', rule: 'task-write', memberEditable: true, enforcedAt: ['TaskAccessService EDIT / WORK (task-write)'], frontend: ['Task edit form, status (canEdit / canUpdateStatus)'], requires: ['Module: tasks', TASK_REL], note: 'Creators, assignees and team leads edit without it.', related: ['MANAGER_TASKS_UPDATE (Manager Workspace only)'] },
    TASK_ASSIGN: { label: 'Assign tasks', module: 'Tasks', action: 'ASSIGN', status: 'RULE_GATED', rule: 'task-write', memberEditable: true, enforcedAt: ['TaskAccessService ASSIGN (task-write)'], frontend: ['Task assignee (canAssign)'], requires: ['Module: tasks', TASK_REL, 'An assignee who belongs to the project'], related: ['MANAGER_TASKS_ASSIGN (Manager Workspace only)'] },
    TASK_DELETE: { label: 'Delete others\u2019 tasks', module: 'Tasks', action: 'DELETE', status: 'RULE_GATED', rule: 'task-write', memberEditable: true, sensitive: true, enforcedAt: ['TaskAccessService DELETE (task-write)'], frontend: ['Task delete (canDelete)'], requires: ['Module: tasks', TASK_REL], note: 'Creators delete their own tasks without it.' },
    MEETING_READ: { label: 'View meetings', module: 'Meetings', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: meetings'], note: 'Role baseline; participants see their meetings.' },
    MEETING_CREATE: { label: 'Create meetings', module: 'Meetings', action: 'CREATE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: meetings'], note: 'Scheduling is open to members of the meetings module.' },
    MEETING_UPDATE: { label: 'Update meetings', module: 'Meetings', action: 'UPDATE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: meetings'], note: 'Organizers update their own meetings.' },
    MEETING_DELETE: { label: 'Cancel meetings', module: 'Meetings', action: 'DELETE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: meetings'], note: 'Organizers cancel their own meetings.' },
    QUICK_MEETING_CREATE: { label: 'Quick meetings', module: 'Meetings', action: 'CREATE', status: 'RULE_GATED', rule: 'member-permissions', memberEditable: true, enforcedAt: ['POST /company/calendar/quick-meeting', 'POST /meetings/instant', 'POST /meetings/requests'], frontend: ['Calendar → Quick meeting', 'Meetings Hub → Start instant meeting', 'Quick Meetings page'], requires: ['Module: meetings', 'Company feature: enableQuickMeetings', 'Plan quick-meeting limit'] },
    MEETING_INVITE_ANYONE: { label: 'Invite anyone to meetings', module: 'Meetings', action: 'MANAGE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: meetings'] },
    REPORT_READ: { label: 'View reports', module: 'Reports', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: ['Module: reports'], note: 'Role baseline; the reports module decides.' },
    REPORT_EXPORT: { label: 'Export reports', module: 'Reports', action: 'EXPORT', status: 'NOT_CHECKED', sensitive: true, enforcedAt: [], frontend: [], requires: ['Module: reports'], related: ['MANAGER_REPORTS_EXPORT (Manager Workspace exports)'] },
    ...Object.fromEntries(REPORT_SWITCHES.map((r): [string, Entry] => [r.key, {
        label: r.label, module: 'Reports', action: r.action, status: 'ACTIVE', sensitive: true,
        enforcedAt: [`GET /reports/:type${r.action === 'VIEW' ? '' : '/export'}`, 'GET /manager/reports/*'], frontend: ['Reports page', 'Manager Workspace → Reports'],
        requires: ['Module: reports (or Manager Workspace)'], note: 'Not set: managers follow their manager permissions; nobody else has it.',
    }])),
    ...Object.fromEntries(UNIT_SWITCHES.map((u): [string, Entry] => [u.key, {
        label: u.label, module: u.module, action: u.action, status: 'ACTIVE', sensitive: true, enforcedAt: u.routes, frontend: ['My Department', 'My Team'],
        requires: [`Module: ${u.page}`], note: 'Only for the department or team the person leads. Not set: nobody has it.',
    }])),
    LIVE_MONITORING_READ: { label: 'Live monitoring', module: 'Monitoring', action: 'VIEW', status: 'MODULE_CONTROLLED', sensitive: true, enforcedAt: ['Company dashboard widgets (admins)'], frontend: ['Company Admin monitoring pages'], requires: ['Module: live-monitoring / detailed-monitoring', 'Company feature: enableLiveMonitoring', 'Plan: LIVE_MONITORING'], related: ['Module Access "Live monitoring" (the control for members)', 'MANAGER_LIVE_MONITORING_VIEW (not active)'], note: 'Members see monitoring through Module Access; this permission adds nothing for them.' },
    USER_REVIEW_READ: { label: 'User reviews', module: 'Reviews', action: 'VIEW', status: 'MODULE_CONTROLLED', sensitive: true, enforcedAt: ['Company dashboard widgets (admins)'], frontend: ['Company Admin user-review page'], requires: ['Module: user-reviews'], related: ['Module Access "User reviews" (the control for members)'], note: 'Members see reviews through Module Access; resource-level review restrictions still apply.' },
    USER_PERMISSIONS_MANAGE: { label: 'Manage permissions', module: 'Administration', action: 'MANAGE', status: 'ACTIVE', sensitive: true, enforcedAt: ['PUT /company/users/permissions (authorizePermissions)'], frontend: ['Settings → Member Permissions', 'Module Access'], requires: [], note: 'Company Admins hold it through their role. Not assignable to members here.' },
    NOTIFICATION_SOUND_READ: { label: 'Notification sounds', module: 'Notifications', action: 'VIEW', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] },
    NOTIFICATION_SOUND_CREATE: { label: 'Add notification sounds', module: 'Notifications', action: 'CREATE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] },
    NOTIFICATION_SOUND_UPDATE: { label: 'Edit notification sounds', module: 'Notifications', action: 'UPDATE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] },
    NOTIFICATION_SOUND_DELETE: { label: 'Delete notification sounds', module: 'Notifications', action: 'DELETE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] },
    NOTIFICATION_SOUND_CONFIGURE: { label: 'Configure notification sounds', module: 'Notifications', action: 'MANAGE', status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] },
};

const WS = 'Manager Workspace access (module grant, company feature, plan)';
const SCOPE = 'The resource inside the manager\u2019s scope';
const LEVEL = 'An access level allowing it there (READ_ONLY never; LIMITED if listed; FULL)';
const mgr = (e: Omit<Entry, 'kind'>): Entry => ({ ...e, kind: 'MANAGER' });

const MANAGER: Record<string, Entry> = {
    MANAGER_DASHBOARD_VIEW: mgr({ label: 'Dashboard', module: 'Dashboard', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['GET /manager/dashboard, /manager/reports/summary'], frontend: ['Manager Workspace → Overview'], requires: [WS] }),
    MANAGER_TEAMS_VIEW: mgr({ label: 'View teams', module: 'Teams', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/teams*', '/manager/reports/activity'], frontend: ['Manager Workspace → Teams'], requires: [WS, SCOPE] }),
    MANAGER_TEAM_MEMBERS_VIEW: mgr({ label: 'View team members', module: 'Teams', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/teams/:id/members'], frontend: ['Manager Workspace → Teams'], requires: [WS, SCOPE] }),
    MANAGER_EMPLOYEE_PROFILE_VIEW: mgr({ label: 'Employee profiles', module: 'Employees', action: 'VIEW', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/employees*'], frontend: [], requires: [WS, SCOPE] }),
    MANAGER_PROJECTS_VIEW: mgr({ label: 'View projects', module: 'Projects', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/projects', '/manager/reports/project-performance'], frontend: [], requires: [WS, SCOPE] }),
    MANAGER_PROJECT_DETAILS_VIEW: mgr({ label: 'Project details', module: 'Projects', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/projects/:id*'], frontend: [], requires: [WS, SCOPE] }),
    MANAGER_PROJECT_CREATE: mgr({ label: 'Create projects', module: 'Projects', action: 'CREATE', status: 'NOT_IMPLEMENTED', enforcedAt: [], frontend: [], requires: [], related: ['PROJECT_CREATE (member permission: the one control for creating projects)'], note: 'Creating a project is governed by the member permission PROJECT_CREATE; a second switch would contradict it.' }),
    MANAGER_PROJECT_ASSIGN: mgr({ label: 'Assign people to projects', module: 'Projects', action: 'ASSIGN', status: 'RULE_GATED', rule: 'manager-permissions', enforcedAt: ['ProjectAccessService MANAGE through manager scope (project-write)'], frontend: ['Projects → members, in-charge, clients, team links (canManage)'], requires: ['PROJECT_UPDATE (member permission)', SCOPE, LEVEL, 'Rule project-write in enforce'], note: 'Only for projects the manager reaches through their scope; creators and people in charge are unaffected.' }),
    MANAGER_TASKS_VIEW: mgr({ label: 'View tasks', module: 'Tasks', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/tasks*', '/manager/reports/tasks, deadlines'], frontend: ['Manager Workspace → Tasks'], requires: [WS, SCOPE] }),
    MANAGER_TASKS_CREATE: mgr({ label: 'Create tasks', module: 'Tasks', action: 'CREATE', status: 'ACTIVE', enforcedAt: ['POST /manager/tasks'], frontend: [], requires: [WS, SCOPE, LEVEL] }),
    MANAGER_TASKS_ASSIGN: mgr({ label: 'Assign tasks', module: 'Tasks', action: 'ASSIGN', status: 'ACTIVE', enforcedAt: ['PATCH /manager/tasks/:id/assign'], frontend: [], requires: [WS, SCOPE, LEVEL, 'An assignee inside the scope'] }),
    MANAGER_TASKS_UPDATE: mgr({ label: 'Update tasks', module: 'Tasks', action: 'UPDATE', status: 'ACTIVE', enforcedAt: ['PUT /manager/tasks/:id, status, priority'], frontend: [], requires: [WS, SCOPE, LEVEL] }),
    MANAGER_TASKS_REVIEW: mgr({ label: 'Review tasks', module: 'Tasks', action: 'REVIEW', status: 'NOT_IMPLEMENTED', enforcedAt: [], frontend: [], requires: [], note: 'Tasks have no review or verification operation; statuses are company-defined stages.' }),
    MANAGER_REPORTS_TEAM_VIEW: mgr({ label: 'Team reports', module: 'Reports', action: 'VIEW', status: 'ACTIVE', enforcedAt: ['/manager/reports/team-performance, workload'], frontend: ['Manager Workspace → Reports'], requires: [WS, SCOPE] }),
    MANAGER_REPORTS_EMPLOYEE_VIEW: mgr({ label: 'Employee reports', module: 'Reports', action: 'VIEW', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/reports/employee-performance'], frontend: ['Manager Workspace → Reports'], requires: [WS, SCOPE] }),
    MANAGER_REPORTS_ATTENDANCE_VIEW: mgr({ label: 'Attendance reports', module: 'Attendance', action: 'VIEW', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/employees/:id/attendance', '/manager/reports/attendance-timesheet'], frontend: ['Manager Workspace → Reports'], requires: [WS, SCOPE] }),
    MANAGER_REPORTS_TIMESHEET_VIEW: mgr({ label: 'Timesheets', module: 'Timesheets', action: 'VIEW', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/employees/:id/timesheets'], frontend: ['Manager Workspace → Reports'], requires: [WS, SCOPE] }),
    MANAGER_LIVE_MONITORING_VIEW: mgr({ label: 'Live monitoring', module: 'Monitoring', action: 'VIEW', sensitive: true, status: 'NOT_IMPLEMENTED', enforcedAt: [], frontend: [], requires: [], related: ['Module Access "Live monitoring"'], note: 'Monitoring feeds are company-wide (Module Access); no per-employee monitoring exists to limit to a scope.' }),
    MANAGER_ESCALATIONS_VIEW: mgr({ label: 'Escalations', module: 'Employees', action: 'VIEW', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/employees/:id/escalations', '/manager/reports/escalations'], frontend: [], requires: [WS, SCOPE] }),
    MANAGER_CALENDAR_MANAGE: mgr({ label: 'Manage calendar', module: 'Calendar', action: 'MANAGE', status: 'RULE_GATED', rule: 'manager-permissions', enforcedAt: ['PUT/PATCH/DELETE /company/calendar/events/:id (CalendarService)'], frontend: ['Calendar event actions'], requires: ['Module: calendar', 'The event\u2019s organizer inside the scope', LEVEL], note: 'Never the company\u2019s calendar credentials (rule admin-endpoints).' }),
    MANAGER_MEETINGS_MANAGE: mgr({ label: 'Manage meetings', module: 'Meetings', action: 'MANAGE', status: 'RULE_GATED', rule: 'manager-permissions', enforcedAt: ['GET /meetings/team', 'GET /meetings/summary-metrics, /meetings/reports (team view)'], frontend: ['Meetings Hub → Team, team reports'], requires: ['Module: meetings', 'Manager identity, not suspended'], note: 'Replaces the system-role MANAGER check. Company-wide meetings: Company Admins only (enforce).' }),
    MANAGER_LEAVES_REVIEW: mgr({ label: 'Review leave', module: 'Leave', action: 'APPROVE', sensitive: true, status: 'RULE_GATED', rule: 'manager-permissions', enforcedAt: ['GET /manager/leave-requests', 'PATCH /manager/leave-requests/:id/approve|reject'], frontend: ['Manager Workspace → Approvals'], requires: [WS, 'Module: leave', 'The employee inside the scope', LEVEL, 'Not their own request'] }),
    MANAGER_ATTENDANCE_CORRECTIONS_REVIEW: mgr({ label: 'Review attendance corrections', module: 'Attendance', action: 'APPROVE', sensitive: true, status: 'RULE_GATED', rule: 'manager-permissions', enforcedAt: ['GET /manager/attendance-corrections', 'PATCH /manager/attendance-corrections/:id/approve|reject'], frontend: ['Manager Workspace → Approvals'], requires: [WS, 'Module: attendance', 'Company feature: enableAttendanceAdjustments', 'The employee inside the scope', LEVEL, 'Not their own request'] }),
    MANAGER_REPORTS_EXPORT: mgr({ label: 'Export reports', module: 'Reports', action: 'EXPORT', sensitive: true, status: 'ACTIVE', enforcedAt: ['/manager/reports/export'], frontend: ['Manager Workspace → Export, Download CSV'], requires: [WS, SCOPE] }),
};

/** The catalogue with its current state; `rules` gives each rule's mode now. */
export function permissionCatalogue(): { permissions: PermissionDefinition[]; rules: Record<string, RuleMode> } {
    const seeded = MEMBER_PERMISSIONS.filter((p) => (p.scope ?? 'COMPANY_MEMBER') === 'COMPANY_MEMBER');
    const permissions = seeded.map((seed): PermissionDefinition => {
        const entry = MEMBER[seed.name] ?? MANAGER[seed.name];
        const kind = MANAGER[seed.name] ? 'MANAGER' : 'MEMBER';
        const base: PermissionDefinition = entry
            ? { ...entry, key: seed.name, kind }
            : { key: seed.name, label: seed.name, module: 'Administration', action: 'VIEW', kind, status: 'NOT_CHECKED', enforcedAt: [], frontend: [], requires: [] };
        if (kind === 'MEMBER' && DEFAULT_ON_MEMBER_PERMISSION_NAMES.includes(seed.name)) base.defaultOn = true;
        // The text the seed already gives each permission: one description, not a second copy.
        if (!base.description && seed.description) base.description = seed.description;
        return base;
    });
    const rules: Record<string, RuleMode> = {};
    for (const rule of ['project-write', 'task-write', 'member-permissions', 'manager-permissions', 'manager-identity'] as AccessRule[]) {
        rules[rule] = getRuleMode(rule);
    }
    return { permissions, rules };
}

/** Whether a catalogue entry has an effect now (its rule enforced, if it has one). */
export function isEffectiveNow(definition: PermissionDefinition, rules: Record<string, RuleMode>): boolean {
    if (definition.status === 'ACTIVE') return true;
    if (definition.status === 'RULE_GATED') return !!definition.rule && rules[definition.rule] === 'enforce';
    return false;
}

/** Keys an admin may edit per member (PUT /company/users/permissions), in catalogue order. */
export const MEMBER_EDITABLE_PERMISSIONS: string[] = Object.entries(MEMBER).filter(([, e]) => e.memberEditable).map(([key]) => key);

/** For tests: every key with an entry. */
export const CATALOGUE_KEYS = { member: Object.keys(MEMBER), manager: Object.keys(MANAGER) };

/** Consistency with manager-identity (tests). */
export const MANAGER_STATUS_SOURCES = { NOT_IMPLEMENTED_MANAGER_PERMISSIONS, RULE_GATED_MANAGER_PERMISSIONS };
