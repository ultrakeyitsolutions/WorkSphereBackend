/**
 * Read-only report on existing data that a permission correction would affect.
 *
 * Takes a plain driver `Db` and only ever calls find().
 * Mongoose models are used for their collection names only: they are never
 * connected here, so no index, collection or hook can be triggered.
 *
 * The result holds counts, permission/plan codes and a few record ids. Names,
 * emails and phone numbers are never even read from the database.
 */
import type { mongo } from 'mongoose';
import { User } from '../users/user.model';
import { Role } from '../roles/role.model';
import { Permission } from '../permissions/permission.model';
import { Company } from '../super-admin/companies/company.model';
import { TenantMembership } from '../super-admin/white-label/tenant-membership.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { CompanyModuleAccess } from '../companyadmin/module-access/module-access.model';
import { resolveOverrideState } from '../companyadmin/module-access/module-access.service';
import { SUPPORTED_MODULES } from '../companyadmin/module-access/module-access.constants';
import { ManagerPermission } from '../manager/models/manager-permission.model';
import { CompanyCalendarConfig } from '../calendar/company-calendar-config.model';
import { Project, ProjectSettings, ProjectInCharge, ProjectTeamMember, ProjectClient } from '../companyadmin/projects/project.model';
import { Task } from '../tasks/task.model';
import { Feature } from '../super-admin/features/features.model';
import { Plan } from '../super-admin/plans/plans.model';
import { PlanFeature } from '../super-admin/plan-features/plan-features.model';
import { isAdminRoleName } from '../permissions/effective-permissions';
import type { AccessRule } from './access-rules';

type Db = mongo.Db;

export interface PreflightFinding {
    id: string;
    title: string;
    /** review = someone should look before the rule is enforced; info = context only. */
    level: 'review' | 'info';
    /** The switch (access-rules.ts) or later change this matters for. */
    affects: AccessRule | 'member-permissions' | 'entitlement-lookup' | 'permission-catalogue';
    count: number;
    /** A few record ids (or permission/plan codes) to start from. */
    samples: string[];
}

export interface PreflightReport {
    generatedAt: string;
    totals: Record<string, number>;
    overrides: Array<{ permission: string; granted: number; revoked: number }>;
    findings: PreflightFinding[];
}

/** Permissions a Company Admin can switch per member today. */
export const WATCHED_PERMISSIONS = [
    'PROJECT_CREATE',
    'PROJECT_UPDATE',
    'PROJECT_DELETE',
    'QUICK_MEETING_CREATE',
    'LIVE_MONITORING_READ',
    'USER_REVIEW_READ',
];

/** Permission switches whose screen is really controlled by a module. */
const MODULE_FOR_PERMISSION: Record<string, string> = {
    LIVE_MONITORING_READ: 'live-monitoring',
    USER_REVIEW_READ: 'user-reviews',
};

const key = (...ids: unknown[]): string => ids.map(String).join(':');

