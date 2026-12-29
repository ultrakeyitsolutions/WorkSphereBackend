/**
 * PR 7: the permission catalogue, member permissions (rule member-permissions) and the manager
 * permissions activated in PR 7 (rule manager-permissions).
 *
 * Run in each mode by tests/access-permissions-pr7.*.test.ts, through the real app and an
 * isolated database. `others` sets the five earlier rules together (company-role,
 * admin-endpoints, project-write, task-write, manager-identity).
 */
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface Pr7Modes { member: Mode; manager: Mode; others?: Mode; projectWrite?: Mode }

const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity'];

export function permissionsPr7Suite(modes: Pr7Modes) {
    const memberStrict = modes.member === 'enforce';
    const managerStrict = modes.manager === 'enforce';
    const managerShadow = modes.manager === 'shadow';
    const others = modes.others ?? 'off';
    const projectWrite = modes.projectWrite ?? others;
    const oid = (id: string) => new Types.ObjectId(id);

    let f: AccessFixture;
    let logs: Array<Record<string, unknown>> = [];
    let M: typeof import('../../src/modules/manager/constants/manager.constants');
    const who: Record<string, { userId: string; token: string }> = {};
    let teamA: string;
    let projectA: string;
    type PersonOptions = { memberType?: string; record?: string[] | null; suspended?: boolean; workspace?: boolean; systemRole?: 'User' | 'MANAGER' };
    let person: (name: string, options?: PersonOptions) => Promise<string>;

    beforeAll(async () => {
        const rules: Record<string, Mode> = { 'member-permissions': modes.member, 'manager-permissions': modes.manager };
        for (const name of OTHER_RULES) rules[name] = others;
        rules['project-write'] = projectWrite;
        const pick = (mode: Mode) => Object.entries(rules).filter(([, m]) => m === mode).map(([n]) => n).join(',');
        process.env.ACCESS_RULES_ENFORCED = pick('enforce');
        process.env.ACCESS_RULES_SHADOW = pick('shadow');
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
        const managerRole = await Role.findOne({ name: 'MANAGER' });
        const password = await hashPassword('Permissions-Pr7-Passw0rd!');
        const admin = f.actors.admin.userId;

        person = async (name: string, options: PersonOptions = {}) => {
            const systemRole = options.systemRole ?? 'User';
            const user: any = await User.create({
                name, email: `${name.toLowerCase()}@pr7.example`, password,
                role: (systemRole === 'MANAGER' ? managerRole : userRole)!._id, companyId: f.companyA._id,
            });
            await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: options.memberType ?? 'MANAGER', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            if (options.record !== null && (options.memberType ?? 'MANAGER') === 'MANAGER') {
                await ManagerPermission.create({
                    companyId: f.companyA._id, managerId: user._id, permissions: options.record ?? [...M.DEFAULT_MANAGER_PERMISSIONS],
                    isSuspended: !!options.suspended, grantedBy: oid(admin), updatedBy: oid(admin),
                });
            }
            if (options.workspace !== false && (options.memberType ?? 'MANAGER') === 'MANAGER') {
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $push: { employeeOverrides: { employeeId: user._id, overrides: { manager: 'ENABLED' } } } });
            }
            who[name] = { userId: String(user._id), token: f.tokenFor(user, systemRole, f.companyA) };
            return String(user._id);
        };
        const assign = (managerId: string, type: string, target: Record<string, string>, accessLevel = 'FULL', permissions: string[] = []) =>
            ManagerAssignment.create({
                companyId: f.companyA._id, managerId: oid(managerId), assignmentType: type,
                ...Object.fromEntries(Object.entries(target).map(([k, v]) => [k, oid(v)])),
                accessLevel, permissions, isActive: true, startDate: new Date(Date.now() - 60_000), assignedBy: oid(admin),
            } as any);

        teamA = f.teamId;
        await Team.updateOne({ _id: teamA }, { $addToSet: { memberIds: { $each: [oid(f.actors.member.userId), oid(f.actors.workspaceManager.userId)] } } });
        projectA = await f.createProject();

        // workspaceManager: FULL on Team A (the member and themselves are in it).
        await assign(f.actors.workspaceManager.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('readOnly');
        await assign(who.readOnly.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'READ_ONLY');
        await person('limitedReviewer');
        await assign(who.limitedReviewer.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'LIMITED', [M.MANAGER_PERMISSIONS.LEAVES_REVIEW]);
        await person('limitedOther');
        await assign(who.limitedOther.userId, 'ADDITIONAL_TEAM', { teamId: teamA }, 'LIMITED', [M.MANAGER_PERMISSIONS.TASKS_UPDATE]);
        await person('suspended', { suspended: true });
        await assign(who.suspended.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('restricted');
        await ManagerPermission.updateOne({ managerId: oid(who.restricted.userId) }, { $set: { restrictions: [M.MANAGER_PERMISSIONS.LEAVES_REVIEW, M.MANAGER_PERMISSIONS.CALENDAR_MANAGE] } });
        await assign(who.restricted.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        await person('withoutReviews', { record: [...M.DEFAULT_MANAGER_PERMISSIONS].filter((p) => p !== M.MANAGER_PERMISSIONS.LEAVES_REVIEW && p !== M.MANAGER_PERMISSIONS.MEETINGS_MANAGE) });
        await assign(who.withoutReviews.userId, 'ADDITIONAL_TEAM', { teamId: teamA });
        // System role MANAGER managing Team A, holding MANAGER_PROJECT_ASSIGN (roleManager does not: not in the defaults).
        await person('assigner', { systemRole: 'MANAGER', record: [...M.DEFAULT_MANAGER_PERMISSIONS, M.MANAGER_PERMISSIONS.PROJECT_ASSIGN] });
        await Team.updateOne({ _id: teamA }, { $addToSet: { managerIds: { $each: [oid(who.assigner.userId), oid(f.actors.roleManager.userId)] } } });
        // Belongs to two companies: account-level permission changes would reach the other one.
        await person('dual', { memberType: 'EMPLOYEE' });
        await CompanyMember.create({ companyId: f.companyB._id, userId: oid(who.dual.userId), memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        // Someone of company B only.
        const stranger: any = await User.create({ name: 'Stranger', email: 'stranger@pr7.example', password, role: userRole!._id, companyId: f.companyB._id });
        await CompanyMember.create({ companyId: f.companyB._id, userId: stranger._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        who.stranger = { userId: String(stranger._id), token: f.tokenFor(stranger, 'User', f.companyB) };
        // Someone to revoke quick meetings from.
        await person('noQuick', { memberType: 'EMPLOYEE' });

        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        TeamAccessService.clearAllMemoryCache();
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { vi.restoreAllMocks(); await f?.stop(); }, 60_000);
    afterEach(() => { logs = []; });

    const token = (name: string) => who[name]?.token ?? (f.actors as any)[name].token;
    const userIdOf = (name: string) => who[name]?.userId ?? (f.actors as any)[name].userId;
    const as = (name: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => f.send(token(name), method, path, body);
    const reasons = (rule: string, name?: string) => logs.filter((l) => l.accessRule === rule && (!name || l.userId === userIdOf(name))).map((l) => l.reason);
    const clearCaches = async () => {
        (await import('../../src/modules/manager/services/team-access.service')).TeamAccessService.clearAllMemoryCache();
    };

    // ── The catalogue ────────────────────────────────────────────────────────
    describe('Permission catalogue', () => {
        it('has exactly one entry for every member permission and every manager permission', async () => {
            const { MEMBER_PERMISSIONS } = await import('../../src/database/seeds/seed-permissions');
            const { CATALOGUE_KEYS, permissionCatalogue } = await import('../../src/modules/permissions/permission-catalogue');
            const { ALL_MANAGER_PERMISSION_KEYS } = M as any;
            const seedKeys = MEMBER_PERMISSIONS.map((p: any) => p.name).sort();
            // The member seed holds the member keys and the manager keys.
            expect([...CATALOGUE_KEYS.member, ...CATALOGUE_KEYS.manager].sort()).toEqual(seedKeys);
            expect([...CATALOGUE_KEYS.manager].sort()).toEqual([...(ALL_MANAGER_PERMISSION_KEYS as string[])].sort());
            const keys = permissionCatalogue().permissions.map((p) => p.key);
            expect(new Set(keys).size).toBe(keys.length);
        });

        it('agrees with the manager lists the code enforces', async () => {
            const { permissionCatalogue } = await import('../../src/modules/permissions/permission-catalogue');
            const { NOT_IMPLEMENTED_MANAGER_PERMISSIONS, RULE_GATED_MANAGER_PERMISSIONS } = await import('../../src/modules/access-control/manager-identity');
            for (const p of permissionCatalogue().permissions.filter((d) => d.kind === 'MANAGER')) {
                if (NOT_IMPLEMENTED_MANAGER_PERMISSIONS.includes(p.key)) expect(p.status).toBe('NOT_IMPLEMENTED');
                else if (RULE_GATED_MANAGER_PERMISSIONS.includes(p.key)) expect([p.status, p.rule]).toEqual(['RULE_GATED', 'manager-permissions']);
                else expect(p.status).toBe('ACTIVE');
            }
        });

        it('GET /company/users/permissions/catalogue: Company Admin only', async () => {
            const res = await as('admin', 'get', '/company/users/permissions/catalogue');
            expect(res.status).toBe(200);
            const data = res.body.data;
            expect(data.rules['member-permissions']).toBe(modes.member);
            expect(data.rules['manager-permissions']).toBe(modes.manager);
            const quick = data.permissions.find((p: any) => p.key === 'QUICK_MEETING_CREATE');
            expect(quick.effectiveNow).toBe(memberStrict);
            expect(data.memberEditable).toContain('QUICK_MEETING_CREATE');
            expect((await as('member', 'get', '/company/users/permissions/catalogue')).status).toBe(403);
        });
    });

    // ── One member's permissions ─────────────────────────────────────────────
    describe('Member permissions: read', () => {
        it('configured next to effective, for members of this company only', async () => {
            const res = await as('admin', 'get', `/company/users/permissions/${userIdOf('member')}`);
            expect(res.status).toBe(200);
            const quick = res.body.data.permissions.find((p: any) => p.key === 'QUICK_MEETING_CREATE');
            expect(quick).toMatchObject({ configured: 'DEFAULT', roleDefault: true, holds: true });
            expect(quick.effective).toBe(memberStrict ? true : null);
            expect(quick.blockedBy).toBe(memberStrict ? null : 'NOT_ENFORCED');
            const monitoring = res.body.data.permissions.find((p: any) => p.key === 'LIVE_MONITORING_READ');
            expect(monitoring.effective).toBeNull();
            expect(res.body.data.sharedAcrossCompanies).toBe(false);

            expect((await as('admin', 'get', `/company/users/permissions/${userIdOf('stranger')}`)).status).toBe(404);
            expect((await as('admin', 'get', '/company/users/permissions/not-an-id')).status).toBe(400);
            expect((await as('member', 'get', `/company/users/permissions/${userIdOf('member')}`)).status).toBe(403);
        });

        it('flags people who belong to another organization', async () => {
            const res = await as('admin', 'get', `/company/users/permissions/${userIdOf('dual')}`);
            expect(res.status).toBe(200);
            expect(res.body.data.sharedAcrossCompanies).toBe(true);
            const many = await as('admin', 'get', `/company/users/permissions/shared?userIds=${userIdOf('dual')},${userIdOf('member')},${userIdOf('stranger')}`);
            expect(many.status).toBe(200);
            // The stranger belongs to company B only and is not a member here: ignored.
            expect(many.body.data.shared).toEqual([userIdOf('dual')]);
            expect((await as('member', 'get', `/company/users/permissions/shared?userIds=${userIdOf('dual')}`)).status).toBe(403);
        });
    });

    // ── Bulk changes ─────────────────────────────────────────────────────────
    describe('Member permissions: changes', () => {
        const put = (body: object) => as('admin', 'put', '/company/users/permissions', body);

        it('refuses unknown keys, keys not managed here, and contradictions', async () => {
            const ids = [userIdOf('member')];
            expect((await put({ userIds: ids, changes: { grant: ['NOT_A_PERMISSION'] } })).status).toBe(400);
            expect((await put({ userIds: ids, changes: { grant: ['USER_PERMISSIONS_MANAGE'] } })).status).toBe(400);
            expect((await put({ userIds: ids, changes: { grant: ['PROJECT_DELETE'], revoke: ['PROJECT_DELETE'] } })).status).toBe(400);
            expect((await put({ userIds: ids, changes: { grant: ['PROJECT_DELETE'], reset: ['PROJECT_DELETE'] } })).status).toBe(400);
            expect((await put({ userIds: [userIdOf('stranger')], changes: { grant: ['PROJECT_DELETE'] } })).status).toBe(403);
            expect((await as('member', 'put', '/company/users/permissions', { userIds: ids, changes: { grant: ['PROJECT_DELETE'] } })).status).toBe(403);
        });

        it('grant, then reset to the role default', async () => {
            const id = userIdOf('member');
            expect((await put({ userIds: [id], changes: { grant: ['PROJECT_DELETE'] } })).status).toBe(200);
            let detail = await as('admin', 'get', `/company/users/permissions/${id}`);
            expect(detail.body.data.permissions.find((p: any) => p.key === 'PROJECT_DELETE').configured).toBe('ALLOW');
            expect((await put({ userIds: [id], changes: { reset: ['PROJECT_DELETE'] } })).status).toBe(200);
            detail = await as('admin', 'get', `/company/users/permissions/${id}`);
            expect(detail.body.data.permissions.find((p: any) => p.key === 'PROJECT_DELETE').configured).toBe('DEFAULT');
        });

        it('people in two organizations: refused in enforce, logged in shadow, as before when off', async () => {
            const res = await put({ userIds: [userIdOf('dual')], changes: { grant: ['PROJECT_DELETE'] } });
            expect(res.status).toBe(memberStrict ? 409 : 200);
            if (modes.member === 'shadow') expect(reasons('member-permissions')).toContain('PERMISSIONS_SHARED_ACROSS_COMPANIES');
            if (modes.member === 'off') expect(reasons('member-permissions')).toEqual([]);
            if (!memberStrict) await put({ userIds: [userIdOf('dual')], changes: { reset: ['PROJECT_DELETE'] } });
        });
    });

    // ── QUICK_MEETING_CREATE ─────────────────────────────────────────────────
    describe('QUICK_MEETING_CREATE', () => {
        const REFUSAL = 'Forbidden: Your administrator has turned off creating quick meetings for you';
        const endpoints: Array<[string, 'post', string]> = [
            ['instant meeting', 'post', '/meetings/instant'],
            ['meeting request', 'post', '/meetings/requests'],
            ['calendar quick meeting', 'post', '/company/calendar/quick-meeting'],
        ];
        beforeAll(async () => {
            const res = await as('admin', 'put', '/company/users/permissions', { userIds: [userIdOf('noQuick')], changes: { revoke: ['QUICK_MEETING_CREATE'] } });
            expect(res.status).toBe(200);
        });

        it.each(endpoints)('%s: refused once revoked, in enforce only', async (_label, method, path) => {
            const res = await as('noQuick', method, path, {});
            if (memberStrict) {
                expect(res.status).toBe(403);
                expect(res.body.message).toBe(REFUSAL);
            } else {
                expect(res.body?.message).not.toBe(REFUSAL);
            }
            if (modes.member === 'shadow' && res.status !== 404) {
                const logged = reasons('member-permissions', 'noQuick');
                // The feature check of /meetings/requests may answer first.
                if (logged.length) expect(logged).toContain('QUICK_MEETING_CREATE_NOT_HELD');
            }
        });

        it.each(endpoints)('%s: the default holder and Company Admins are never refused by it', async (_label, method, path) => {
            for (const name of ['member', 'admin']) {
                const res = await as(name, method, path, {});
                expect(res.body?.message).not.toBe(REFUSAL);
            }
        });
    });

    // ── Leave and attendance-correction reviews ──────────────────────────────
    describe('Manager reviews', () => {
        const NOT_ACTIVE = 'This manager permission is not active yet in this organization';
        let leaveOf: (name: string) => Promise<string>;
        let correctionOf: (name: string) => Promise<string>;
        beforeAll(async () => {
            const { LeaveRequest } = await import('../../src/modules/attendance/leave.model');
            const { AttendanceAdjustment } = await import('../../src/modules/attendance/attendance-adjustment.model');
            const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
            leaveOf = async (name) => String((await LeaveRequest.create({
                companyId: f.companyA._id, employeeId: oid(userIdOf(name)), leaveType: 'CASUAL', durationType: 'FULL_DAY',
                startDate: day, endDate: day, totalDays: 1, reason: 'Family event', status: 'PENDING',
            } as any))._id);
            correctionOf = async (name) => String((await AttendanceAdjustment.create({
                companyId: f.companyA._id, employeeId: oid(userIdOf(name)), attendanceId: new Types.ObjectId(), date: '2026-12-01',
                oldValues: { status: 'ABSENT' }, requestedValues: { status: 'PRESENT' }, reason: 'Forgot to check in', requestedBy: oid(userIdOf(name)),
            } as any))._id);
        });

        it('list: in enforce, the scope\'s pending requests (never one\'s own); otherwise "not active yet"', async () => {
            const mine = await leaveOf('member');
            const own = await leaveOf('workspaceManager');
            const res = await as('workspaceManager', 'get', '/manager/leave-requests');
            if (!managerStrict) {
                expect(res.status).toBe(403);
                expect(res.body.message).toBe(NOT_ACTIVE);
                return;
            }
            expect(res.status).toBe(200);
            const ids = res.body.data.data.map((item: any) => String(item._id));
            expect(ids).toContain(mine);
            expect(ids).not.toContain(own);
            expect(res.body.data.data.find((item: any) => String(item._id) === mine).canReview).toBe(true);
            expect(res.body.data.pagination.total).toBeGreaterThanOrEqual(1);
        });

        it('Company Admins: listed in every mode', async () => {
            expect((await as('admin', 'get', '/manager/leave-requests')).status).toBe(200);
        });

        it('decide: FULL in scope may, in enforce; shadow logs it', async () => {
            const id = await leaveOf('member');
            const res = await as('workspaceManager', 'patch', `/manager/leave-requests/${id}/reject`, { reason: 'Busy week' });
            if (managerStrict) {
                expect(res.status).toBe(200);
                expect(res.body.data.leave.status).toBe('REJECTED');
            } else {
                expect(res.status).toBe(403);
                expect(res.body.message).toBe(NOT_ACTIVE);
            }
            if (managerShadow) expect(reasons('manager-permissions', 'workspaceManager')).toContain(`${M.MANAGER_PERMISSIONS.LEAVES_REVIEW}_WOULD_ALLOW`);
        });

        it.each([
            ['their own request', 'workspaceManager', 'workspaceManager', 'Forbidden: You cannot review your own request'],
            ['READ_ONLY', 'readOnly', 'member', 'Forbidden: This person or resource is outside your assigned scope or access level'],
            ['LIMITED without it', 'limitedOther', 'member', 'Forbidden: This person or resource is outside your assigned scope or access level'],
            ['outside the scope', 'workspaceManager', 'outsider', 'Forbidden: This person or resource is outside your assigned scope or access level'],
            // Not held (or restricted): the route's own permission check answers first, in every mode.
            ['restricted', 'restricted', 'member', null],
            ['not held', 'withoutReviews', 'member', null],
        ])('decide: never %s', async (_label, manager, employee, message) => {
            const id = await leaveOf(employee);
            const res = await as(manager, 'patch', `/manager/leave-requests/${id}/approve`);
            expect(res.status).toBe(403);
            if (message === null) expect(res.body.message).toMatch(/^Forbidden: Missing required manager permission/);
            else expect(res.body.message).toBe(managerStrict ? message : NOT_ACTIVE);
        });

        it('decide: LIMITED with it may, in enforce', async () => {
            const id = await leaveOf('member');
            const res = await as('limitedReviewer', 'patch', `/manager/leave-requests/${id}/reject`);
            expect(res.status).toBe(managerStrict ? 200 : 403);
        });

        it('decide: a suspended manager never reaches it', async () => {
            const id = await leaveOf('member');
            expect((await as('suspended', 'patch', `/manager/leave-requests/${id}/reject`)).status).toBe(403);
        });

        it('decide: an unknown or foreign request is not found', async () => {
            const res = await as('workspaceManager', 'patch', `/manager/leave-requests/${new Types.ObjectId()}/reject`);
            expect(res.status).toBe(404);
            expect((await as('workspaceManager', 'patch', '/manager/leave-requests/bad-id/reject')).status).toBe(400);
        });

        it('attendance corrections follow the same rule', async () => {
            const id = await correctionOf('member');
            const res = await as('workspaceManager', 'patch', `/manager/attendance-corrections/${id}/reject`, { reason: 'No evidence' });
            expect(res.status).toBe(managerStrict ? 200 : 403);
            const own = await correctionOf('workspaceManager');
            expect((await as('workspaceManager', 'patch', `/manager/attendance-corrections/${own}/approve`)).status).toBe(403);
        });
    });

    // ── Calendar ─────────────────────────────────────────────────────────────
    describe('MANAGER_CALENDAR_MANAGE', () => {
        const eventBy = async (name: string) => {
            const { CalendarEvent } = await import('../../src/modules/calendar/calendar-event.model');
            const start = new Date(Date.now() + 3 * 86_400_000);
            return String((await CalendarEvent.create({
                companyId: f.companyA._id, title: 'Planning', startTime: start, endTime: new Date(start.getTime() + 3_600_000),
                organizer: { userId: oid(userIdOf(name)), name, email: `${name}@pr7.example` }, participants: [],
            } as any))._id);
        };

        it('in scope: may cancel in enforce only (shadow logs it)', async () => {
            const id = await eventBy('member');
            const res = await as('workspaceManager', 'delete', `/company/calendar/events/${id}`);
            expect(res.status).toBe(managerStrict ? 200 : 403);
            if (managerShadow) expect(reasons('manager-permissions', 'workspaceManager')).toContain(`${M.MANAGER_PERMISSIONS.CALENDAR_MANAGE}_WOULD_ALLOW`);
        });

        it('outside the scope, restricted, or READ_ONLY: never', async () => {
            for (const [manager, organizer] of [['workspaceManager', 'outsider'], ['restricted', 'member'], ['readOnly', 'member']]) {
                const id = await eventBy(organizer);
                expect((await as(manager, 'delete', `/company/calendar/events/${id}`)).status).toBe(403);
            }
        });

        it('never reaches the company\'s calendar credentials (rule admin-endpoints decides those)', async () => {
            const res = await as('workspaceManager', 'post', '/company/calendar/oauth/google/config', { clientId: 'x', clientSecret: 'y' });
            if (others === 'enforce') expect(res.status).toBe(403);
            expect(reasons('manager-permissions').filter((r) => String(r).startsWith(M.MANAGER_PERMISSIONS.CALENDAR_MANAGE))).toEqual([]);
        });
    });

    // ── Meetings ─────────────────────────────────────────────────────────────
    describe('MANAGER_MEETINGS_MANAGE', () => {
        it('team meetings: by identity and permission in enforce; by system role otherwise', async () => {
            const res = await as('workspaceManager', 'get', '/meetings/team');
            expect(res.status).toBe(managerStrict ? 200 : 403);
            if (managerShadow) expect(reasons('manager-permissions', 'workspaceManager')).toContain('MEETINGS_MANAGE_WOULD_ALLOW');
            expect((await as('withoutReviews', 'get', '/meetings/team')).status).toBe(403);
            expect((await as('member', 'get', '/meetings/team')).status).toBe(403);
        });

        it('company-wide meetings: Company Admins; the system role MANAGER only until enforce', async () => {
            expect((await as('admin', 'get', '/meetings/company')).status).toBe(200);
            const res = await as('assigner', 'get', '/meetings/company');
            if (managerStrict) expect(res.status).toBe(403);
            else if (others !== 'enforce') expect(res.status).toBe(200);
            if (managerShadow) expect(reasons('manager-permissions', 'assigner')).toContain('COMPANY_MEETINGS_BY_MANAGER_ROLE');
            expect((await as('workspaceManager', 'get', '/meetings/company')).status).toBe(403);
        });

        it('summary and reports stay open to everyone', async () => {
            for (const name of ['member', 'workspaceManager', 'admin']) {
                expect((await as(name, 'get', '/meetings/summary-metrics')).status).toBe(200);
            }
        });
    });

    // ── MANAGER_PROJECT_ASSIGN ───────────────────────────────────────────────
    describe('MANAGER_PROJECT_ASSIGN', () => {
        const settingsChange = { settings: { showTaskItemNumber: false } };
        it('a project\'s settings and people through the scope alone need it (with project-write)', async () => {
            await clearCaches();
            const withIt = await as('assigner', 'patch', `/company/projects/${projectA}`, settingsChange);
            const without = await as('roleManager', 'patch', `/company/projects/${projectA}`, settingsChange);
            if (projectWrite === 'enforce') {
                expect(withIt.status).toBe(200);
                expect(without.status).toBe(managerStrict ? 403 : 200);
            }
            if (managerShadow && projectWrite !== 'off') expect(reasons('manager-permissions', 'roleManager')).toContain('MANAGER_PROJECT_ASSIGN_NOT_HELD');
            // Details (EDIT) never need it.
            expect((await as('roleManager', 'patch', `/company/projects/${projectA}`, { description: 'Edited' })).status).not.toBe(403);
        });
    });

    // ── Manager screens ──────────────────────────────────────────────────────
    describe('Manager permissions screen', () => {
        it('lists the permissions not active yet for this mode', async () => {
            const { inactiveManagerPermissions } = await import('../../src/modules/access-control/manager-identity');
            const res = await as('admin', 'get', `/companyadmin/managers/${f.actors.workspaceManager.userId}/permissions`);
            expect(res.status).toBe(200);
            expect([...(res.body.data.inactive ?? [])].sort()).toEqual(inactiveManagerPermissions(modes.manager).sort());
        });

        it('/manager-access/me: the permissions held, whatever the workspace', async () => {
            const res = await as('readOnly', 'get', '/manager-access/me');
            expect(res.status).toBe(200);
            expect(res.body.data.managerPermissions).toContain(M.MANAGER_PERMISSIONS.LEAVES_REVIEW);
            const restricted = await as('restricted', 'get', '/manager-access/me');
            expect(restricted.body.data.managerPermissions).not.toContain(M.MANAGER_PERMISSIONS.LEAVES_REVIEW);
            const suspended = await as('suspended', 'get', '/manager-access/me');
            expect(suspended.body.data.managerPermissions ?? []).toEqual([]);
        });
    });

    // ── Invitation as Manager ────────────────────────────────────────────────
    describe('Manager setup at invitation', () => {
        it('validates keys and resources of this company; LIMITED alone keeps assignment permissions', async () => {
            const { normalizeManagerSetup, validManagerResources } = await import('../../src/modules/companyadmin/invitations/invitation.service');
            const setup = (extra: object) => ({ workspaceAccess: true, permissions: [M.MANAGER_PERMISSIONS.TEAMS_VIEW], ...extra });
            const members = (s: object) => [{ emailOrPhone: 'x@pr7.example', roleId: '', designationId: '', memberType: 'MANAGER', managerSetup: s }] as any;
            const resources = async (s: object) => validManagerResources(f.companyA._id as any, members(s));

            const unknown = setup({ permissions: ['MANAGER_EVERYTHING'] });
            expect(() => normalizeManagerSetup(unknown as any, { teams: new Set(), projects: new Set(), employees: new Set() })).toThrow(/Unknown manager permission/);

            const foreign = setup({ employeeIds: [userIdOf('stranger')] });
            expect(() => normalizeManagerSetup(foreign as any, { teams: new Set(), projects: new Set(), employees: new Set() })).toThrow(/not in this organization/);
            const foreignChecked = await resources(foreign);
            expect(foreignChecked.employees.has(userIdOf('stranger'))).toBe(false);

            const limited = setup({ teamIds: [teamA], accessLevel: 'LIMITED', assignmentPermissions: [M.MANAGER_PERMISSIONS.TASKS_UPDATE] });
            const stored = normalizeManagerSetup(limited as any, await resources(limited));
            expect(stored.assignmentPermissions).toEqual([M.MANAGER_PERMISSIONS.TASKS_UPDATE]);
            expect(stored.teamIds.map(String)).toEqual([teamA]);

            const readOnly = setup({ teamIds: [teamA], assignmentPermissions: [M.MANAGER_PERMISSIONS.TASKS_UPDATE] });
            const storedReadOnly = normalizeManagerSetup(readOnly as any, await resources(readOnly));
            expect(storedReadOnly.accessLevel).toBe('READ_ONLY');
            expect(storedReadOnly.assignmentPermissions).toEqual([]);
        });

        it('joining applies exactly what was chosen; nothing sensitive by default', async () => {
            const { ManagerLifecycleService } = await import('../../src/modules/manager/services/manager-lifecycle.service');
            const { MANAGER_BASELINE_PERMISSIONS } = await import('../../src/modules/access-control/manager-identity');
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            const { ManagerPermission } = f.models as any;

            const chosen = await person('invitedChosen', { record: null, workspace: false });
            const result = await ManagerLifecycleService.onInvitedManagerJoined(f.companyA._id as any, chosen, f.actors.admin.userId, undefined, {
                workspaceAccess: true, permissions: [M.MANAGER_PERMISSIONS.TEAMS_VIEW, M.MANAGER_PERMISSIONS.LEAVES_REVIEW],
                teamIds: [teamA], projectIds: [new Types.ObjectId().toString()], accessLevel: 'LIMITED', assignmentPermissions: [M.MANAGER_PERMISSIONS.LEAVES_REVIEW],
            });
            expect(result.grantWorkspace).toBe(true);
            const record: any = await ManagerPermission.findOne({ managerId: oid(chosen) }).lean();
            expect([...record.permissions].sort()).toEqual([M.MANAGER_PERMISSIONS.LEAVES_REVIEW, M.MANAGER_PERMISSIONS.TEAMS_VIEW].sort());
            const rows: any[] = await ManagerAssignment.find({ managerId: oid(chosen) }).lean();
            expect(rows).toHaveLength(1); // the deleted project is reported, not assigned
            expect(rows[0]).toMatchObject({ accessLevel: 'LIMITED', permissions: [M.MANAGER_PERMISSIONS.LEAVES_REVIEW] });

            const bare = await person('invitedBare', { record: null, workspace: false });
            const bareResult = await ManagerLifecycleService.onInvitedManagerJoined(f.companyA._id as any, bare, f.actors.admin.userId, undefined, { workspaceAccess: false });
            expect(bareResult.grantWorkspace).toBe(false);
            const bareRecord: any = await ManagerPermission.findOne({ managerId: oid(bare) }).lean();
            expect([...bareRecord.permissions].sort()).toEqual([...MANAGER_BASELINE_PERMISSIONS].sort());
            for (const sensitive of [M.MANAGER_PERMISSIONS.LEAVES_REVIEW, M.MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW, M.MANAGER_PERMISSIONS.CALENDAR_MANAGE, M.MANAGER_PERMISSIONS.PROJECT_ASSIGN]) {
                expect(bareRecord.permissions).not.toContain(sensitive);
            }
            expect(await ManagerAssignment.countDocuments({ managerId: oid(bare) })).toBe(0);
        });
    });

    // ── Employee filter for the permission screens ───────────────────────────
    describe('Member list by team', () => {
        it('returns the team\'s people only', async () => {
            const res = await as('admin', 'get', `/company/employees?teamId=${teamA}&limit=50`);
            expect(res.status).toBe(200);
            const text = JSON.stringify(res.body.data);
            expect(text).toContain(userIdOf('member'));
            expect(text).not.toContain(userIdOf('outsider'));
            const all = await as('admin', 'get', '/company/employees?limit=50');
            expect(JSON.stringify(all.body.data)).toContain(userIdOf('outsider'));
        });
    });

    // ── PR 6.1 precedence, observed ──────────────────────────────────────────
    describe('Assignment precedence (shadow note)', () => {
        it('logs where explicit READ_ONLY narrows an inherited grant, only in manager-identity shadow', async () => {
            const { ProjectInCharge } = await import('../../src/modules/companyadmin/projects/project.model');
            const { ManagerAssignment } = await import('../../src/modules/manager/models/manager-assignment.model');
            const id = await person('inChargeReadOnly');
            await ProjectInCharge.create({ projectId: oid(projectA), userId: oid(id), addedById: oid(f.actors.admin.userId) } as any);
            await ManagerAssignment.create({
                companyId: f.companyA._id, managerId: oid(id), assignmentType: 'PROJECT_SPECIFIC', projectId: oid(projectA),
                accessLevel: 'READ_ONLY', permissions: [], isActive: true, startDate: new Date(Date.now() - 60_000), assignedBy: oid(f.actors.admin.userId),
            } as any);
            await clearCaches();
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            await TeamAccessService.resolveScope(f.companyId, id);
            const noted = reasons('manager-identity', 'inChargeReadOnly');
            if (others === 'shadow') expect(noted).toContain('ASSIGNMENT_PRECEDENCE_NARROWER');
            else expect(noted).not.toContain('ASSIGNMENT_PRECEDENCE_NARROWER');
        });
    });
}
