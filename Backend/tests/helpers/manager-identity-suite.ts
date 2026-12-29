/**
 * Rule manager-identity (PR 6): who is a manager, the Manager Workspace, manager permissions,
 * access levels, scope, monitoring and the promotion / demotion lifecycle.
 *
 * Run in each mode by tests/access-manager-identity.*.test.ts, through the real app and an
 * isolated database. `expected` says what each mode must answer.
 */
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface ManagerIdentityModes { identity: Mode; companyRole?: Mode; adminEndpoints?: Mode; projectWrite?: Mode; taskWrite?: Mode }

export function managerIdentitySuite(modes: ManagerIdentityModes) {
    const strict = modes.identity === 'enforce';
    const shadow = modes.identity === 'shadow';
    const oid = (id: string) => new Types.ObjectId(id);

    let f: AccessFixture;
    let logs: Array<Record<string, unknown>> = [];
    let M: typeof import('../../src/modules/manager/constants/manager.constants');
    const who: Record<string, { userId: string; token: string }> = {};
    let teamA: string;
    let teamB: string;
    let projectA: string;
    let projectB: string;
    let confidentialA: string;
    let taskA: string;
    let taskB: string;

    beforeAll(async () => {
        const list = (mode: Mode | undefined, name: string, into: 'enforce' | 'shadow') => (mode === into ? [name] : []);
        const all: Array<[Mode | undefined, string]> = [
            [modes.identity, 'manager-identity'], [modes.companyRole, 'company-role'], [modes.adminEndpoints, 'admin-endpoints'],
            [modes.projectWrite, 'project-write'], [modes.taskWrite, 'task-write'],
        ];
        process.env.ACCESS_RULES_ENFORCED = all.flatMap(([m, n]) => list(m, n, 'enforce')).join(',');
        process.env.ACCESS_RULES_SHADOW = all.flatMap(([m, n]) => list(m, n, 'shadow')).join(',');
        f = await createAccessFixture();
        M = await import('../../src/modules/manager/constants/manager.constants');
        const { logger } = await import('../../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation(((entry: any) => { if (entry?.accessRule) logs.push(entry); }) as any);

        const { User, CompanyMember, ManagerPermission, CompanyModuleAccess } = f.models as any;
        const { Team } = await import('../../src/modules/teams/team.model');
        const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
        const { hashPassword } = await import('../../src/utils/password');
        const { Role } = await import('../../src/modules/roles/role.model');
        const userRole = await Role.findOne({ name: 'User' });
        const password = await hashPassword('Manager-Identity-Passw0rd!');
        const admin = f.actors.admin.userId;

        const grantWorkspace = (userId: string) => CompanyModuleAccess.updateOne(
            { companyId: f.companyA._id }, { $push: { employeeOverrides: { employeeId: oid(userId), overrides: { manager: 'ENABLED' } } } });
        const person = async (name: string, options: { memberType?: string; grant?: boolean; record?: string[] | null; suspended?: boolean } = {}) => {
            const user: any = await User.create({ name, email: `${name.toLowerCase()}@identity.example`, password, role: userRole!._id, companyId: f.companyA._id });
            await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: options.memberType ?? 'MANAGER', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            if (options.record !== null) {
                await ManagerPermission.create({
                    companyId: f.companyA._id, managerId: user._id, permissions: options.record ?? [...M.DEFAULT_MANAGER_PERMISSIONS],
                    isSuspended: !!options.suspended, grantedBy: oid(admin), updatedBy: oid(admin),
                });
            }
            if (options.grant !== false) await grantWorkspace(String(user._id));
            who[name] = { userId: String(user._id), token: f.tokenFor(user, 'User', f.companyA) };
            return String(user._id);
        };
        const assign = (managerId: string, type: string, target: Record<string, string>, accessLevel = 'FULL', permissions: string[] = []) =>
            ManagerAssignment.create({
                companyId: f.companyA._id, managerId: oid(managerId), assignmentType: type,
                ...Object.fromEntries(Object.entries(target).map(([k, v]) => [k, oid(v)])),
                accessLevel, permissions, isActive: true, startDate: new Date(Date.now() - 60_000), assignedBy: oid(admin),
            } as any);

        // Two teams: A is the fixture's team (Team Lead: teamLead); B has the outsider in it.
        teamA = f.teamId;
        teamB = String((await Team.create({ companyId: f.companyA._id, name: 'Other', memberIds: [oid(f.actors.outsider.userId)], projectIds: [], createdBy: oid(admin) } as any))._id);
        projectA = await f.createProject();
        projectB = await f.createProject();
        await Team.updateOne({ _id: teamA }, { $pull: { projectIds: oid(projectB) } });
        await Team.updateOne({ _id: teamB }, { $addToSet: { projectIds: oid(projectB) } });
        await Team.updateOne({ _id: teamA }, { $addToSet: { memberIds: oid(f.actors.member.userId) } });
        confidentialA = await f.createProject({ confidential: true });
        taskA = await f.createTask(projectA, f.actors.member.userId);

        await assign(f.actors.workspaceManager.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('noRecord', { record: null });
        await assign(who.noRecord.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('readOnly');
        await assign(who.readOnly.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'READ_ONLY');
        await person('limited');
        await assign(who.limited.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'LIMITED', [M.MANAGER_PERMISSIONS.TASKS_UPDATE]);
        await person('full');
        await assign(who.full.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('multi');
        await assign(who.multi.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await assign(who.multi.userId, 'ADDITIONAL_TEAM', { teamId: teamB });
        await person('projectOnly');
        await assign(who.projectOnly.userId, 'PROJECT_SPECIFIC', { projectId: projectB });
        await person('employeeOnly');
        await assign(who.employeeOnly.userId, 'INDIVIDUAL_EMPLOYEE', { employeeId: f.actors.outsider.userId });
        await person('unassigned');
        await person('suspended', { suspended: true });
        await assign(who.suspended.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('noMonitoring', { record: [...M.DEFAULT_MANAGER_PERMISSIONS].filter((p) => p !== M.MANAGER_PERMISSIONS.LIVE_MONITORING_VIEW) });
        await assign(who.noMonitoring.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        // A Team Lead who is not a manager, given the workspace anyway.
        await grantWorkspace(f.actors.teamLead.userId);
        // Employees promoted and demoted by the tests.
        await person('toPromote', { memberType: 'EMPLOYEE', grant: false, record: null });
        await person('toPromoteWithWorkspace', { memberType: 'EMPLOYEE', grant: false, record: null });
        await person('toDemote');
        await assign(who.toDemote.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await Team.updateOne({ _id: teamB }, { $set: { leadId: oid(who.toDemote.userId) } });
        await person('toRollback', { memberType: 'EMPLOYEE', grant: false, record: null });
        await person('invited', { memberType: 'EMPLOYEE', grant: false, record: null });

        // Conflicting relationships (PR 6.1 precedence).
        taskB = await f.createTask(projectB, f.actors.outsider.userId);
        // Manages Team B through the team itself, but was explicitly given READ_ONLY on it.
        await person('leadButReadOnly');
        await Team.updateOne({ _id: teamB }, { $addToSet: { managerIds: oid(who.leadButReadOnly.userId) } });
        await assign(who.leadButReadOnly.userId, 'ADDITIONAL_TEAM', { teamId: teamB }, 'READ_ONLY');
        // READ_ONLY on Team A, but in charge of project A.
        await person('inChargeReadOnly');
        await assign(who.inChargeReadOnly.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'READ_ONLY');
        const { ProjectInCharge } = await import('../../src/modules/companyadmin/projects/project.model');
        await ProjectInCharge.create({ projectId: oid(projectA), userId: oid(who.inChargeReadOnly.userId), addedById: oid(admin) } as any);
        // ...and the same, with an explicit READ_ONLY on project A as well.
        await person('inChargeButProjectReadOnly');
        await ProjectInCharge.create({ projectId: oid(projectA), userId: oid(who.inChargeButProjectReadOnly.userId), addedById: oid(admin) } as any);
        await assign(who.inChargeButProjectReadOnly.userId, 'PROJECT_SPECIFIC', { projectId: projectA }, 'READ_ONLY');
        // FULL on project A, READ_ONLY on the employee its task is assigned to.
        await person('fullProjectReadOnlyEmployee');
        await assign(who.fullProjectReadOnlyEmployee.userId, 'PROJECT_SPECIFIC', { projectId: projectA });
        await assign(who.fullProjectReadOnlyEmployee.userId, 'INDIVIDUAL_EMPLOYEE', { employeeId: f.actors.member.userId }, 'READ_ONLY');
        // Two assignments on Team A: FULL and READ_ONLY.
        await person('twoLevels');
        await assign(who.twoLevels.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await assign(who.twoLevels.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'READ_ONLY');
        // Project B reached through Team B (FULL) and Team C (READ_ONLY): inherited, the wider wins.
        const teamC = String((await Team.create({ companyId: f.companyA._id, name: 'Third', memberIds: [], projectIds: [oid(projectB)], createdBy: oid(admin) } as any))._id);
        await person('twoTeams');
        await assign(who.twoTeams.userId, 'ADDITIONAL_TEAM', { teamId: teamB });
        await assign(who.twoTeams.userId, 'ADDITIONAL_TEAM', { teamId: teamC }, 'READ_ONLY');
        // FULL on Team A, but TASKS_UPDATE restricted on the permission record.
        await person('restricted');
        await ManagerPermission.updateOne({ managerId: oid(who.restricted.userId) }, { $set: { restrictions: [M.MANAGER_PERMISSIONS.TASKS_UPDATE] } });
        await assign(who.restricted.userId, 'ADDITIONAL_TEAM', { teamId: teamA });

        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        TeamAccessService.clearAllMemoryCache();
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { vi.restoreAllMocks(); await f?.stop(); }, 60_000);
    afterEach(() => { logs = []; });

    const token = (name: string) => who[name]?.token ?? (f.actors as any)[name].token;
    const userIdOf = (name: string) => who[name]?.userId ?? (f.actors as any)[name].userId;
    const as = (name: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => f.send(token(name), method, path, body);
    const reasons = (name: string) => logs.filter((l) => l.accessRule === 'manager-identity' && l.userId === userIdOf(name)).map((l) => l.reason);
    const clearScopes = async () => (await import('../../src/modules/manager/services/team-access.service')).TeamAccessService.clearAllMemoryCache();

    // ── Identity and the workspace ───────────────────────────────────────────
    describe('Manager Workspace', () => {
        it('Company Admin: always', async () => {
            expect((await as('admin', 'get', '/manager/dashboard')).status).toBe(200);
        });

        it('a manager with the workspace grant and an assignment: yes in every mode', async () => {
            expect((await as('workspaceManager', 'get', '/manager/dashboard')).status).toBe(200);
            expect(reasons('workspaceManager')).toEqual([]);
        });

        it('a manager without the grant, an employee and a client: never (the role alone opens nothing)', async () => {
            for (const name of ['roleManager', 'invitedManager', 'member', 'client']) {
                expect((await as(name, 'get', '/manager/dashboard')).status, name).toBe(403);
            }
        });

        it('a Team Lead who is not a manager, even with the grant: only until enforced', async () => {
            expect((await as('teamLead', 'get', '/manager/dashboard')).status).toBe(strict ? 403 : 200);
            if (strict || shadow) expect(reasons('teamLead')).toContain('WORKSPACE_WITHOUT_MANAGER_IDENTITY');
            else expect(reasons('teamLead')).toEqual([]);
        });

        it('a suspended manager: refused in every mode', async () => {
            expect((await as('suspended', 'get', '/manager/dashboard')).status).toBe(403);
        });

        it('another company: the workspace of company A is not reachable with a session for company B', async () => {
            const { User } = f.models as any;
            const user = await User.findById(userIdOf('full'));
            const elsewhere = f.tokenFor(user, 'User', f.companyB);
            expect((await f.send(elsewhere, 'get', '/manager/dashboard')).status).toBe(403);
        });

        it('a disabled Manager Dashboard feature closes it for everyone', async () => {
            const { CompanySettings } = await import('../../src/modules/companyadmin/settings/company-settings.model');
            const { FeatureAccessService } = await import('../../src/modules/companyadmin/settings/feature-access.service');
            await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableManagerDashboard': false } }, { upsert: true });
            FeatureAccessService.clearAllCache();
            try {
                expect((await as('workspaceManager', 'get', '/manager/dashboard')).status).toBe(403);
            } finally {
                await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableManagerDashboard': true } });
                FeatureAccessService.clearAllCache();
            }
        });
    });

    // ── What the screens are told (PR 6.1) ───────────────────────────────────
    describe('GET /manager-access/me', () => {
        const me = async (name: string) => (await as(name, 'get', '/manager-access/me')).body.data;

        it('answers each person as the workspace itself does', async () => {
            const names = ['admin', 'workspaceManager', 'roleManager', 'invitedManager', 'teamLead', 'member', 'client', 'suspended', 'full', 'readOnly', 'unassigned', 'noRecord'];
            for (const name of names) {
                const answer = await me(name);
                const opened = (await as(name, 'get', '/manager/dashboard')).status === 200;
                expect(answer.hasAccess, name).toBe(opened);
                if (!answer.hasAccess) expect(answer.permissions, name).toEqual([]);
            }
        });

        it('gives the reason, the permissions and counts only', async () => {
            const admin = await me('admin');
            expect(admin).toMatchObject({ hasAccess: true, isCompanyAdmin: true, reason: null });
            expect(admin.permissions.length).toBe(24);

            const manager = await me('workspaceManager');
            expect(manager).toMatchObject({ hasAccess: true, isManager: true, isCompanyAdmin: false });
            expect([...manager.permissions].sort()).toEqual([...M.DEFAULT_MANAGER_PERMISSIONS].sort());
            expect(manager.scope.teams).toBeGreaterThan(0);
            expect(JSON.stringify(manager)).not.toMatch(/[a-f0-9]{24}/);

            expect(await me('roleManager')).toMatchObject({ hasAccess: false, reason: 'NO_WORKSPACE_GRANT' });
            expect(await me('suspended')).toMatchObject({ hasAccess: false, reason: 'SUSPENDED' });
            expect(await me('member')).toMatchObject({ hasAccess: false, reason: 'NO_WORKSPACE_GRANT', isManager: false });
            expect((await me('teamLead')).reason).toBe(strict ? 'NOT_A_MANAGER' : null);
        });

        it('asking logs nothing (a screen asking is not a refused request)', async () => {
            logs = [];
            await me('teamLead');
            expect(logs).toEqual([]);
        });

        it('says when the company switched the Manager Dashboard off', async () => {
            const { CompanySettings } = await import('../../src/modules/companyadmin/settings/company-settings.model');
            const { FeatureAccessService } = await import('../../src/modules/companyadmin/settings/feature-access.service');
            await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableManagerDashboard': false } }, { upsert: true });
            FeatureAccessService.clearAllCache();
            try {
                expect(await me('workspaceManager')).toMatchObject({ hasAccess: false, reason: 'FEATURE_DISABLED' });
                expect(await me('admin')).toMatchObject({ hasAccess: false, reason: 'FEATURE_DISABLED' });
            } finally {
                await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableManagerDashboard': true } });
                FeatureAccessService.clearAllCache();
            }
        });
    });

    // ── Permissions ───────────────────────────────────────────────────────────
    describe('manager permissions', () => {
        it('no permission record: the default set today, viewing only when enforced', async () => {
            await clearScopes(); // the note is made when the scope is built, not on each cached use
            expect((await as('noRecord', 'get', '/manager/dashboard')).status).toBe(200);
            // EMPLOYEE_PROFILE_VIEW is in the old default set, not in the view-only baseline.
            expect((await as('noRecord', 'get', '/manager/employees')).status).toBe(strict ? 403 : 200);
            if (shadow) expect(reasons('noRecord')).toContain('MANAGER_DEFAULT_PERMISSIONS');
        });

        it('a revoked permission applies on the next request, in every mode (cache refreshed)', async () => {
            const permissions = [...M.DEFAULT_MANAGER_PERMISSIONS].filter((p) => p !== M.MANAGER_PERMISSIONS.TEAMS_VIEW);
            expect((await as('full', 'get', '/manager/teams')).status).toBe(200);
            const res = await as('admin', 'put', `/companyadmin/managers/${userIdOf('full')}/permissions`, { permissions, restrictions: [] });
            expect(res.status).toBe(200);
            expect((await as('full', 'get', '/manager/teams')).status).toBe(403);
            await as('admin', 'put', `/companyadmin/managers/${userIdOf('full')}/permissions`, { permissions: [...M.DEFAULT_MANAGER_PERMISSIONS], restrictions: [] });
            expect((await as('full', 'get', '/manager/teams')).status).toBe(200);
        });
    });

    describe('permission settings (admin)', () => {
        it('say whether a record exists, what applies without one, and which keys are inactive', async () => {
            const none = (await as('admin', 'get', `/companyadmin/managers/${userIdOf('noRecord')}/permissions`)).body.data;
            const { MANAGER_BASELINE_PERMISSIONS } = await import('../../src/modules/access-control/manager-identity');
            expect(none.hasRecord).toBe(false);
            expect([...none.permissions].sort()).toEqual([...(strict ? MANAGER_BASELINE_PERMISSIONS : M.DEFAULT_MANAGER_PERMISSIONS)].sort());
            const { inactiveManagerPermissions } = await import('../../src/modules/access-control/manager-identity');
            const { getRuleMode } = await import('../../src/modules/access-control/access-rules');
            expect([...none.inactive].sort()).toEqual(inactiveManagerPermissions(getRuleMode('manager-permissions')).sort());
            expect((await as('admin', 'get', `/companyadmin/managers/${userIdOf('full')}/permissions`)).body.data.hasRecord).toBe(true);
        });

        it('refuse unknown permission keys and change nothing', async () => {
            const before = (await as('admin', 'get', `/companyadmin/managers/${userIdOf('full')}/permissions`)).body.data.permissions;
            const res = await as('admin', 'put', `/companyadmin/managers/${userIdOf('full')}/permissions`, { permissions: ['MANAGER_DASHBOARD_VIEW', 'SUPER_POWER'] });
            expect(res.status).toBe(400);
            expect((await as('admin', 'get', `/companyadmin/managers/${userIdOf('full')}/permissions`)).body.data.permissions).toEqual(before);
        });

        it('the keys never active are used by no check, and every other key is (PR 7)', async () => {
            const fs = await import('fs');
            const path = await import('path');
            // Every source file that checks permissions, except the definitions themselves.
            const skip = /(manager\.constants|manager-identity|permission-catalogue|seed-permissions)\.ts$/;
            const files: string[] = [];
            const walk = (dir: string) => {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) walk(full);
                    else if (full.endsWith('.ts') && !skip.test(full)) files.push(full);
                }
            };
            walk(path.resolve(__dirname, '../../src'));
            const used = new Set<string>();
            for (const file of files) {
                for (const m of fs.readFileSync(file, 'utf8').matchAll(/MANAGER_PERMISSIONS\.([A-Z_]+)/g)) used.add((M.MANAGER_PERMISSIONS as any)[m[1]]);
            }
            const { NOT_IMPLEMENTED_MANAGER_PERMISSIONS } = await import('../../src/modules/access-control/manager-identity');
            for (const key of M.ALL_MANAGER_PERMISSION_KEYS) expect(used.has(key), key).toBe(!NOT_IMPLEMENTED_MANAGER_PERMISSIONS.includes(key));
        });
    });

    // ── Scope ─────────────────────────────────────────────────────────────────
    describe('resource scope', () => {
        it('Team A does not give Team B, its people or its projects', async () => {
            expect((await as('full', 'get', `/manager/teams/${teamB}`)).status).toBe(403);
            expect((await as('full', 'get', `/manager/projects/${projectB}`)).status).toBe(403);
            expect((await as('full', 'get', `/manager/employees/${f.actors.outsider.userId}`)).status).toBe(403);
            expect((await as('full', 'get', `/manager/projects/${projectA}`)).status).toBe(200);
        });

        it('several teams: both', async () => {
            expect((await as('multi', 'get', `/manager/projects/${projectA}`)).status).toBe(200);
            expect((await as('multi', 'get', `/manager/projects/${projectB}`)).status).toBe(200);
        });

        it('a project assignment: that project only', async () => {
            expect((await as('projectOnly', 'get', `/manager/projects/${projectB}`)).status).toBe(200);
            expect((await as('projectOnly', 'get', `/manager/projects/${projectA}`)).status).toBe(403);
        });

        it('an employee assignment: that employee only', async () => {
            expect((await as('employeeOnly', 'get', `/manager/employees/${f.actors.outsider.userId}`)).status).toBe(200);
            expect((await as('employeeOnly', 'get', `/manager/employees/${f.actors.member.userId}`)).status).toBe(403);
        });

        it('no assignment: nothing, never the whole company', async () => {
            const res = await as('unassigned', 'get', '/manager/projects');
            expect(res.status).toBe(200);
            const body = JSON.stringify(res.body);
            for (const id of [projectA, projectB, confidentialA]) expect(body).not.toContain(id);
        });

        it('a confidential project linked to the team stays out of reach', async () => {
            // Confidential projects are the project-write rule's (PR 4); identity does not change them.
            expect((await as('full', 'get', `/manager/projects/${confidentialA}`)).status).toBe(modes.projectWrite === 'enforce' ? 403 : 200);
        });
    });

    // ── Access levels ─────────────────────────────────────────────────────────
    describe('access levels', () => {
        const priority = (name: string, value = 'HIGH') => as(name, 'patch', `/manager/tasks/${taskA}/priority`, { priority: value });

        it('FULL: changes inside its scope', async () => {
            expect((await priority('full')).status).toBe(200);
        });

        it('READ_ONLY: views, and changes nothing once enforced', async () => {
            expect((await as('readOnly', 'get', `/manager/tasks/${taskA}`)).status).toBe(200);
            expect((await priority('readOnly', 'LOW')).status).toBe(strict ? 403 : 200);
            if (strict || shadow) expect(reasons('readOnly')).toContain('MANAGER_ACCESS_LEVEL');
        });

        it('LIMITED: only the permissions listed on the assignment', async () => {
            expect((await priority('limited', 'MEDIUM')).status).toBe(200);
            const assign = await as('limited', 'patch', `/manager/tasks/${taskA}/assign`, { assignedToId: f.actors.teamLead.userId });
            expect(assign.status).toBe(strict ? 403 : 200);
            if (!strict) await as('admin', 'patch', `/manager/tasks/${taskA}/assign`, { assignedToId: f.actors.member.userId });
        });

        it('a refused change is not saved', async () => {
            if (!strict) return;
            const { Task } = f.models as any;
            const before = (await Task.findById(taskA).lean()).priority;
            await priority('readOnly', before === 'URGENT' ? 'LOW' : 'URGENT');
            expect((await Task.findById(taskA).lean()).priority).toBe(before);
        });

        it('the view-only baseline cannot change tasks (no record, enforced)', async () => {
            expect((await priority('noRecord')).status).toBe(strict ? 403 : 200);
        });
    });

    // ── Conflicting relationships (PR 6.1) ────────────────────────────────────
    describe('precedence between levels and relationships', () => {
        const change = (name: string, task: string) => as(name, 'patch', `/manager/tasks/${task}/priority`, { priority: 'MEDIUM' });
        const writeExpected = (allowedWhenEnforced: boolean) => (strict ? (allowedWhenEnforced ? 200 : 403) : 200);

        it('an explicit READ_ONLY on a team beats managing it through the team itself', async () => {
            expect((await as('leadButReadOnly', 'get', `/manager/tasks/${taskB}`)).status).toBe(200);
            expect((await change('leadButReadOnly', taskB)).status).toBe(writeExpected(false));
        });

        it('being in charge of a project gives write access there, unless an explicit READ_ONLY says otherwise', async () => {
            expect((await change('inChargeReadOnly', taskA)).status).toBe(writeExpected(true));
            expect((await change('inChargeButProjectReadOnly', taskA)).status).toBe(writeExpected(false));
        });

        it('READ_ONLY on the assignee is not overridden by FULL on the project', async () => {
            expect((await change('fullProjectReadOnlyEmployee', taskA)).status).toBe(writeExpected(false));
        });

        it('two explicit assignments on one team: the more restrictive wins', async () => {
            expect((await change('twoLevels', taskA)).status).toBe(writeExpected(false));
        });

        it('a project inherited from two teams takes the wider of the two', async () => {
            expect((await change('twoTeams', taskB)).status).toBe(writeExpected(true));
        });

        it('a restricted permission is refused in every mode, whatever the level', async () => {
            expect((await change('restricted', taskA)).status).toBe(403);
        });
    });

    // ── Monitoring ────────────────────────────────────────────────────────────
    describe('monitoring', () => {
        it('the workspace never opens Live or Detailed Monitoring over REST', async () => {
            for (const path of ['/company/live-monitoring/overview', '/company/detailed-monitoring/employees']) {
                const status = (await as('workspaceManager', 'get', path)).status;
                expect([403, 404], path).toContain(status);
                expect(status, path).not.toBe(200);
            }
        });

        it('the manager role no longer opens the monitoring socket once enforced', async () => {
            const { canWatch } = await import('../../src/modules/companyadmin/live-monitoring/live-monitoring.socket');
            const socket: any = { data: {} };
            expect(await canWatch(socket, f.companyId, userIdOf('roleManager'), 'MANAGER')).toBe(!strict);
            if (shadow) expect(reasons('roleManager')).toContain('MONITORING_BY_MANAGER_ROLE');
            expect(await canWatch({ data: {} } as any, f.companyId, userIdOf('admin'), 'COMPANY_ADMIN')).toBe(true);
            expect(await canWatch({ data: {} } as any, f.companyId, userIdOf('member'), 'User')).toBe(false);
        });
    });

    // ── Lifecycle ─────────────────────────────────────────────────────────────
    describe('promotion and demotion', () => {
        it('promotion never opens the workspace on its own', async () => {
            const res = await as('admin', 'post', `/company/users/${userIdOf('toPromote')}/role`, { role: 'MANAGER' });
            expect(res.status).toBe(200);
            const { CompanyMember, ManagerPermission } = f.models as any;
            expect((await CompanyMember.findOne({ companyId: f.companyA._id, userId: userIdOf('toPromote') }).lean()).memberType).toBe('MANAGER');
            expect((await as('toPromote', 'get', '/manager/dashboard')).status).toBe(403);
            const record = await ManagerPermission.findOne({ companyId: f.companyA._id, managerId: userIdOf('toPromote') }).lean();
            const { MANAGER_BASELINE_PERMISSIONS } = await import('../../src/modules/access-control/manager-identity');
            expect([...record.permissions].sort()).toEqual([...(strict ? MANAGER_BASELINE_PERMISSIONS : M.DEFAULT_MANAGER_PERMISSIONS)].sort());
        });

        it('the admin may choose the workspace, permissions, teams and access level at once', async () => {
            const res = await as('admin', 'post', '/companyadmin/managers/promote', {
                employeeId: userIdOf('toPromoteWithWorkspace'), workspaceAccess: true,
                permissions: [M.MANAGER_PERMISSIONS.DASHBOARD_VIEW, M.MANAGER_PERMISSIONS.PROJECTS_VIEW, M.MANAGER_PERMISSIONS.PROJECT_DETAILS_VIEW],
                teamIds: [teamB], accessLevel: 'READ_ONLY',
            });
            expect(res.status).toBe(201);
            expect(res.body.data.workspaceAccess).toBe(true);
            const dash = await as('toPromoteWithWorkspace', 'get', '/manager/dashboard');
            expect(dash.status, JSON.stringify(dash.body)).toBe(200);
            expect((await as('toPromoteWithWorkspace', 'get', `/manager/projects/${projectB}`)).status).toBe(200);
            expect((await as('toPromoteWithWorkspace', 'get', '/manager/teams')).status).toBe(403);
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            const rows = await ManagerAssignment.find({ managerId: userIdOf('toPromoteWithWorkspace'), isActive: true }).lean();
            expect(rows.map((r: any) => [r.assignmentType, String(r.teamId), r.accessLevel])).toEqual([['ADDITIONAL_TEAM', teamB, 'READ_ONLY']]);
        });

        it('a failed promotion leaves nothing half-done', async () => {
            const res = await as('admin', 'post', '/companyadmin/managers/promote', { employeeId: userIdOf('toRollback'), teamIds: [String(new Types.ObjectId())] });
            expect(res.status).toBe(400);
            const { ManagerAuditModel } = { ManagerAuditModel: (await import('../../src/modules/manager/models/manager-audit.model')).ManagerAssignmentAudit };
            const { CompanyMember, ManagerPermission } = f.models as any;
            expect((await CompanyMember.findOne({ companyId: f.companyA._id, userId: userIdOf('toRollback') }).lean()).memberType).toBe('EMPLOYEE');
            expect(await ManagerPermission.exists({ managerId: userIdOf('toRollback') })).toBeNull();
            expect(await ManagerAuditModel.exists({ managerId: userIdOf('toRollback') })).toBeNull();

            // A failure inside the transaction rolls back every write made before it.
            const audit = ManagerAuditModel;
            const spy = vi.spyOn(audit, 'create').mockRejectedValueOnce(new Error('audit store unavailable'));
            const failed = await as('admin', 'post', '/companyadmin/managers/promote', { employeeId: userIdOf('toRollback'), teamIds: [teamA] });
            spy.mockRestore();
            expect(failed.status).toBeGreaterThanOrEqual(500);
            expect((await CompanyMember.findOne({ companyId: f.companyA._id, userId: userIdOf('toRollback') }).lean()).memberType).toBe('EMPLOYEE');
            expect(await ManagerPermission.exists({ managerId: userIdOf('toRollback') })).toBeNull();
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            expect(await ManagerAssignment.exists({ managerId: userIdOf('toRollback') })).toBeNull();
        });

        it('demotion: authority ends at once, history and team leadership stay, and it is audited', async () => {
            expect((await as('toDemote', 'get', '/manager/dashboard')).status).toBe(200);
            const res = await as('admin', 'post', `/companyadmin/managers/${userIdOf('toDemote')}/demote`, { reason: 'Reorganisation' });
            expect(res.status).toBe(200);
            // The same session, next request.
            expect((await as('toDemote', 'get', '/manager/dashboard')).status).toBe(403);
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            const { ManagerAssignmentAudit } = await import('../../src/modules/manager/models/manager-audit.model');
            const { Team } = await import('../../src/modules/teams/team.model');
            const rows = await ManagerAssignment.find({ managerId: userIdOf('toDemote') }).lean();
            expect(rows.length).toBe(1);
            expect(rows[0].isActive).toBe(false);
            expect(String(((await Team.findById(teamB).lean()) as any).leadId)).toBe(userIdOf('toDemote'));
            expect(await ManagerAssignmentAudit.exists({ managerId: userIdOf('toDemote'), action: M.ManagerAuditAction.DEMOTED_FROM_MANAGER })).not.toBeNull();
            const { ManagerLifecycleService } = await import('../../src/modules/manager/services/manager-lifecycle.service');
            expect(await ManagerLifecycleService.hasWorkspaceGrant(f.companyId, userIdOf('toDemote'))).toBe(false); // in every mode
        });

        it('promoted again without review: the old workspace grant does not come back', async () => {
            const res = await as('admin', 'post', '/companyadmin/managers/promote', { employeeId: userIdOf('toDemote') });
            expect(res.status).toBe(201);
            expect(res.body.data.workspaceAccess).toBe(false);
            expect((await as('toDemote', 'get', '/manager/dashboard')).status).toBe(403);
            // Old assignments stay ended.
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            expect(await ManagerAssignment.exists({ managerId: userIdOf('toDemote'), isActive: true })).toBeNull();
        });

        it('promotion keeps a suspension once enforced (Reinstate restores it)', async () => {
            const res = await as('admin', 'post', '/companyadmin/managers/promote', { employeeId: userIdOf('suspended') });
            expect(res.status).toBe(201);
            const { ManagerPermission } = f.models as any;
            expect((await ManagerPermission.findOne({ managerId: userIdOf('suspended') }).lean()).isSuspended).toBe(strict);
            await ManagerPermission.updateOne({ managerId: userIdOf('suspended') }, { $set: { isSuspended: true } });
            await clearScopes();
        });

        it('an invitation accepted as Manager starts at the view-only baseline once enforced', async () => {
            const { ManagerLifecycleService } = await import('../../src/modules/manager/services/manager-lifecycle.service');
            await ManagerLifecycleService.onInvitedManagerJoined(f.companyId, userIdOf('invited'), f.actors.admin.userId);
            const { ManagerPermission } = f.models as any;
            const record = await ManagerPermission.findOne({ managerId: userIdOf('invited') }).lean();
            if (strict) expect(record.permissions.length).toBeGreaterThan(0);
            else expect(record).toBeNull();
        });
    });

    // ── Real time ─────────────────────────────────────────────────────────────
    describe('real-time refresh', () => {
        it('a team change refreshes the scope of managers assigned to the team, on every worker', async () => {
            const { FeatureRevocationService } = await import('../../src/modules/companyadmin/settings/feature-revocation.service');
            const spy = vi.spyOn(FeatureRevocationService, 'revokeManagerAccess');
            try {
                const res = await as('admin', 'post', `/company/teams/${teamA}/members`, { memberIds: [f.actors.client.userId] });
                expect(res.status).toBe(200);
                const refreshed = spy.mock.calls.filter((c) => c[2] === 'SCOPE_CHANGED').map((c) => c[1]);
                expect(refreshed).toEqual(expect.arrayContaining([userIdOf('full'), userIdOf('readOnly'), f.actors.teamLead.userId]));
            } finally {
                spy.mockRestore();
                await as('admin', 'delete', `/company/teams/${teamA}/members`, { memberIds: [f.actors.client.userId] });
            }
        });

        it('resolving a scope costs the same queries for one team or two, and nothing once cached', async () => {
            const mongoose = (await import('mongoose')).default;
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            const count = async (name: string, cached = false) => {
                if (!cached) await clearScopes();
                let queries = 0;
                mongoose.set('debug', () => { queries++; });
                try {
                    await TeamAccessService.resolveScope(f.companyId, userIdOf(name), 'User');
                } finally {
                    mongoose.set('debug', false);
                }
                return queries;
            };
            const one = await count('full');
            const two = await count('multi');
            const reused = await count('multi', true);
            if (process.env.ACCESS_QUERY_REPORT) {
                (await import('fs')).appendFileSync(process.env.ACCESS_QUERY_REPORT, `manager-identity ${JSON.stringify(modes)} ${JSON.stringify({ one, two, reused })}\n`);
            }
            expect(two).toBe(one);
            // Reuse re-checks the identity only when enforced: the membership lookup of
            // CompanyActorService (3 queries here; served by AuthContextCache in production,
            // which is off under tests).
            expect(reused).toBeLessThanOrEqual(strict ? 3 : 0);
        });

        it('logs only ids and reason codes', async () => {
            await as('teamLead', 'get', '/manager/dashboard');
            for (const entry of logs) {
                expect(Object.keys(entry).sort()).toEqual(expect.arrayContaining(['accessRule', 'mode']));
                expect(JSON.stringify(entry)).not.toMatch(/@|password|token/i);
            }
        });
    });
}
