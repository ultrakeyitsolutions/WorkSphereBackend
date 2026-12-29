/**
 * Read-only manager identity reconciliation (PR 6I). Lists the records an admin should look at
 * before the manager-identity rule is enforced. It never writes: no promotion, no grant, no
 * restored suspension, no cleanup. A corrective migration needs its own approval.
 *
 * Output holds counts and record ids only: never names, emails or permission contents.
 */
import type { mongo } from 'mongoose';
import { User } from '../users/user.model';
import { Role } from '../roles/role.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { CompanyModuleAccess } from '../companyadmin/module-access/module-access.model';
import { resolveOverrideState } from '../companyadmin/module-access/module-access.service';
import { ManagerPermission } from '../manager/models/manager-permission.model';
import { ManagerAssignment } from '../manager/models/manager-assignment.model';
import { Team } from '../teams/team.model';
import { Project } from '../companyadmin/projects/project.model';
import { ALL_MANAGER_PERMISSION_KEYS, DEFAULT_MANAGER_PERMISSIONS, MANAGER_PERMISSIONS, ManagerAssignmentType } from '../manager/constants/manager.constants';
import { MANAGER_BASELINE_PERMISSIONS } from './manager-identity';
import { isAdminRoleName } from '../permissions/effective-permissions';

type Db = mongo.Db;

export interface ReconciliationFinding {
    id: string;
    title: string;
    /** review: look before enforcing; info: context. */
    level: 'review' | 'info';
    /** What a later, separately approved correction might do. Nothing is done here. */
    suggestedAction: string;
    count: number;
    samples: string[];
}

export interface ReconciliationReport {
    generatedAt: string;
    mode: 'dry-run';
    totals: Record<string, number>;
    findings: ReconciliationFinding[];
}

const key = (...ids: unknown[]): string => ids.map(String).join(':');
const KNOWN = new Set<string>(ALL_MANAGER_PERMISSION_KEYS);
const BASELINE = new Set<string>(MANAGER_BASELINE_PERMISSIONS);

/** Rule-gated manager keys: [key, operation opened in enforce, needs the Manager Workspace]. */
const DEFAULT_IMPACT_GAINS: Array<[string, string, boolean]> = [
    [MANAGER_PERMISSIONS.PROJECT_ASSIGN, 'change settings and people of projects reached through scope', false],
    [MANAGER_PERMISSIONS.CALENDAR_MANAGE, 'edit, reschedule or cancel events of people in scope', false],
    [MANAGER_PERMISSIONS.MEETINGS_MANAGE, 'team meeting views', false],
    [MANAGER_PERMISSIONS.LEAVES_REVIEW, 'approve or reject leave in scope', true],
    [MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW, 'approve or reject attendance corrections in scope', true],
];

