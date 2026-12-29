/**
 * PR 8: the centralized access engine (rule access-engine).
 *
 * Run in each mode by tests/access-engine.*.test.ts, through the real app and an isolated
 * database. `engine` is the mode of access-engine for the file; `others` sets the seven earlier
 * rules together. Three kinds of checks:
 *
 *   1. Decision parity: for the same verified inputs, each existing middleware decision and the
 *      engine's equivalent give the same answer (allowed, HTTP status, message, error body).
 *   2. HTTP parity: the same requests sent with access-engine off, in shadow and enforced (switched
 *      inside this process) get the same answers, and shadow records no difference.
 *   3. Policies: personas through AccessControlService.evaluate, capabilities and explanations.
 */
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface EngineModes { engine: Mode; others: Mode }

const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions'];

export function accessEngineSuite(modes: EngineModes) {
    const strict = modes.others === 'enforce';
    const oid = (id: string) => new Types.ObjectId(id);

    let f: AccessFixture;
    let logs: Array<Record<string, unknown>> = [];
    let M: typeof import('../../src/modules/manager/constants/manager.constants');
    let engine: typeof import('../../src/modules/access-control/access-control.service');
    let rollout: typeof import('../../src/modules/access-control/access-engine-rollout');
    let context: typeof import('../../src/modules/access-control/access-context');
    let rules: typeof import('../../src/modules/access-control/access-rules');
    const who: Record<string, { userId: string; token: string; role: string }> = {};
    let teamA: string;
    let projectA: string;
    let confidentialProject: string;
    let taskForMember: string;
    let companyC: any;

    const subject = (name: string, role?: string) => ({
        userId: who[name].userId, companyId: f.companyId, role: role ?? who[name].role,
    });

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = [modes.engine === 'enforce' ? 'access-engine' : '', ...(modes.others === 'enforce' ? OTHER_RULES : [])].filter(Boolean).join(',');
        process.env.ACCESS_RULES_SHADOW = [modes.engine === 'shadow' ? 'access-engine' : '', ...(modes.others === 'shadow' ? OTHER_RULES : [])].filter(Boolean).join(',');
        f = await createAccessFixture();
        M = await import('../../src/modules/manager/constants/manager.constants');
        engine = await import('../../src/modules/access-control/access-control.service');
        rollout = await import('../../src/modules/access-control/access-engine-rollout');
        context = await import('../../src/modules/access-control/access-context');
        rules = await import('../../src/modules/access-control/access-rules');
        const { logger } = await import('../../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation(((entry: any) => { if (entry?.accessRule) logs.push(entry); }) as any);

        for (const [name, actor] of Object.entries(f.actors)) who[name] = { userId: actor.userId, token: actor.token, role: actor.role };

        const { User, CompanyMember, ManagerPermission, CompanyModuleAccess } = f.models as any;
        const { Team } = await import('../../src/modules/teams/team.model');
        const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
        const { Role } = await import('../../src/modules/roles/role.model');
        const { hashPassword } = await import('../../src/utils/password');
        const userRole = await Role.findOne({ name: 'User' });
        const password = await hashPassword('Access-Engine-Passw0rd!');
        const admin = f.actors.admin.userId;

        const person = async (name: string, options: { memberType?: string; record?: string[]; suspended?: boolean; status?: string } = {}) => {
            const memberType = options.memberType ?? 'MANAGER';
            const user: any = await User.create({ name, email: `${name.toLowerCase()}@engine.example`, password, role: userRole!._id, companyId: f.companyA._id });
            await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType, status: options.status ?? 'ACTIVE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            if (memberType === 'MANAGER') {
                await ManagerPermission.create({
                    companyId: f.companyA._id, managerId: user._id, permissions: options.record ?? [...M.DEFAULT_MANAGER_PERMISSIONS],
                    isSuspended: !!options.suspended, grantedBy: oid(admin), updatedBy: oid(admin),
                });
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $push: { employeeOverrides: { employeeId: user._id, overrides: { manager: 'ENABLED' } } } });
            }
            who[name] = { userId: String(user._id), token: f.tokenFor(user, 'User', f.companyA), role: 'User' };
            return String(user._id);
        };
        const assign = (managerId: string, type: string, target: Record<string, string>, accessLevel = 'FULL', permissions: string[] = []) =>
            ManagerAssignment.create({
                companyId: f.companyA._id, managerId: oid(managerId), assignmentType: type,
                ...Object.fromEntries(Object.entries(target).map(([k, v]) => [k, oid(v)])),
                accessLevel, permissions, isActive: true, startDate: new Date(Date.now() - 60_000), assignedBy: oid(admin),
            } as any);

        teamA = f.teamId;
        await Team.updateOne({ _id: teamA }, { $addToSet: { memberIds: { $each: [oid(f.actors.member.userId)] } } });
        projectA = await f.createProject();
        confidentialProject = await f.createProject({ confidential: true });
        taskForMember = await f.createTask(projectA, f.actors.member.userId);

        await person('fullMgr');
        await assign(who.fullMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'FULL');
        await person('limitedMgr');
        await assign(who.limitedMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'LIMITED', [M.MANAGER_PERMISSIONS.LEAVES_REVIEW]);
        await person('limitedOtherMgr');
        await assign(who.limitedOtherMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'LIMITED', [M.MANAGER_PERMISSIONS.TASKS_UPDATE]);
        await person('readOnlyMgr');
        await assign(who.readOnlyMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'READ_ONLY');
        await person('suspendedMgr', { suspended: true });
        await assign(who.suspendedMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'FULL');
        // Scope conflict: FULL on Team A, READ_ONLY on the member individually (PR 6.1 precedence).
        await person('conflictMgr');
        await assign(who.conflictMgr.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'FULL');
        await assign(who.conflictMgr.userId, 'INDIVIDUAL_EMPLOYEE', { employeeId: f.actors.member.userId }, 'READ_ONLY');
        // Membership states and several companies.
        await person('suspendedMember', { memberType: 'EMPLOYEE', status: 'SUSPENDED' });
        await person('dual', { memberType: 'EMPLOYEE' });
        await CompanyMember.create({ companyId: f.companyB._id, userId: oid(who.dual.userId), memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        await person('revoked', { memberType: 'EMPLOYEE' });
        await person('restricted', { memberType: 'EMPLOYEE' });
        await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $push: { employeeOverrides: { employeeId: oid(who.restricted.userId), overrides: { projects: 'DISABLED', meetings: 'DISABLED' } } } });
        const { Permission } = f.models as any;
        const quick = await Permission.findOne({ name: 'QUICK_MEETING_CREATE' });
        await User.updateOne({ _id: oid(who.revoked.userId) }, { $set: { revokedPermissions: [quick._id] } });

        // Company C: no subscription at all.
        const { Company } = await import('../../src/modules/super-admin/companies/company.model');
        companyC = await Company.create({ name: 'Test engine-c', slug: 'engine-c', tenantId: 'tenant-engine-c', companyEmail: 'office@engine-c.example' });
        const cUser: any = await User.create({ name: 'Cee', email: 'cee@engine.example', password, role: userRole!._id, companyId: companyC._id });
        await CompanyMember.create({ companyId: companyC._id, userId: cUser._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        who.cee = { userId: String(cUser._id), token: f.tokenFor(cUser, 'User', companyC), role: 'User' };

        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        TeamAccessService.clearAllMemoryCache();
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { vi.restoreAllMocks(); await f?.stop(); }, 60_000);

    // ── 1. Decision parity: existing middleware vs engine, same inputs ───────────────

    describe('decision parity with the existing middleware', () => {
        const PEOPLE = ['admin', 'roleManager', 'invitedManager', 'workspaceManager', 'teamLead', 'member', 'client', 'outsider', 'otherAdmin',
            'fullMgr', 'limitedMgr', 'readOnlyMgr', 'suspendedMgr', 'suspendedMember', 'dual', 'revoked', 'restricted'];
        const same = (legacy: any, now: any) => {
            expect({ allowed: now.allowed, status: now.http?.status, message: now.http?.message, errors: now.http?.errors, body: now.http?.body })
                .toEqual({ allowed: legacy.allowed, status: legacy.http?.status, message: legacy.http?.message, errors: legacy.http?.errors, body: legacy.http?.body });
        };
        const reqOf = (name: string, companyId = f.companyId) => ({
            user: { userId: who[name].userId, companyId, role: who[name].role },
            currentUser: undefined, query: {},
        }) as any;

        it('authorizePermissions: every person, single and combined keys', async () => {
            const { legacyPermissionsDecision } = await import('../../src/middleware/authorization.middleware');
            for (const name of PEOPLE) {
                for (const keys of [['PROJECT_CREATE'], ['PROJECT_UPDATE'], ['QUICK_MEETING_CREATE'], ['USER_PERMISSIONS_MANAGE'], ['PROJECT_DELETE'], ['TASK_UPDATE', 'PROJECT_UPDATE'], ['NOT_A_PERMISSION']]) {
                    const req = reqOf(name);
                    same(await legacyPermissionsDecision(req, keys), await engine.AccessControlService.decidePermissions(req.user, keys));
                }
            }
        }, 120_000);

        it('authorizeRoles: every person', async () => {
            const { legacyRolesDecision } = await import('../../src/middleware/authorization.middleware');
            for (const name of PEOPLE) {
                const req = reqOf(name);
                for (const roles of [['COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'], ['MANAGER'], ['User']]) {
                    same(legacyRolesDecision(req, roles), engine.AccessControlService.decideRoles(req.user, roles));
                }
            }
            same(legacyRolesDecision({} as any, ['User']), engine.AccessControlService.decideRoles(undefined, ['User']));
        });

        it('requireModuleAccess: every person, every module, plus Super Admin and missing company', async () => {
            const { legacyModuleDecision } = await import('../../src/middleware/module-access.middleware');
            const modules = ['projects', 'tasks', 'meetings', 'calendar', 'manager', 'status-updates', 'live-monitoring', 'user-reviews', 'leave', 'attendance', 'timesheet', 'reports'];
            for (const name of [...PEOPLE, 'cee']) {
                const req = reqOf(name, name === 'cee' ? String(companyC._id) : f.companyId);
                for (const key of modules) {
                    same(await legacyModuleDecision(req, key as any), await engine.AccessControlService.decideModule(req.user, key));
                }
            }
            const platform = { user: { userId: who.admin.userId, companyId: f.companyId, role: 'SUPER_ADMIN' } } as any;
            same(await legacyModuleDecision(platform, 'projects'), await engine.AccessControlService.decideModule(platform.user, 'projects'));
            const noCompany = { user: { userId: who.member.userId, role: 'User' } } as any;
            same(await legacyModuleDecision(noCompany, 'projects'), await engine.AccessControlService.decideModule(noCompany.user, 'projects'));
        }, 300_000);

        it('requireCompanyFeature and requireFeature: companies with and without a subscription', async () => {
            const { legacyCompanyFeatureDecision } = await import('../../src/middleware/feature-toggle.middleware');
            const { legacyEntitlementDecision } = await import('../../src/middleware/entitlement.middleware');
            for (const [name, companyId] of [['member', f.companyId], ['admin', f.companyId], ['cee', String(companyC._id)]] as const) {
                const req = reqOf(name, companyId);
                for (const flag of ['enableManagerDashboard', 'enableLiveMonitoring', 'enableQuickMeetings', 'enableChat', 'enableAttendanceAdjustments']) {
                    same(await legacyCompanyFeatureDecision(req, flag as any), await engine.AccessControlService.decideCompanyFeature(req.user, flag as any, req.user.role));
                }
                for (const key of ['BASIC_ANALYTICS', 'ROLES_PERMISSIONS', 'RECURRING_TASKS', 'NOT_A_FEATURE']) {
                    same(await legacyEntitlementDecision(req, key), await engine.AccessControlService.decideEntitlement(req.user, key));
                }
            }
            const platform = { user: { userId: who.admin.userId, role: 'SUPER_ADMIN' } } as any;
            same(await legacyCompanyFeatureDecision(platform, 'enableChat'), await engine.AccessControlService.decideCompanyFeature(platform.user, 'enableChat', 'SUPER_ADMIN'));
            same(await legacyEntitlementDecision(platform, 'BASIC_ANALYTICS'), await engine.AccessControlService.decideEntitlement(platform.user, 'BASIC_ANALYTICS'));
        });

        it('requireManagerWorkspace and requireManagerPermission: every person', async () => {
            const { legacyWorkspaceDecision, legacyManagerPermissionDecision } = await import('../../src/modules/manager/middleware/manager-access.middleware');
            for (const name of PEOPLE) {
                const req = reqOf(name);
                const before = await legacyWorkspaceDecision(req);
                const now = await engine.AccessControlService.decideManagerWorkspace(req.user, undefined, { observeOnly: true });
                same(before, now);
                for (const permission of [M.MANAGER_PERMISSIONS.DASHBOARD_VIEW, M.MANAGER_PERMISSIONS.REPORTS_EXPORT, M.MANAGER_PERMISSIONS.LEAVES_REVIEW, M.MANAGER_PERMISSIONS.TASKS_REVIEW]) {
                    same(legacyManagerPermissionDecision(before.managerScope, permission), engine.AccessControlService.decideManagerPermission(now.managerScope, permission));
                }
            }
        }, 120_000);

        it('member permissions (MemberPermissionService.holds): every person', async () => {
            const { MemberPermissionService } = await import('../../src/modules/access-control/member-permission.service');
            for (const name of PEOPLE) {
                for (const key of ['QUICK_MEETING_CREATE', 'PROJECT_CREATE', 'TASK_DELETE']) {
                    const user = reqOf(name).user;
                    expect((await engine.AccessControlService.decideMemberPermissionHeld(user, key)).allowed).toBe(await MemberPermissionService.holds(user, key));
                }
            }
        }, 120_000);
    });

    // ── 2. HTTP parity: the same requests with the engine off, in shadow, enforced ───

    describe('the same requests get the same answers whatever the engine mode', () => {
        const PEOPLE = ['admin', 'workspaceManager', 'teamLead', 'member', 'client', 'otherAdmin', 'readOnlyMgr', 'suspendedMgr', 'suspendedMember', 'restricted', 'cee'];
        const PATHS: Array<['get' | 'put', string, object?]> = [
            ['get', '/company/users/permissions/catalogue'],
            ['get', '/company/module-access/'],
            ['get', '/manager/dashboard'],
            ['get', '/manager/reports/export'],
            ['get', '/manager-access/me'],
            ['get', '/meetings/my'],
            ['get', '/meetings/team'],
            ['get', '/company/live-monitoring/overview'],
            ['get', '/company/calendar/oauth/status'],
            ['get', '/status-updates/company'],
            ['get', '/company/attendance/late-arrivals'],
            ['get', '/company/projects'],
            ['get', '/access/capabilities?keys=meetings.quickMeeting.create,calendar.settings.manage,managerWorkspace.access,leave.review,projects.create'],
            // Refused for everyone but admins before anything is written.
            ['put', '/company/users/permissions', { userIds: [], changes: {} }],
        ];
        const shape = (res: any) => ({
            status: res.status,
            code: res.status >= 400 ? res.body?.code ?? null : null,
            message: res.status >= 400 ? res.body?.message ?? null : null,
            capabilities: res.body?.data?.capabilities ?? null,
            hasAccess: res.body?.data?.hasAccess ?? null,
        });
        const sendAll = async () => {
            const out: Record<string, unknown> = {};
            for (const name of PEOPLE) {
                for (const [method, path, body] of PATHS) {
                    const res = await f.send(who[name].token, method, path, body);
                    out[`${name} ${method.toUpperCase()} ${path}`] = shape(res);
                }
            }
            return out;
        };

        it('off, shadow and enforce answer identically; shadow records no difference', async () => {
            const original = rules.getRuleMode('access-engine');
            try {
                rules.setRuleModeForTests('access-engine', 'off');
                const off = await sendAll();
                rollout.AccessEngineParity.reset();
                rules.setRuleModeForTests('access-engine', 'shadow');
                const shadow = await sendAll();
                const parity = rollout.AccessEngineParity.snapshot();
                rules.setRuleModeForTests('access-engine', 'enforce');
                const enforced = await sendAll();
                expect(shadow).toEqual(off);
                expect(enforced).toEqual(off);
                expect(parity.differences).toEqual([]);
                expect(parity.engineErrors).toBe(0);
                expect(parity.compared).toBeGreaterThan(50);
            } finally {
                rules.setRuleModeForTests('access-engine', original);
            }
        }, 600_000);

        it('shadow logs only identifiers and reason codes, never names or emails', async () => {
            const original = rules.getRuleMode('access-engine');
            rules.setRuleModeForTests('access-engine', 'shadow');
            logs = [];
            try {
                await f.send(who.member.token, 'get', '/company/projects');
            } finally {
                rules.setRuleModeForTests('access-engine', original);
            }
            for (const entry of logs) {
                const text = JSON.stringify(entry);
                expect(text).not.toMatch(/@|example|Bearer/);
            }
        });
    });

    // ── 3. Policies: personas through the engine ─────────────────────────────────────

    describe('resource policies', () => {
        const evaluate = (name: string, request: any, role?: string) =>
            engine.AccessControlService.evaluate({ subject: subject(name, role), ...request });

        it('projects: view follows relationships; a confidential project is closed to a team link', async () => {
            expect((await evaluate('member', { resourceType: 'PROJECT', action: 'VIEW', resourceId: projectA })).allowed).toBe(true);
            expect((await evaluate('outsider', { resourceType: 'PROJECT', action: 'VIEW', resourceId: projectA })).allowed).toBe(false);
            expect((await evaluate('teamLead', { resourceType: 'PROJECT', action: 'VIEW', resourceId: confidentialProject })).allowed).toBe(false);
            expect((await evaluate('admin', { resourceType: 'PROJECT', action: 'VIEW', resourceId: confidentialProject })).allowed).toBe(true);
            // Another company's project is not found, for its admin too.
            const other = await f.createProject({ company: f.companyB });
            const refused = await evaluate('admin', { resourceType: 'PROJECT', action: 'VIEW', resourceId: other });
            expect(refused).toMatchObject({ allowed: false, reason: 'RESOURCE_NOT_FOUND' });
        });

        it('projects: edit and delete follow rule project-write', async () => {
            const teamLeadEdit = await evaluate('teamLead', { resourceType: 'PROJECT', action: 'EDIT', resourceId: confidentialProject });
            const clientCreate = await evaluate('client', { resourceType: 'PROJECT', action: 'CREATE' });
            const memberDelete = await evaluate('member', { resourceType: 'PROJECT', action: 'DELETE', resourceId: projectA });
            const adminDelete = await evaluate('admin', { resourceType: 'PROJECT', action: 'DELETE', resourceId: projectA });
            expect(adminDelete.allowed).toBe(true);
            expect(memberDelete.allowed).toBe(false);
            if (strict) {
                expect(teamLeadEdit).toMatchObject({ allowed: false, reason: 'CONFIDENTIAL_PROJECT', layer: 'CONFIDENTIALITY', rolloutMode: 'enforce' });
                expect(clientCreate).toMatchObject({ allowed: false, reason: 'CLIENT_NEEDS_EXPLICIT_GRANT' });
            } else {
                // Off and shadow: today's answer (the route permission, held by default).
                expect(teamLeadEdit.allowed).toBe(true);
                expect(clientCreate.allowed).toBe(true);
                expect(teamLeadEdit.rolloutMode).toBe(modes.others);
            }
        });

        it('tasks: assignment, client read-only and delete follow rule task-write', async () => {
            const assigneeWork = await evaluate('member', { resourceType: 'TASK', action: 'WORK', resourceId: taskForMember });
            const outsiderView = await evaluate('outsider', { resourceType: 'TASK', action: 'VIEW', resourceId: taskForMember });
            const clientEdit = await evaluate('client', { resourceType: 'TASK', action: 'EDIT', resourceId: taskForMember });
            const memberDelete = await evaluate('member', { resourceType: 'TASK', action: 'DELETE', resourceId: taskForMember });
            expect(assigneeWork.allowed).toBe(true);
            expect(outsiderView.allowed).toBe(false);
            expect(memberDelete.allowed).toBe(false);
            expect(clientEdit.allowed).toBe(!strict);
        });

        it('quick meetings: plan, module, then the member permission when its rule is enforced', async () => {
            const allowed = await evaluate('member', { resourceType: 'MEETING', action: 'CREATE', permission: 'QUICK_MEETING_CREATE' });
            const revoked = await evaluate('revoked', { resourceType: 'MEETING', action: 'CREATE', permission: 'QUICK_MEETING_CREATE' });
            const restricted = await evaluate('restricted', { resourceType: 'MEETING', action: 'CREATE', permission: 'QUICK_MEETING_CREATE' });
            const noPlan = await engine.AccessControlService.evaluate({ subject: { userId: who.cee.userId, companyId: String(companyC._id), role: 'User' }, resourceType: 'MEETING', action: 'CREATE', permission: 'QUICK_MEETING_CREATE' });
            expect(allowed.allowed).toBe(true);
            expect(restricted).toMatchObject({ allowed: false, reason: 'MODULE_ACCESS_RESTRICTED', layer: 'MODULE' });
            expect(noPlan.allowed).toBe(false);
            if (strict) expect(revoked).toMatchObject({ allowed: false, reason: 'PERMISSION_REVOKED', rolloutMode: 'enforce' });
            else expect(revoked).toMatchObject({ allowed: true, rolloutMode: modes.others });
        });

        it('leave reviews: FULL, LIMITED, READ_ONLY, suspended, scope conflicts, own requests', async () => {
            const review = (name: string, employeeId = f.actors.member.userId) =>
                evaluate(name, { resourceType: 'LEAVE', action: 'REVIEW', context: { targets: { employeeIds: [employeeId] } } });
            expect((await review('admin')).allowed).toBe(true);
            expect(await review('suspendedMgr')).toMatchObject({ allowed: false, reason: 'SUSPENDED' });
            expect((await review('member')).allowed).toBe(false);
            if (strict) {
                expect((await review('fullMgr')).allowed).toBe(true);
                expect((await review('limitedMgr')).allowed).toBe(true);
                expect(await review('limitedOtherMgr')).toMatchObject({ allowed: false, reason: 'OUT_OF_SCOPE' });
                expect(await review('readOnlyMgr')).toMatchObject({ allowed: false, reason: 'OUT_OF_SCOPE' });
                expect(await review('conflictMgr')).toMatchObject({ allowed: false, reason: 'OUT_OF_SCOPE' });
                expect(await review('fullMgr', who.fullMgr.userId)).toMatchObject({ allowed: false, reason: 'SELF_REVIEW' });
            } else {
                // Not active yet: managers are refused, as the endpoints refuse them today.
                for (const name of ['fullMgr', 'limitedMgr', 'readOnlyMgr']) {
                    expect(await review(name)).toMatchObject({ allowed: false, reason: 'PERMISSION_NOT_ACTIVE' });
                }
            }
        });

        it('Manager Workspace and teams: identity, grant and scope', async () => {
            expect((await evaluate('workspaceManager', { resourceType: 'MANAGER_WORKSPACE', action: 'VIEW' })).allowed).toBe(true);
            expect(await evaluate('suspendedMgr', { resourceType: 'MANAGER_WORKSPACE', action: 'VIEW' })).toMatchObject({ allowed: false, reason: 'SUSPENDED' });
            expect(await evaluate('member', { resourceType: 'MANAGER_WORKSPACE', action: 'VIEW' })).toMatchObject({ allowed: false, reason: 'NO_WORKSPACE_GRANT' });
            expect((await evaluate('fullMgr', { resourceType: 'TEAM', action: 'VIEW', resourceId: teamA })).allowed).toBe(true);
            expect((await evaluate('admin', { resourceType: 'TEAM', action: 'VIEW', resourceId: teamA })).allowed).toBe(true);
            const elsewhere = String(new Types.ObjectId());
            expect(await evaluate('fullMgr', { resourceType: 'TEAM', action: 'VIEW', resourceId: elsewhere })).toMatchObject({ allowed: false, reason: 'OUT_OF_SCOPE' });
        });

        it('administration: Company Admins only; an admin of another company follows rule company-role', async () => {
            expect((await evaluate('admin', { resourceType: 'MODULE_ACCESS', action: 'MANAGE' })).allowed).toBe(true);
            expect((await evaluate('member', { resourceType: 'PERMISSION_MANAGEMENT', action: 'MANAGE' })).allowed).toBe(false);
            const otherAdmin = await evaluate('otherAdmin', { resourceType: 'PERMISSION_MANAGEMENT', action: 'MANAGE' });
            expect(otherAdmin.allowed).toBe(!strict);
        });

        it('memberships: a suspended membership and a second company', async () => {
            const suspended = await evaluate('suspendedMember', { resourceType: 'PERMISSION_MANAGEMENT', action: 'MANAGE' });
            expect(suspended.allowed).toBe(false);
            expect((await evaluate('dual', { resourceType: 'PROJECT', action: 'VIEW', resourceId: projectA })).allowed).toBe(false);
        });

        it('unknown or unsupported requests are refused as not implemented', async () => {
            expect(await evaluate('admin', { resourceType: 'NOPE', action: 'VIEW' })).toMatchObject({ allowed: false, reason: 'NOT_IMPLEMENTED' });
            expect(await evaluate('admin', { resourceType: 'REPORT', action: 'DELETE' })).toMatchObject({ allowed: false, reason: 'NOT_IMPLEMENTED' });
            expect(await evaluate('admin', { resourceType: 'MEETING', action: 'CREATE', permission: 'MEETING_CREATE' })).toMatchObject({ allowed: false, reason: 'NOT_IMPLEMENTED' });
        });

        it('resource access after removal from a project', async () => {
            const project = await f.createProject();
            const { ProjectTeamMember } = f.models as any;
            expect((await evaluate('member', { resourceType: 'PROJECT', action: 'VIEW', resourceId: project })).allowed).toBe(true);
            await ProjectTeamMember.deleteOne({ projectId: oid(project), userId: oid(who.member.userId) });
            const { Team } = await import('../../src/modules/teams/team.model');
            await Team.updateOne({ _id: teamA }, { $pull: { projectIds: oid(project) } });
            expect((await evaluate('member', { resourceType: 'PROJECT', action: 'VIEW', resourceId: project })).allowed).toBe(false);
        });
    });

    // ── 4. Capabilities and explanations ─────────────────────────────────────────────

    describe('capabilities and explanations', () => {
        it('capabilities carry no policy internals, and unknown keys are ignored', async () => {
            const res = await f.send(who.restricted.token, 'get', '/access/capabilities?keys=meetings.quickMeeting.create,unknown.key');
            expect(res.status).toBe(200);
            const caps = res.body.data.capabilities;
            expect(Object.keys(caps)).toEqual(['meetings.quickMeeting.create']);
            expect(caps['meetings.quickMeeting.create']).toEqual({ allowed: false, reason: 'MODULE_ACCESS_RESTRICTED', message: expect.any(String) });
            expect(JSON.stringify(res.body)).not.toMatch(/trace|policy|layer|rule|source/);
        });

        it('the quick-meeting capability matches what the endpoint does', async () => {
            const cap = (await f.send(who.revoked.token, 'get', '/access/capabilities?keys=meetings.quickMeeting.create')).body.data.capabilities['meetings.quickMeeting.create'];
            const res = await f.send(who.revoked.token, 'post', '/meetings/instant', { provider: 'not-a-provider' });
            // Refused by the permission (enforce) before validation, or not refused by it at all.
            expect(cap.allowed).toBe(!strict);
            if (strict) {
                expect(cap.reason).toBe('PERMISSION_REVOKED');
                expect(res.status).toBe(403);
            } else {
                expect(res.body?.message || '').not.toMatch(/turned off creating quick meetings/);
            }
        });

        it('a confidential refusal is masked for the person, explained for an admin', async () => {
            const { toPublicDecision } = await import('../../src/modules/access-control/access-decision');
            const decision = await engine.AccessControlService.evaluate({ subject: subject('teamLead'), resourceType: 'PROJECT', action: 'EDIT', resourceId: confidentialProject });
            if (strict) {
                expect(decision.reason).toBe('CONFIDENTIAL_PROJECT');
                expect(toPublicDecision(decision)).toEqual({ allowed: false, reason: 'NOT_AUTHORIZED_FOR_RESOURCE', message: 'You do not have permission to do this.' });
            }
            const res = await f.as('admin', 'get', `/company/users/permissions/${who.teamLead.userId}/explain?resourceType=PROJECT&action=EDIT&resourceId=${confidentialProject}&permission=PROJECT_UPDATE`);
            expect(res.status).toBe(200);
            expect(res.body.data).toMatchObject({ allowed: decision.allowed, reason: decision.reason });
            expect(res.body.data.trace.length).toBeGreaterThan(2);
            expect(res.body.data.sources).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: 'ROLE', permissionKey: 'PROJECT_UPDATE', effect: 'ALLOW' })]));
        });

        it('explanations: revoked permission, suspended manager, other company, non-admins', async () => {
            const revoked = await f.as('admin', 'get', `/company/users/permissions/${who.revoked.userId}/explain?resourceType=MEETING&action=CREATE&permission=QUICK_MEETING_CREATE`);
            expect(revoked.body.data.sources).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: 'MEMBER', effect: 'DENY' })]));
            if (strict) expect(revoked.body.data.reason).toBe('PERMISSION_REVOKED');
            const suspended = await f.as('admin', 'get', `/company/users/permissions/${who.suspendedMgr.userId}/explain?resourceType=MANAGER_WORKSPACE&action=VIEW`);
            expect(suspended.body.data).toMatchObject({ allowed: false, reason: 'SUSPENDED' });
            const inactive = await f.as('admin', 'get', `/company/users/permissions/${who.suspendedMember.userId}/explain?resourceType=PROJECT&action=VIEW&resourceId=${projectA}`);
            expect(inactive.body.data).toMatchObject({ allowed: false, reason: 'MEMBERSHIP_NOT_ACTIVE' });
            expect((await f.as('admin', 'get', `/company/users/permissions/${who.cee.userId}/explain?resourceType=PROJECT&action=VIEW`)).status).toBe(404);
            expect((await f.as('admin', 'get', `/company/users/permissions/${who.member.userId}/explain?resourceType=NOPE&action=VIEW`)).status).toBe(400);
            expect((await f.as('member', 'get', `/company/users/permissions/${who.member.userId}/explain?resourceType=PROJECT&action=VIEW`)).status).toBe(403);
            expect((await f.as('client', 'get', `/company/users/permissions/${who.admin.userId}/explain?resourceType=PROJECT&action=VIEW`)).status).toBe(403);
        });
    });

    // ── 5. Request-scoped reuse ──────────────────────────────────────────────────────

    describe('request-scoped context', () => {
        it('reuses lookups within one context only while the engine is on, and never across a change', async () => {
            const original = rules.getRuleMode('access-engine');
            try {
                for (const mode of ['off', 'enforce'] as const) {
                    rules.setRuleModeForTests('access-engine', mode);
                    const ctx = new context.AccessRequestContext();
                    await context.runWithAccessContext(async () => {
                        const first = await engine.AccessControlService.decidePermissions({ userId: who.dual.userId, companyId: f.companyId, role: 'User' }, ['QUICK_MEETING_CREATE']);
                        const again = await engine.AccessControlService.decidePermissions({ userId: who.dual.userId, companyId: f.companyId, role: 'User' }, ['QUICK_MEETING_CREATE']);
                        expect(first.allowed).toBe(true);
                        expect(again.allowed).toBe(true);
                        // Permission changed during the session (an admin revokes it).
                        const { Permission, User } = f.models as any;
                        const quick = await Permission.findOne({ name: 'QUICK_MEETING_CREATE' });
                        await User.updateOne({ _id: oid(who.dual.userId) }, { $set: { revokedPermissions: [quick._id] } });
                        const after = await engine.AccessControlService.decidePermissions({ userId: who.dual.userId, companyId: f.companyId, role: 'User' }, ['QUICK_MEETING_CREATE']);
                        expect(after).toMatchObject({ allowed: false, reason: 'PERMISSION_REVOKED' });
                        await User.updateOne({ _id: oid(who.dual.userId) }, { $set: { revokedPermissions: [] } });
                    }, ctx);
                    if (mode === 'off') expect(ctx.size).toBe(0);
                    else expect(ctx.stats.hits).toBeGreaterThan(0);
                }
            } finally {
                rules.setRuleModeForTests('access-engine', original);
            }
        });

        it('a scope invalidation is seen by the next check of the same request', async () => {
            const original = rules.getRuleMode('access-engine');
            rules.setRuleModeForTests('access-engine', 'enforce');
            try {
                await context.runWithAccessContext(async () => {
                    const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
                    const { ManagerPermission } = f.models as any;
                    const before = await engine.AccessControlService.decideManagerWorkspace({ userId: who.fullMgr.userId, companyId: f.companyId, role: 'USER' }, undefined, { observeOnly: true });
                    expect(before.allowed).toBe(true);
                    await ManagerPermission.updateOne({ managerId: oid(who.fullMgr.userId) }, { $set: { isSuspended: true } });
                    await TeamAccessService.invalidateScopeCache(f.companyId, who.fullMgr.userId, { broadcast: false });
                    const after = await engine.AccessControlService.decideManagerWorkspace({ userId: who.fullMgr.userId, companyId: f.companyId, role: 'USER' }, undefined, { observeOnly: true });
                    expect(after).toMatchObject({ allowed: false, reason: 'SUSPENDED' });
                    await ManagerPermission.updateOne({ managerId: oid(who.fullMgr.userId) }, { $set: { isSuspended: false } });
                    await TeamAccessService.invalidateScopeCache(f.companyId, who.fullMgr.userId, { broadcast: false });
                });
            } finally {
                rules.setRuleModeForTests('access-engine', original);
            }
        });

        it('the engine never changes the mode of another rule', () => {
            for (const rule of OTHER_RULES) expect(rules.getRuleMode(rule as any)).toBe(modes.others);
            expect(rules.getRuleMode('access-engine')).toBe(modes.engine);
        });
    });
}