export async function runAccessPreflight(db: Db, options: { sampleSize?: number } = {}): Promise<PreflightReport> {
    const sampleSize = options.sampleSize ?? 10;
    const rows = (model: { collection: { name: string } }, filter: object, projection: object): Promise<any[]> =>
        db.collection(model.collection.name).find(filter, { projection }).toArray();

    const [roles, permissions, users, members, tenantMembers, companies, moduleAccess, managerPermissions, calendarConfigs, features, plans, planFeatures] =
        await Promise.all([
            rows(Role, {}, { name: 1 }),
            rows(Permission, {}, { name: 1, scope: 1, assignableBy: 1 }),
            rows(User, { isDeleted: { $ne: true } }, { role: 1, companyId: 1, grantedPermissions: 1, revokedPermissions: 1, isActive: 1, status: 1, accountStatus: 1, deletionReason: 1 }),
            rows(CompanyMember, {}, { companyId: 1, userId: 1, memberType: 1, status: 1, permissionVersion: 1, grantedPermissions: 1, revokedPermissions: 1 }),
            rows(TenantMembership, { status: 'ACTIVE' }, { companyId: 1, userId: 1, role: 1 }),
            rows(Company, {}, { adminId: 1 }),
            rows(CompanyModuleAccess, {}, { companyId: 1, 'employeeOverrides.employeeId': 1, 'employeeOverrides.overrides': 1 }),
            rows(ManagerPermission, {}, { companyId: 1, managerId: 1 }),
            rows(CompanyCalendarConfig, {}, { companyId: 1, updatedBy: 1 }),
            rows(Feature, {}, { key: 1, isActive: 1 }),
            rows(Plan, { isActive: { $ne: false } }, { code: 1 }),
            rows(PlanFeature, { enabled: true }, { planId: 1, featureId: 1 }),
        ]);

    const findings: PreflightFinding[] = [];
    const add = (finding: Omit<PreflightFinding, 'count' | 'samples'>, items: unknown[]) =>
        findings.push({ ...finding, count: items.length, samples: items.slice(0, sampleSize).map(String) });

    // ── Lookups ───────────────────────────────────────────────────────────────
    const roleName = new Map<string, string>(roles.map((r) => [String(r._id), String(r.name || '')]));
    const userById = new Map<string, any>(users.map((u) => [String(u._id), u]));
    const roleOf = (userId: unknown): string => roleName.get(String(userById.get(String(userId))?.role)) || '';
    const isAdmin = (userId: unknown): boolean => isAdminRoleName(roleOf(userId));
    const isSuperAdmin = (userId: unknown): boolean => roleOf(userId).toUpperCase() === 'SUPER_ADMIN';
    const companyById = new Map<string, any>(companies.map((c) => [String(c._id), c]));

    // A record without a status is ACTIVE, the schema default (older documents may lack the field).
    const activeMembers = members.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE');
    const memberById = new Map<string, any>(members.map((m) => [String(m._id), m]));
    const managerMembers = activeMembers.filter((m) => m.memberType === 'MANAGER');
    const managerKeys = new Set(managerMembers.map((m) => key(m.companyId, m.userId)));
    const activeMemberKeys = new Set(activeMembers.map((m) => key(m.companyId, m.userId)));

    // Every company a user can currently sign in to.
    const companiesOfUser = new Map<string, Set<string>>();
    const link = (userId: unknown, companyId: unknown) => {
        if (!companyId || !userById.has(String(userId))) return;
        const set = companiesOfUser.get(String(userId)) || new Set<string>();
        set.add(String(companyId));
        companiesOfUser.set(String(userId), set);
    };
    users.forEach((u) => link(u._id, u.companyId));
    activeMembers.forEach((m) => link(m.userId, m.companyId));
    tenantMembers.forEach((m) => link(m.userId, m.companyId));
    const tenantRole = new Map<string, string>(tenantMembers.map((m) => [key(m.companyId, m.userId), String(m.role || '')]));

    // ── company-role ──────────────────────────────────────────────────────────
    const carriedAdmins: string[] = [];
    const designatedAdmins: string[] = [];
    for (const [userId, companyIds] of companiesOfUser) {
        const home = userById.get(userId)?.companyId;
        if (!isAdmin(userId) || isSuperAdmin(userId) || !home) continue;
        for (const companyId of companyIds) {
            if (companyId === String(home)) continue;
            const designated =
                String(companyById.get(companyId)?.adminId || '') === userId ||
                isAdminRoleName(tenantRole.get(key(companyId, userId)));
            (designated ? designatedAdmins : carriedAdmins).push(userId);
        }
    }
    add({ id: 'admin-role-carried-to-other-company', title: 'Admins of one company who are treated as admins of another company they only belong to (one entry per company)', level: 'review', affects: 'company-role' }, carriedAdmins);
    add({ id: 'admin-designated-in-other-company', title: 'Admins who are also the recorded admin of another company (would keep admin there)', level: 'info', affects: 'company-role' }, designatedAdmins);
    add({ id: 'admin-without-home-company', title: 'Company admins with no home company recorded on the account', level: 'review', affects: 'company-role' },
        users.filter((u) => isAdmin(u._id) && !isSuperAdmin(u._id) && !u.companyId).map((u) => u._id));
    add({ id: 'multi-company-users', title: 'Users who belong to more than one company', level: 'info', affects: 'company-role' },
        [...companiesOfUser].filter(([, ids]) => ids.size > 1).map(([id]) => id));
    // Non-admin accounts whose home company has no ACTIVE membership for them, split by why.
    // Only the first group needs attention: the others are switched off on purpose.
    const memberKeys = new Map<string, any>(members.map((m) => [key(m.companyId, m.userId), m]));
    const accountOff = (u: any): boolean =>
        u.isActive === false || ['SUSPENDED', 'DEACTIVATED', 'INACTIVE'].includes(String(u.status)) || u.accountStatus === 'SUSPENDED';
    const withoutActiveMembership = users.filter((u) => u.companyId && !isAdmin(u._id) && !activeMemberKeys.has(key(u.companyId, u._id)));
    const removed = withoutActiveMembership.filter((u) => u.deletionReason === 'REMOVED_FROM_COMPANY');
    const switchedOff = withoutActiveMembership.filter((u) => !removed.includes(u) && accountOff(u));
    const notActive = withoutActiveMembership.filter((u) => !removed.includes(u) && !switchedOff.includes(u) && memberKeys.has(key(u.companyId, u._id)));
    const missing = withoutActiveMembership.filter((u) => !removed.includes(u) && !switchedOff.includes(u) && !notActive.includes(u));
    add({ id: 'member-account-without-membership', title: 'Active non-admin accounts with no membership record in their home company (signed in without one today; review)', level: 'review', affects: 'company-role' },
        missing.map((u) => u._id));
    add({ id: 'member-account-membership-not-active', title: 'Active non-admin accounts whose home-company membership is suspended or inactive (refused at sign-in; existing sessions end when company-role is enforced)', level: 'info', affects: 'company-role' },
        notActive.map((u) => u._id));
    add({ id: 'member-account-switched-off', title: 'Suspended or deactivated accounts without an active membership (cannot sign in; no action needed)', level: 'info', affects: 'company-role' },
        switchedOff.map((u) => u._id));
    add({ id: 'member-account-removed-from-company', title: 'Accounts removed from their company (deliberate; no action needed)', level: 'info', affects: 'company-role' },
        removed.map((u) => u._id));
    add({ id: 'membership-without-user-or-company', title: 'Active memberships whose user or company no longer exists', level: 'review', affects: 'company-role' },
        activeMembers.filter((m) => !userById.has(String(m.userId)) || !companyById.has(String(m.companyId))).map((m) => m._id));

    // ── admin-endpoints ───────────────────────────────────────────────────────
    add({ id: 'calendar-credentials-saved-by-non-admin', title: 'Company calendar credentials last saved by someone who is not an admin', level: 'review', affects: 'admin-endpoints' },
        calendarConfigs.filter((c) => c.updatedBy && userById.has(String(c.updatedBy)) && !isAdmin(c.updatedBy)).map((c) => c._id));

    // ── manager-identity ──────────────────────────────────────────────────────
    // Module overrides may be stored under the user id or the membership id.
    const moduleOverride = new Map<string, Record<string, unknown>>();
    for (const doc of moduleAccess) {
        for (const entry of doc.employeeOverrides || []) {
            const member = memberById.get(String(entry.employeeId));
            const userId = userById.has(String(entry.employeeId)) ? entry.employeeId : member?.userId;
            if (userId) moduleOverride.set(key(doc.companyId, userId), entry.overrides || {});
        }
    }
    const moduleAllowed = (companyId: unknown, userId: unknown, moduleKey: string): boolean =>
        resolveOverrideState(moduleOverride.get(key(companyId, userId))?.[moduleKey]) === 'ALLOW';
    const permissionRecordKeys = new Set(managerPermissions.map((p) => key(p.companyId, p.managerId)));
    const managerGrantKeys = [...moduleOverride.keys()].filter((k) => {
        const [companyId, userId] = k.split(':');
        return moduleAllowed(companyId, userId, 'manager');
    });

    add({ id: 'manager-member-without-manager-role', title: 'Members typed Manager whose system role is not MANAGER (refused by routes that check the role)', level: 'review', affects: 'manager-identity' },
        managerMembers.filter((m) => userById.has(String(m.userId)) && !isAdmin(m.userId) && roleOf(m.userId).toUpperCase() !== 'MANAGER').map((m) => m.userId));
    add({ id: 'manager-role-without-manager-member', title: 'Users with system role MANAGER who are not a Manager in their home company', level: 'review', affects: 'manager-identity' },
        users.filter((u) => roleOf(u._id).toUpperCase() === 'MANAGER' && !managerKeys.has(key(u.companyId, u._id))).map((u) => u._id));
    add({ id: 'manager-member-without-workspace-grant', title: 'Members typed Manager without a Manager Workspace grant (expected unless an admin meant to grant it)', level: 'info', affects: 'manager-identity' },
        managerMembers.filter((m) => !moduleAllowed(m.companyId, m.userId, 'manager')).map((m) => m.userId));
    add({ id: 'workspace-grant-without-manager-member', title: 'People granted the Manager Workspace who are not typed Manager', level: 'review', affects: 'manager-identity' },
        managerGrantKeys.filter((k) => !managerKeys.has(k)).map((k) => k.split(':')[1]));
    add({ id: 'manager-member-without-permission-record', title: 'Members typed Manager with no manager permission record (they get the default set)', level: 'review', affects: 'manager-identity' },
        managerMembers.filter((m) => !permissionRecordKeys.has(key(m.companyId, m.userId))).map((m) => m.userId));
    add({ id: 'manager-permission-record-for-non-manager', title: 'Manager permission records for people who are not an active Manager', level: 'review', affects: 'manager-identity' },
        managerPermissions.filter((p) => !managerKeys.has(key(p.companyId, p.managerId))).map((p) => p._id));

    // ── Per-member permission overrides ───────────────────────────────────────
    const permissionIdByName = new Map<string, string>(permissions.map((p) => [String(p.name), String(p._id)]));
    const holds = (list: unknown, permission: string): boolean => {
        const id = permissionIdByName.get(permission);
        return !!id && Array.isArray(list) && list.some((value) => String(value) === id);
    };
    const overrides = WATCHED_PERMISSIONS.map((permission) => ({
        permission,
        granted: users.filter((u) => holds(u.grantedPermissions, permission)).length,
        revoked: users.filter((u) => holds(u.revokedPermissions, permission)).length,
    }));
    const hasOverrides = (u: any): boolean => (u.grantedPermissions?.length || 0) + (u.revokedPermissions?.length || 0) > 0;
    const multiCompany = (u: any): boolean => (companiesOfUser.get(String(u._id))?.size || 0) > 1;

    // PR 10A: since PR 9 a membership can hold its own lists (rule company-member-permissions).
    const migratedMembers = members.filter((m) => typeof m.permissionVersion === 'number' && m.permissionVersion >= 1);
    const migratedUsers = new Set(migratedMembers.map((m) => String(m.userId)));
    add({ id: 'overrides-on-multi-company-users', title: 'Users in several companies whose one set of permission overrides applies in all of them (account storage, no company-specific storage yet)', level: 'review', affects: 'member-permissions' },
        users.filter((u) => hasOverrides(u) && multiCompany(u) && !migratedUsers.has(String(u._id))).map((u) => u._id));
    add({ id: 'memberships-with-company-permissions', title: 'Memberships with company-specific permission storage (PR 9)', level: 'info', affects: 'company-member-permissions' },
        migratedMembers.map((m) => m._id));
    add({ id: 'memberships-with-company-overrides', title: 'Memberships whose company-specific lists grant or revoke something', level: 'info', affects: 'company-member-permissions' },
        migratedMembers.filter((m) => (m.grantedPermissions?.length || 0) + (m.revokedPermissions?.length || 0) > 0).map((m) => m._id));
    add({ id: 'ineffective-quick-meeting-revokes', title: 'Members whose "Create quick meetings" is switched off (not enforced today; they would lose it)', level: 'review', affects: 'member-permissions' },
        users.filter((u) => holds(u.revokedPermissions, 'QUICK_MEETING_CREATE')).map((u) => u._id));
    add({ id: 'ineffective-project-delete-grants', title: 'Members granted "Delete projects" (has no effect today; they would gain it)', level: 'review', affects: 'project-write' },
        users.filter((u) => holds(u.grantedPermissions, 'PROJECT_DELETE') && !isAdmin(u._id)).map((u) => u._id));
    for (const [permission, moduleKey] of Object.entries(MODULE_FOR_PERMISSION)) {
        add({ id: `${permission.toLowerCase().replace(/_/g, '-')}-without-module`, title: `Members granted ${permission} without the ${moduleKey} module override (the permission alone opens nothing)`, level: 'review', affects: 'member-permissions' },
            users.filter((u) => holds(u.grantedPermissions, permission) && !moduleAllowed(u.companyId, u._id, moduleKey)).map((u) => u._id));
    }

    // ── project-write: clients ────────────────────────────────────────────────
    const clientIds = [...new Set(activeMembers.filter((m) => m.memberType === 'CLIENT' && userById.has(String(m.userId)) && !isAdmin(m.userId)).map((m) => String(m.userId)))];
    const editingClients = clientIds.filter((id) => !holds(userById.get(id)?.revokedPermissions, 'PROJECT_UPDATE'));
    add({ id: 'clients-who-can-edit-projects', title: 'Clients holding the default "Edit projects" permission (would become read-only)', level: 'review', affects: 'project-write' }, editingClients);
    const clientIdSet = new Set(clientIds);
    const creators = await rows(Project, { deletedAt: null }, { createdById: 1 });
    add({ id: 'projects-created-by-clients', title: 'Projects created by a client (a sign that a company relies on client editing)', level: 'review', affects: 'project-write' },
        creators.filter((p) => clientIdSet.has(String(p.createdById))).map((p) => p._id));

    // ── task-write (PR 6A) ────────────────────────────────────────────────────
    // Explicit grants become effective under task-write (today nothing checks them on tasks).
    const TASK_WRITE_GRANTS = ['TASK_UPDATE', 'TASK_ASSIGN', 'TASK_DELETE'];
    const grantsTaskWrite = (u: any) => TASK_WRITE_GRANTS.some((p) => holds(u.grantedPermissions, p));
    add({ id: 'task-write-grants', title: 'Members (not admins, not clients) granted TASK_UPDATE, TASK_ASSIGN or TASK_DELETE: under task-write they gain those rights on tasks of projects they take part in', level: 'review', affects: 'task-write' },
        users.filter((u) => grantsTaskWrite(u) && !isAdmin(u._id) && !clientIdSet.has(String(u._id))).map((u) => u._id));
    add({ id: 'clients-with-task-write-grants', title: 'Clients granted TASK_UPDATE, TASK_ASSIGN or TASK_DELETE: the only clients who keep changing tasks under task-write', level: 'review', affects: 'task-write' },
        clientIds.filter((id) => grantsTaskWrite(userById.get(id))));
    add({ id: 'task-update-revocations', title: 'Members with TASK_UPDATE switched off: under task-write they edit only tasks they lead or created', level: 'info', affects: 'task-write' },
        users.filter((u) => holds(u.revokedPermissions, 'TASK_UPDATE') && !isAdmin(u._id)).map((u) => u._id));
    const clientTasks = clientIds.length
        ? await rows(Task, { createdBy: { $in: clientIds.map((id) => userById.get(id)._id) } }, { _id: 1 })
        : [];
    add({ id: 'tasks-created-by-clients', title: 'Tasks created by a client (without a grant, clients become read-only on tasks they are not assigned)', level: 'review', affects: 'task-write' },
        clientTasks.map((t) => t._id));
    const clientAssigned = clientIds.length
        ? await rows(Task, { assignedToId: { $in: clientIds.map((id) => userById.get(id)._id) } }, { _id: 1 })
        : [];
    add({ id: 'tasks-assigned-to-clients', title: 'Tasks assigned to a client (they keep working on these)', level: 'info', affects: 'task-write' },
        clientAssigned.map((t) => t._id));
    // Being assigned never opens a confidential project: these assignees cannot reach their task.
    const confidential = await rows(ProjectSettings, { isConfidential: true }, { projectId: 1 });
    const confidentialIds = confidential.map((c) => c.projectId);
    if (confidentialIds.length > 0) {
        const [projectRows, inCharge, projectMembers, projectClients, confidentialTasks] = await Promise.all([
            rows(Project, { _id: { $in: confidentialIds } }, { createdById: 1 }),
            rows(ProjectInCharge, { projectId: { $in: confidentialIds } }, { projectId: 1, userId: 1 }),
            rows(ProjectTeamMember, { projectId: { $in: confidentialIds } }, { projectId: 1, userId: 1 }),
            rows(ProjectClient, { projectId: { $in: confidentialIds } }, { projectId: 1, userId: 1 }),
            rows(Task, { projectId: { $in: confidentialIds }, assignedToId: { $ne: null } }, { projectId: 1, assignedToId: 1 }),
        ]);
        const direct = new Set<string>([
            ...projectRows.map((p) => key(p._id, p.createdById)),
            ...[...inCharge, ...projectMembers, ...projectClients].map((r) => key(r.projectId, r.userId)),
        ]);
        add({ id: 'confidential-tasks-assigned-without-project-access', title: 'Tasks in a confidential project assigned to someone not on it (they cannot open the task; add them to the project or reassign)', level: 'review', affects: 'task-write' },
            confidentialTasks.filter((t) => !direct.has(key(t.projectId, t.assignedToId)) && !isAdmin(t.assignedToId)).map((t) => t._id));
    } else {
        add({ id: 'confidential-tasks-assigned-without-project-access', title: 'Tasks in a confidential project assigned to someone not on it (they cannot open the task; add them to the project or reassign)', level: 'review', affects: 'task-write' }, []);
    }

    // ── Permission catalogue ──────────────────────────────────────────────────
    add({ id: 'permission-missing-from-catalogue', title: 'Assignable permissions missing from the catalogue', level: 'review', affects: 'permission-catalogue' },
        WATCHED_PERMISSIONS.filter((name) => !permissionIdByName.has(name)));
    add({ id: 'permission-not-assignable-by-admin', title: 'Assignable permissions whose scope or assignableBy would block company admins once that check works', level: 'review', affects: 'permission-catalogue' },
        permissions.filter((p) => WATCHED_PERMISSIONS.includes(p.name) && (p.scope !== 'COMPANY_MEMBER' || !(p.assignableBy || []).includes('COMPANY_ADMIN'))).map((p) => p.name));
    add({ id: 'permission-with-invalid-scope', title: 'Catalogue entries with a missing or unknown scope', level: 'review', affects: 'permission-catalogue' },
        permissions.filter((p) => !['COMPANY_MEMBER', 'SYSTEM'].includes(p.scope)).map((p) => p.name));

    // ── Plans: modules that depend on a feature found only by name matching ───
    const featureByKey = new Map<string, any>(features.filter((f) => f.isActive !== false).map((f) => [String(f.key), f]));
    const enabledPlanFeatures = new Set(planFeatures.map((pf) => key(pf.planId, pf.featureId)));
    const entitlements = [...new Set(SUPPORTED_MODULES.map((m) => m.entitlement).filter(Boolean) as string[])];
    add({ id: 'module-feature-missing', title: 'Features that modules depend on but that do not exist under their exact key', level: 'review', affects: 'entitlement-lookup' },
        entitlements.filter((name) => !featureByKey.has(name)));
    add({ id: 'plan-without-user-reviews', title: 'Active plans without USER_REVIEW_LINKS (User Reviews may work there only by loose name matching)', level: 'review', affects: 'entitlement-lookup' },
        plans.filter((p) => {
            const feature = featureByKey.get('USER_REVIEW_LINKS');
            return !feature || !enabledPlanFeatures.has(key(p._id, feature._id));
        }).map((p) => p.code || p._id));

    return {
        generatedAt: new Date().toISOString(),
        totals: {
            companies: companies.length,
            users: users.length,
            activeMemberships: activeMembers.length,
            managers: managerMembers.length,
            clients: clientIds.length,
            permissions: permissions.length,
        },
        overrides,
        findings,
    };
}

/** Plain-text version for the terminal. */
export function formatPreflightReport(report: PreflightReport): string {
    const line = (finding: PreflightFinding) =>
        `  [${finding.count === 0 ? 'ok' : finding.level}] ${finding.count}  ${finding.title}` +
        (finding.count > 0 ? `\n         ${finding.id}: ${finding.samples.join(', ')}${finding.count > finding.samples.length ? ', …' : ''}` : '');
    const groups = [...new Set(report.findings.map((f) => f.affects))];
    return [
        `Access preflight (read-only) ${report.generatedAt}`,
        '',
        'Totals',
        ...Object.entries(report.totals).map(([name, count]) => `  ${name}: ${count}`),
        '',
        'Per-member permission switches',
        ...report.overrides.map((o) => `  ${o.permission}: granted ${o.granted}, revoked ${o.revoked}`),
        ...groups.flatMap((group) => ['', group, ...report.findings.filter((f) => f.affects === group).map(line)]),
        '',
    ].join('\n');
}
