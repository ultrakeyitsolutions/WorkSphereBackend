/**
 * The permission audit fixes, through the real app and an isolated database. Run with the rules
 * as they are live (tests/permission-fixes.api.test.ts) and with the full single system on
 * (tests/permission-fixes.combined.test.ts): the answers must be the same.
 */
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessFixture, ActorName, createAccessFixture, Method } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

export const LIVE_RULES = ['manager-permissions'];
export const SINGLE_SYSTEM_RULES = [
    'company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions', 'access-engine',
];

export function permissionFixesSuite(rules: string[], snapshot: 'off' | 'enforce') {
    let f: AccessFixture;
    let revoke: ReturnType<typeof vi.spyOn>;
    let Attendance: any, EscalationCase: any, EscalationEvent: any, Team: any, CompanySettings: any, FeatureAccessService: any;
    const id = (name: ActorName) => f.actors[name].userId;
    const oid = (value: string) => new Types.ObjectId(value);
    const status = async (actor: ActorName, method: Method, path: string, body?: object) => (await f.as(actor, method, path, body)).status;
    const modules = (name: ActorName, overrides: Record<string, string>) =>
        f.as('admin', 'patch', `/company/module-access/employees/${id(name)}`, { overrides });

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = rules.join(',');
        process.env.ACCESS_RULES_SHADOW = '';
        process.env.ACCESS_SNAPSHOT_MODE = snapshot;
        f = await createAccessFixture();
        ({ Attendance } = await import('../../src/modules/attendance/attendance.model'));
        ({ EscalationCase } = await import('../../src/modules/escalation/models/EscalationCase'));
        ({ EscalationEvent } = await import('../../src/modules/escalation/models/EscalationEvent'));
        ({ Team } = await import('../../src/modules/teams/team.model'));
        ({ CompanySettings } = await import('../../src/modules/companyadmin/settings/company-settings.model'));
        ({ FeatureAccessService } = await import('../../src/modules/companyadmin/settings/feature-access.service'));
        const { FeatureRevocationService } = await import('../../src/modules/companyadmin/settings/feature-revocation.service');
        revoke = vi.spyOn(FeatureRevocationService, 'revokeEmployeeModules');
        // Both managers run the team the member is in; nobody runs the outsider.
        await Team.updateOne({ _id: f.teamId }, { $set: { managerIds: [oid(id('roleManager')), oid(id('workspaceManager'))], memberIds: [oid(id('member'))] } });
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { vi.restoreAllMocks(); await f?.stop(); }, 60_000);
    beforeEach(() => revoke.mockClear());

    describe('module access', () => {
        const told = () => revoke.mock.calls.map((call: any[]) => [call[1], call[2]]);

        it('says "revoked" only for what was taken away, and only to that person', async () => {
            expect((await modules('member', { reports: 'ALLOW' })).status).toBe(200);
            expect(told()).toEqual([]);
            expect((await modules('member', { chat: 'DENY', reports: 'ALLOW' })).status).toBe(200);
            expect(told()).toEqual([[[id('member')], ['chat']]]);
        });

        it('applies on the very next request, both ways', async () => {
            await modules('member', { tasks: 'DENY' });
            expect(await status('member', 'get', '/company/task-templates')).toBe(403);
            await modules('member', { tasks: 'INHERIT' });
            expect(await status('member', 'get', '/company/task-templates')).toBe(200);
        });

        it('going back to a company default that is off is a loss as well', async () => {
            await modules('member', { reports: 'ALLOW' });
            revoke.mockClear();
            await modules('member', { reports: 'INHERIT' });
            expect(told()).toEqual([[[id('member')], ['reports']]]);
        });

        it('a company default switched off reaches those who lose it, not a person allowed by name', async () => {
            await modules('teamLead', { calendar: 'ALLOW' });
            revoke.mockClear();
            expect((await f.as('admin', 'patch', '/company/module-access/global', { modules: { calendar: false } })).status).toBe(200);
            const people = revoke.mock.calls.flatMap((call: any[]) => call[1]);
            expect(people).toContain(id('member'));
            expect(people).not.toContain(id('teamLead'));
            expect(people).not.toContain(id('admin'));
            await f.as('admin', 'patch', '/company/module-access/global', { modules: { calendar: true } });
        });
    });

    describe('attendance and leave', () => {
        const paths = ['/company/attendance', '/attendance', '/admin/attendance'];

        it('the Attendance and Leave switches work on every address, each for its own pages', async () => {
            await modules('outsider', { attendance: 'DENY' });
            for (const base of paths) {
                expect(await status('outsider', 'get', `${base}/status`), base).toBe(403);
                expect(await status('outsider', 'post', `${base}/check-in`, {}), base).toBe(403);
                expect(await status('outsider', 'get', `${base}/leaves`), base).toBe(200);
                expect(await status('outsider', 'get', `${base}/holidays`), base).toBe(200);
            }
            await modules('outsider', { attendance: 'INHERIT', leave: 'DENY' });
            for (const base of paths) {
                expect(await status('outsider', 'get', `${base}/leaves`), base).toBe(403);
                expect(await status('outsider', 'get', `${base}/status`), base).toBe(200);
            }
            expect(await status('outsider', 'get', '/company/attendance/comp-offs/mine')).toBe(403);
            await modules('outsider', { leave: 'INHERIT' });
        });

        it('one record: its owner, their manager and admins only', async () => {
            const record = await Attendance.create({ companyId: f.companyA._id, employeeId: oid(id('member')), date: '2026-03-02' });
            const path = `/company/attendance/${record._id}`;
            expect(await status('member', 'get', path)).toBe(200);
            expect(await status('admin', 'get', path)).toBe(200);
            expect(await status('workspaceManager', 'get', path)).toBe(200);
            for (const other of ['outsider', 'teamLead', 'client'] as const) expect(await status(other, 'get', path), other).toBe(403);
            const theirs = await Attendance.create({ companyId: f.companyA._id, employeeId: oid(id('outsider')), date: '2026-03-02' });
            expect(await status('workspaceManager', 'get', `/company/attendance/${theirs._id}`)).toBe(403);
            await f.models.ManagerPermission.updateOne({ managerId: oid(id('workspaceManager')) }, { $pull: { permissions: 'MANAGER_REPORTS_ATTENDANCE_VIEW' } });
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            await TeamAccessService.invalidateScopeCache(f.companyId, id('workspaceManager'));
            expect(await status('workspaceManager', 'get', path)).toBe(403);
        });

        it('correction requests follow the company switch on both addresses', async () => {
            await feature('enableAttendanceAdjustments', false);
            for (const base of ['/company/attendance', '/attendance']) expect(await status('member', 'post', `${base}/adjustments`, {}), base).toBe(403);
            await feature('enableAttendanceAdjustments', true);
        });
    });

    const feature = async (key: string, on: boolean) => {
        await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { [`features.${key}`]: on } }, { upsert: true });
        FeatureAccessService.clearAllCache();
    };

    describe('escalations', () => {
        const newCase = async (employee: ActorName, assigned?: ActorName) => {
            const event = await EscalationEvent.create([{
                companyId: f.companyA._id, employeeId: oid(id(employee)), category: 'LATE_CHECK_IN', sourceModule: 'attendance', sourceId: new Types.ObjectId(),
                eventTimestamp: new Date(), idempotencyKey: String(new Types.ObjectId()),
            }], { validateBeforeSave: false });
            const created = await EscalationCase.create({
                companyId: f.companyA._id, employeeId: oid(id(employee)), eventId: event[0]._id, ruleId: new Types.ObjectId(), category: 'LATE_CHECK_IN',
                escalationLevel: 1, occurrenceCount: 1, cycleStartDate: new Date(), dueAt: new Date(Date.now() + 86_400_000),
                ...(assigned ? { assignedManager: oid(id(assigned)) } : {}),
            });
            return `/escalations/cases/${created._id}`;
        };
        const act = (actor: ActorName, path: string, action = 'acknowledge') =>
            status(actor, 'post', `${path}/${action}`, { resolutionReason: 'Explained and agreed', dismissalReason: 'Recorded by mistake' });

        it('a manager decides cases of their people or assigned to them, not of others or themselves', async () => {
            const mine = await newCase('member');
            const foreign = await newCase('outsider');
            const assigned = await newCase('outsider', 'roleManager');
            const own = await newCase('roleManager', 'roleManager');
            for (const action of ['acknowledge', 'resolve', 'dismiss']) {
                expect(await act('roleManager', mine, action), action).toBe(200);
                expect(await act('roleManager', assigned, action), action).toBe(200);
                expect(await act('roleManager', foreign, action), action).toBe(403);
                expect(await act('roleManager', own, action), action).toBe(403);
                expect(await act('admin', foreign, action), action).toBe(200);
            }
            expect(await status('roleManager', 'get', own)).toBe(200);
            expect(await status('roleManager', 'get', foreign)).toBe(403);
        });

        it('reports cover the manager\'s people only', async () => {
            await newCase('outsider');
            const read = async (actor: ActorName, path: string) => (await f.as(actor, 'get', `/escalations${path}`)).body.data;
            const idsOf = (list: any[]) => new Set(list.map((entry) => String(entry.employeeId?._id ?? entry.employeeId)));
            expect((await read('roleManager', '/dashboard')).summary.totalCases).toBeLessThan((await read('admin', '/dashboard')).summary.totalCases);
            expect(idsOf((await read('roleManager', '/history')).events)).toEqual(new Set([id('member')]));
            expect(idsOf((await read('admin', '/history')).events)).toContain(id('outsider'));
            const assignedToThem = (await read('roleManager', '/reports/LATE_CHECK_IN')).filter((c: any) => String(c.employeeId._id) === id('outsider'));
            expect(assignedToThem.every((c: any) => String(c.assignedManager?._id) === id('roleManager'))).toBe(true);
            expect(await status('roleManager', 'get', `/escalations/employees/${id('outsider')}`)).toBe(403);
            expect(await status('roleManager', 'get', `/escalations/employees/${id('member')}`)).toBe(200);
        });

        it('the company switch closes the whole area', async () => {
            await feature('enableEscalations', false);
            expect(await status('admin', 'get', '/escalations/cases')).toBe(403);
            expect(await status('member', 'get', '/escalations/my-escalations')).toBe(403);
            await feature('enableEscalations', true);
            expect(await status('member', 'get', '/escalations/my-escalations')).toBe(200);
        });
    });

    describe('tasks and people', () => {
        it('only admins change the company task statuses; everyone reads them', async () => {
            const made = await f.as('admin', 'post', '/company/statuses', { name: 'Waiting' });
            expect(made.status).toBe(201);
            const path = `/company/statuses/${made.body.data._id ?? made.body.data.id}`;
            for (const actor of ['member', 'roleManager', 'client'] as const) {
                expect(await status(actor, 'post', '/company/statuses', { name: `By ${actor}` }), actor).toBe(403);
                expect(await status(actor, 'put', path, { name: 'Renamed' }), actor).toBe(403);
                expect(await status(actor, 'delete', path), actor).toBe(403);
                expect(await status(actor, 'get', '/company/statuses'), actor).toBe(200);
            }
            expect(await status('admin', 'put', path, { name: 'Renamed' })).toBe(200);
        });

        it('a task template is changed by its creator or an admin, with the Tasks module', async () => {
            const make = async (name: string) => {
                const made = await f.as('member', 'post', '/company/task-templates', { name });
                expect(made.status, JSON.stringify(made.body)).toBe(201);
                return `/company/task-templates/${made.body.data._id}`;
            };
            const first = await make('Weekly report');
            const second = await make('Monthly report');
            expect(await status('outsider', 'put', first, { name: 'Mine now' })).toBe(403);
            expect(await status('outsider', 'delete', first)).toBe(403);
            expect(await status('member', 'put', first, { name: 'Weekly summary' })).toBe(200);
            expect(await status('member', 'delete', first)).toBe(200);
            expect(await status('member', 'delete', first)).toBe(404);
            expect(await status('admin', 'delete', second)).toBe(200);
            await modules('outsider', { tasks: 'DENY' });
            expect(await status('outsider', 'get', '/company/task-templates')).toBe(403);
            await modules('outsider', { tasks: 'INHERIT' });
        });

        it('searching the whole company is for admins, managers and team leads', async () => {
            const path = '/company/users/search-all?search=member';
            for (const actor of ['admin', 'roleManager', 'invitedManager', 'teamLead'] as const) expect(await status(actor, 'get', path), actor).toBe(200);
            for (const actor of ['member', 'outsider', 'client'] as const) expect(await status(actor, 'get', path), actor).toBe(403);
        });
    });

    describe('one answer', () => {
        it('an admin role works however it is spelled', async () => {
            const { hasRole } = await import('../../src/modules/permissions/effective-permissions');
            expect(hasRole('ADMIN', ['COMPANY_ADMIN', 'Admin'])).toBe(true);
            expect(hasRole('User', ['COMPANY_ADMIN', 'Admin'])).toBe(false);
            expect(hasRole('', [''])).toBe(false);
        });

        it('can() gives the same answer as the endpoint', async () => {
            const { can } = await import('../../src/modules/access-control/can');
            const user = (name: ActorName) => ({ userId: id(name), companyId: f.companyId, role: f.actors[name].role });
            expect(await can(user('teamLead'), 'VIEW', { type: 'COMPANY_DIRECTORY' })).toBe(true);
            expect(await can(user('member'), 'VIEW', { type: 'COMPANY_DIRECTORY' })).toBe(false);
            await expect(can({}, 'VIEW', { type: 'COMPANY_DIRECTORY' })).rejects.toMatchObject({ statusCode: 401 });
        });
    });
}