export async function runManagerReconciliation(db: Db, options: { sampleSize?: number; now?: Date } = {}): Promise<ReconciliationReport> {
    const sampleSize = options.sampleSize ?? 10;
    const now = options.now ?? new Date();
    const rows = (model: { collection: { name: string } }, filter: object, projection: object): Promise<any[]> =>
        db.collection(model.collection.name).find(filter, { projection }).toArray();

    const [roles, users, members, moduleAccess, permissions, assignments, teams, projects] = await Promise.all([
        rows(Role, {}, { name: 1 }),
        rows(User, { isDeleted: { $ne: true } }, { role: 1, companyId: 1, status: 1 }),
        rows(CompanyMember, {}, { companyId: 1, userId: 1, memberType: 1, status: 1 }),
        rows(CompanyModuleAccess, {}, { companyId: 1, 'employeeOverrides.employeeId': 1, 'employeeOverrides.overrides': 1 }),
        rows(ManagerPermission, {}, { companyId: 1, managerId: 1, permissions: 1, restrictions: 1, isSuspended: 1 }),
        rows(ManagerAssignment, { isActive: true }, { companyId: 1, managerId: 1, assignmentType: 1, teamId: 1, employeeId: 1, projectId: 1, departmentId: 1, endDate: 1, accessLevel: 1 }),
        rows(Team, {}, { companyId: 1, isArchived: 1, isActive: 1, leadId: 1 }),
        rows(Project, {}, { companyId: 1, deletedAt: 1 }),
    ]);

    const findings: ReconciliationFinding[] = [];
    const add = (finding: Omit<ReconciliationFinding, 'count' | 'samples'>, items: unknown[]) => {
        const unique = [...new Set(items.map(String))];
        findings.push({ ...finding, count: unique.length, samples: unique.slice(0, sampleSize) });
    };

    const roleName = new Map<string, string>(roles.map((r) => [String(r._id), String(r.name || '')]));
    const userById = new Map<string, any>(users.map((u) => [String(u._id), u]));
    const roleOf = (userId: unknown) => roleName.get(String(userById.get(String(userId))?.role)) || '';
    const isAdmin = (userId: unknown) => isAdminRoleName(roleOf(userId));
    const memberOf = new Map<string, any>(members.map((m) => [key(m.companyId, m.userId), m]));
    const memberById = new Map<string, any>(members.map((m) => [String(m._id), m]));
    const isActive = (m: any) => !!m && (m.status ?? 'ACTIVE') === 'ACTIVE';
    const isManager = (companyId: unknown, userId: unknown) => {
        const m = memberOf.get(key(companyId, userId));
        return isActive(m) && m.memberType === 'MANAGER';
    };
    const managers = members.filter((m) => isActive(m) && m.memberType === 'MANAGER');
    const permissionOf = new Map<string, any>(permissions.map((p) => [key(p.companyId, p.managerId), p]));

    // Workspace grants, stored under the user id or the membership id.
    const grants: Array<{ companyId: string; userId: string }> = [];
    for (const doc of moduleAccess) {
        for (const entry of doc.employeeOverrides || []) {
            const state = resolveOverrideState(entry.overrides?.manager);
            if (state !== 'ALLOW') continue;
            const member = memberById.get(String(entry.employeeId));
            const userId = userById.has(String(entry.employeeId)) ? String(entry.employeeId) : member ? String(member.userId) : String(entry.employeeId);
            grants.push({ companyId: String(doc.companyId), userId });
        }
    }

    // ── 1. Identity ──────────────────────────────────────────────────────────
    add({ id: 'manager-role-not-typed-manager', level: 'review', title: 'System role MANAGER, but not typed Manager in their home company (not a manager under the rule)', suggestedAction: 'Promote through Members, or change the system role' },
        users.filter((u) => roleOf(u._id).toUpperCase() === 'MANAGER' && !isManager(u.companyId, u._id)).map((u) => u._id));
    add({ id: 'typed-manager-other-role', level: 'info', title: 'Typed Manager whose system role is not MANAGER (identity comes from the membership; routes that check the role may refuse them)', suggestedAction: 'None needed for the rule' },
        managers.filter((m) => userById.has(String(m.userId)) && !isAdmin(m.userId) && roleOf(m.userId).toUpperCase() !== 'MANAGER').map((m) => m.userId));
    add({ id: 'team-lead-without-manager-identity', level: 'info', title: 'Team Leads who are not typed Manager (under the rule they keep their team, not manager scope)', suggestedAction: 'Promote them if they should manage' },
        teams.filter((t) => t.leadId && !t.isArchived && !isManager(t.companyId, t.leadId) && !isAdmin(t.leadId)).map((t) => t.leadId));

    // ── 2. Manager records without an active membership ───────────────────────
    add({ id: 'permission-record-without-active-membership', level: 'review', title: 'Manager permission records for people without an active membership in that company', suggestedAction: 'Leave (history) or remove in a reviewed cleanup' },
        permissions.filter((p) => !isActive(memberOf.get(key(p.companyId, p.managerId)))).map((p) => p._id));
    add({ id: 'assignment-without-active-membership', level: 'review', title: 'Active assignments of people without an active membership in that company', suggestedAction: 'End these assignments' },
        assignments.filter((a) => !isActive(memberOf.get(key(a.companyId, a.managerId)))).map((a) => a._id));
    add({ id: 'assignment-of-non-manager', level: 'review', title: 'Active assignments of members who are not typed Manager (left over from a demotion or set up for a Team Lead)', suggestedAction: 'End them, or promote the person' },
        assignments.filter((a) => isActive(memberOf.get(key(a.companyId, a.managerId))) && !isManager(a.companyId, a.managerId) && !isAdmin(a.managerId)).map((a) => a._id));

    // ── 3. Permission records ─────────────────────────────────────────────────
    add({ id: 'manager-without-permission-record', level: 'review', title: 'Managers with no permission record (today: the default set, including exports and reviews; under the rule: view only)', suggestedAction: 'Choose their permissions in Managers' },
        managers.filter((m) => !permissionOf.has(key(m.companyId, m.userId))).map((m) => m.userId));
    const sameSet = (list: unknown[], set: string[]) => list.length === set.length && set.every((p) => list.includes(p));
    add({ id: 'manager-on-default-permissions', level: 'info', title: 'Managers holding exactly the old default set (it includes exporting reports and reviewing leave and attendance)', suggestedAction: 'Review whether each needs every permission' },
        managers.filter((m) => sameSet(permissionOf.get(key(m.companyId, m.userId))?.permissions || [], DEFAULT_MANAGER_PERMISSIONS)).map((m) => m.userId));
    add({ id: 'permission-record-unknown-keys', level: 'review', title: 'Permission records holding keys that are not in the manager catalogue (they do nothing)', suggestedAction: 'Remove the unknown keys' },
        permissions.filter((p) => (p.permissions || []).some((k: string) => !KNOWN.has(k))).map((p) => p._id));
    add({ id: 'manager-beyond-baseline-without-workspace', level: 'info', title: 'Managers with permissions beyond viewing but no Manager Workspace grant (the permissions are unused)', suggestedAction: 'Grant the workspace, or trim the permissions' },
        managers.filter((m) => {
            const held = permissionOf.get(key(m.companyId, m.userId))?.permissions || [];
            return held.some((p: string) => !BASELINE.has(p)) && !grants.some((g) => g.companyId === String(m.companyId) && g.userId === String(m.userId));
        }).map((m) => m.userId));

    // ── 4. Suspended managers ─────────────────────────────────────────────────
    const suspended = permissions.filter((p) => p.isSuspended);
    const suspendedKeys = new Set(suspended.map((p) => key(p.companyId, p.managerId)));
    add({ id: 'suspended-manager-with-active-assignments', level: 'info', title: 'Suspended managers who still hold active assignments (unused while suspended; back on Reinstate)', suggestedAction: 'Review before reinstating; nothing is restored automatically' },
        assignments.filter((a) => suspendedKeys.has(key(a.companyId, a.managerId))).map((a) => a.managerId));
    add({ id: 'suspended-manager-with-workspace-grant', level: 'info', title: 'Suspended managers who still hold the Manager Workspace grant (refused while suspended)', suggestedAction: 'Remove the grant if the suspension is lasting' },
        grants.filter((g) => suspendedKeys.has(key(g.companyId, g.userId))).map((g) => g.userId));

    // ── 5. Invalid scope references ───────────────────────────────────────────
    const teamById = new Map<string, any>(teams.map((t) => [String(t._id), t]));
    const projectById = new Map<string, any>(projects.map((p) => [String(p._id), p]));
    const invalidTarget = (a: any): boolean => {
        const same = (doc: any) => doc && String(doc.companyId) === String(a.companyId);
        switch (a.assignmentType) {
            case ManagerAssignmentType.PRIMARY_TEAM:
            case ManagerAssignmentType.ADDITIONAL_TEAM: {
                const t = teamById.get(String(a.teamId));
                return !same(t) || t.isArchived === true || t.isActive === false;
            }
            case ManagerAssignmentType.PROJECT_SPECIFIC: {
                const p = projectById.get(String(a.projectId));
                return !same(p) || !!p.deletedAt;
            }
            case ManagerAssignmentType.INDIVIDUAL_EMPLOYEE:
                return !isActive(memberOf.get(key(a.companyId, a.employeeId)));
            case ManagerAssignmentType.DEPARTMENT:
                return !a.departmentId;
            default:
                return true;
        }
    };
    add({ id: 'assignment-invalid-target', level: 'review', title: 'Active assignments pointing at a missing, archived or deleted team or project, another company, or someone no longer an active member', suggestedAction: 'End these assignments' },
        assignments.filter(invalidTarget).map((a) => a._id));
    add({ id: 'assignment-department', level: 'info', title: 'Department assignments (resolved through Team.departmentId today; the Department model comes later)', suggestedAction: 'None now' },
        assignments.filter((a) => a.assignmentType === ManagerAssignmentType.DEPARTMENT).map((a) => a._id));

    // ── 6. Workspace grants ───────────────────────────────────────────────────
    add({ id: 'workspace-grant-without-manager-identity', level: 'review', title: 'Manager Workspace granted to people who are not typed Manager (refused under the rule)', suggestedAction: 'Promote them, or remove the grant' },
        grants.filter((g) => !isManager(g.companyId, g.userId) && !isAdmin(g.userId)).map((g) => g.userId));
    add({ id: 'workspace-grant-without-permission-record', level: 'review', title: 'Managers with the workspace but no permission record (view only under the rule)', suggestedAction: 'Choose their permissions' },
        grants.filter((g) => isManager(g.companyId, g.userId) && !permissionOf.has(key(g.companyId, g.userId))).map((g) => g.userId));

    // ── 7. Duplicate or outdated assignments ──────────────────────────────────
    const seen = new Map<string, number>();
    for (const a of assignments) {
        const k = key(a.companyId, a.managerId, a.assignmentType, a.teamId, a.employeeId, a.projectId, a.departmentId);
        seen.set(k, (seen.get(k) || 0) + 1);
    }
    add({ id: 'assignment-duplicate', level: 'review', title: 'Managers with the same active assignment more than once', suggestedAction: 'Keep one' },
        assignments.filter((a) => (seen.get(key(a.companyId, a.managerId, a.assignmentType, a.teamId, a.employeeId, a.projectId, a.departmentId)) || 0) > 1).map((a) => a.managerId));
    add({ id: 'assignment-expired-still-active', level: 'info', title: 'Assignments marked active whose end date has passed (already ignored by scope)', suggestedAction: 'Mark them ended' },
        assignments.filter((a) => a.endDate && new Date(a.endDate) <= now).map((a) => a._id));

    // ── 8. Default permission impact (PR 8A, read only) ──────────────────────
    // DEFAULT_MANAGER_PERMISSIONS is not changed. These findings say who would gain or lose
    // operations when a rule moves to enforce, so the defaults can be reviewed first.
    const effectiveOf = (p: any): Set<string> => {
        const restricted = new Set<string>(p?.restrictions || []);
        return new Set<string>((p?.permissions || []).filter((k: string) => !restricted.has(k)));
    };
    const activeManagersWithRecord = managers.filter((m) => {
        const p = permissionOf.get(key(m.companyId, m.userId));
        return p && !p.isSuspended;
    });
    const hasWorkspace = (m: any) => grants.some((g) => g.companyId === String(m.companyId) && g.userId === String(m.userId));
    let gains = 0;
    for (const [permission, operation, needsWorkspace] of DEFAULT_IMPACT_GAINS) {
        const holders = activeManagersWithRecord.filter((m) => effectiveOf(permissionOf.get(key(m.companyId, m.userId))).has(permission) && (!needsWorkspace || hasWorkspace(m)));
        gains += holders.length;
        add({ id: `default-impact-gain-${permission}`, level: 'info', title: `Managers who would gain "${operation}" when manager-permissions is enforced (they hold ${permission}${DEFAULT_MANAGER_PERMISSIONS.includes(permission) ? ', which the default set contains' : ''}${needsWorkspace ? ', and the workspace' : ''})`, suggestedAction: 'Review whether each needs it; remove the permission in Managers before enforcing if not' },
            holders.map((m) => m.userId));
    }
    const dropToBaseline = managers.filter((m) => !permissionOf.has(key(m.companyId, m.userId)));
    add({ id: 'default-impact-reduced-to-baseline', level: 'review', title: `Managers without a permission record: today the default set (${DEFAULT_MANAGER_PERMISSIONS.length} keys); with manager-identity enforced, the view-only baseline (${MANAGER_BASELINE_PERMISSIONS.length} keys)`, suggestedAction: 'Choose their permissions in Managers before enforcing' },
        dropToBaseline.map((m) => m.userId));

    return {
        generatedAt: now.toISOString(),
        mode: 'dry-run',
        totals: {
            managers: managers.length,
            permissionRecords: permissions.length,
            suspendedManagers: suspended.length,
            activeAssignments: assignments.length,
            workspaceGrants: grants.length,
            defaultImpactGains: gains,
            defaultImpactReducedToBaseline: dropToBaseline.length,
        },
        findings,
    };
}

export function formatReconciliationReport(report: ReconciliationReport): string {
    const line = (f: ReconciliationFinding) =>
        `  [${f.count === 0 ? 'ok' : f.level}] ${f.count}  ${f.title}` +
        (f.count > 0 ? `\n         ${f.id}: ${f.samples.join(', ')}${f.count > f.samples.length ? ', …' : ''}\n         later, with approval: ${f.suggestedAction}` : '');
    return [
        `Manager identity reconciliation (${report.mode}, nothing written) ${report.generatedAt}`,
        '',
        'Totals',
        ...Object.entries(report.totals).map(([name, count]) => `  ${name}: ${count}`),
        '',
        'Findings',
        ...report.findings.map(line),
        '',
    ].join('\n');
}
