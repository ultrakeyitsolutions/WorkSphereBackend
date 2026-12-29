/**
 * Reports through the real Express app (isolated in-memory MongoDB, synthetic people): the page
 * follows Module Access, each report its own View and Download switch, and each person only sees
 * the people and projects they work with.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import ExcelJS from 'exceljs';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Who = keyof AccessFixture['actors'];

describe('reports access', () => {
    let f: AccessFixture;
    let a = '';
    const oid = (id: string) => new Types.ObjectId(id);
    const api = (path: string) => `/organization-permissions/switches${path}`;
    const person = (who: Who) => ({ targetType: 'MEMBER', targetId: f.actors[who].userId });
    const team = () => ({ targetType: 'TEAM', targetId: f.teamId });
    const ok = (res: any) => { expect(res.status, JSON.stringify(res.body)).toBe(200); return res.body.data; };
    const turn = async (target: { targetType: string; targetId: string }, key: string, value: string, kind = 'ACTION') => {
        if (target.targetType === 'MEMBER') return ok(await f.as('admin', 'post', api('/apply'), { ...target, kind, key, value }));
        const preview = ok(await f.as('admin', 'post', api('/preview'), { ...target, kind, key, value }));
        return ok(await f.as('admin', 'post', api('/apply'), { ...target, kind, key, value, confirm: true, companyRevision: preview.companyRevision }));
    };
    const get = (who: Who, path = '') => f.as(who, 'get', `/reports${path}`);
    const list = async (who: Who) => ok(await get(who)) as { reports: any[]; teams: any[]; covers: string };
    const may = async (who: Who, action: 'view' | 'export') => (await list(who)).reports.filter((r) => r[action]).map((r) => r.type);
    const row = async (who: Who, key: string) => ok(await f.as('admin', 'get', `${api('')}?${new URLSearchParams(person(who))}`)).actions.find((r: any) => r.key === key);

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        const rules = await import('../src/modules/access-control/access-rules');
        const rollout = await import('../src/modules/organization/organization-rollout');
        const models = await import('../src/modules/organization/permissions/org-permission.models');
        const { Team } = await import('../src/modules/teams/team.model');
        await Promise.all([models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes()]);
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests('organization-permissions', a, 'enforce');
        // A database seeded before the report switches existed.
        await f.models.Permission.deleteMany({ name: /^REPORT_.+_(VIEW|EXPORT)$/ });
        await Team.updateOne({ _id: oid(f.teamId) }, { $set: { memberIds: [oid(f.actors.member.userId)] } });
        const preview = ok(await f.as('admin', 'post', api('/mode/preview'), { precedence: 'CLOSEST' }));
        ok(await f.as('admin', 'post', api('/mode'), { precedence: 'CLOSEST', confirm: true, companyRevision: preview.companyRevision }));
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    beforeEach(async () => { await turn(person('member'), 'reports', 'ON', 'PAGE'); });

    it('the page needs the Reports module; a Company Admin has every report', async () => {
        await turn(person('member'), 'reports', 'OFF', 'PAGE');
        expect((await get('member')).status).toBe(403);
        expect((await get('member', '/tasks')).status).toBe(403);
        const admin = await list('admin');
        expect(admin.covers).toBe('COMPANY');
        expect(admin.reports).toHaveLength(10);
        expect(admin.reports.every((r) => r.view && r.export)).toBe(true);
        for (const { type } of admin.reports) {
            expect((await get('admin', `/${type}?period=this_month`)).status, type).toBe(200);
            const csv = await get('admin', `/${type}/export?period=this_month`);
            expect([csv.status, String(csv.headers['content-type'])], type).toEqual([200, expect.stringContaining('text/csv')]);
            // Readable words only: no camelCase or snake_case names.
            const names = Object.keys(f.actors);
            const raw = (csv.text.match(/\b[a-z]+[A-Z][A-Za-z]*|\b[a-z]+_[a-z]+/g) ?? []).filter((word: string) => !names.includes(word));
            expect(raw, type).toEqual([]);
            const file = await get('admin', `/${type}/export?period=this_month&format=xlsx`).buffer(true).parse((res, done) => {
                const parts: Buffer[] = [];
                res.on('data', (part: Buffer) => parts.push(part)).on('end', () => done(null, Buffer.concat(parts)));
            });
            expect([file.status, file.headers['content-disposition']], type).toEqual([200, expect.stringMatching(/\.xlsx"$/)]);
            const book = new ExcelJS.Workbook();
            await book.xlsx.load(file.body);
            expect(book.worksheets[0].getCell('A1').value, type).toBe(csv.text.split('\r\n')[0].replace('\uFEFF', ''));
        }
        expect((await get('admin', '/nope')).status).toBe(404);
    });

    it('the history behind the charts adds up to the report totals', async () => {
        const data = async (type: string, period: string) => ok(await get('admin', `/${type}?period=${period}`));
        const sum = (rows: any[], key: string) => rows.reduce((n, r) => n + r[key], 0);
        for (const [period, most] of [['last_7_days', 7], ['last_30_days', 31]] as const) {
            const [tasks, team, deadlines, attendance, activity] = await Promise.all(['tasks', 'team_performance', 'deadlines', 'attendance_timesheet', 'activity'].map((t) => data(t, period)));
            expect(tasks.trend.length).toBeGreaterThan(1);
            expect(tasks.trend.length).toBeLessThanOrEqual(most);
            expect([sum(tasks.trend, 'created'), sum(tasks.trend, 'completed')]).toEqual([tasks.metrics.createdInPeriod, tasks.metrics.completedInPeriod]);
            expect(sum(team.trend, 'completed')).toBe(team.summary.completedInPeriod);
            expect([sum(deadlines.trend, 'onTime'), sum(deadlines.trend, 'late')]).toEqual([deadlines.summary.deliveredOnTime, deadlines.summary.deliveredLate]);
            expect(['present', 'absent', 'leave'].map((k) => sum(attendance.trend, k))).toEqual([attendance.summary.presentDays, attendance.summary.absentDays, attendance.summary.leaveDays]);
            expect(sum(activity.trend, 'count')).toBe(activity.summary.totalActivities);
        }
        const summary = await data('summary', 'last_7_days');
        expect(Object.values(summary.projectHealth as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(summary.executiveSummary.projects);
    });

    it('a member sees no report until one is turned on; view and download are separate', async () => {
        expect(await may('member', 'view')).toEqual([]);
        expect(await may('member', 'export')).toEqual([]);
        expect((await get('member', '/tasks')).status).toBe(403);
        await turn(person('member'), 'REPORT_TASK_MANAGEMENT_VIEW', 'ON');
        await turn(person('member'), 'REPORT_TEAM_PERFORMANCE_EXPORT', 'ON');
        expect(await may('member', 'view')).toEqual(['tasks']);
        expect(await may('member', 'export')).toEqual(['team_performance']);
        expect((await get('member', '/tasks')).status).toBe(200);
        expect((await get('member', '/tasks/export')).status).toBe(403);
        expect((await get('member', '/team_performance')).status).toBe(403);
        expect((await get('member', '/team_performance/export')).status).toBe(200);
        expect((await get('member', '/workload')).status).toBe(403);
        await turn(person('member'), 'REPORT_TASK_MANAGEMENT_VIEW', 'OFF');
        expect((await get('member', '/tasks')).body.message).toMatch(/turned this off/);
    });

    it('a team switch reaches its people, and one person can still be turned off', async () => {
        await turn(team(), 'REPORT_WORKLOAD_DISTRIBUTION_VIEW', 'ON');
        expect(await may('member', 'view')).toContain('workload');
        await turn(person('member'), 'REPORT_WORKLOAD_DISTRIBUTION_VIEW', 'OFF');
        expect(await may('member', 'view')).not.toContain('workload');
    });

    it('a member’s report covers their own teams only, never a confidential project', async () => {
        await turn(person('member'), 'REPORT_EMPLOYEE_PERFORMANCE_VIEW', 'ON');
        await turn(person('member'), 'REPORT_TASK_MANAGEMENT_VIEW', 'ON');
        const page = await list('member');
        expect([page.covers, page.teams.map((t) => t.id)]).toEqual(['OWN_TEAMS', [f.teamId]]);
        const report = await get('member', '/employee_performance?period=this_month');
        const people = (report.body.data.records as any[]).map((r) => String(r.employeeId ?? r.id));
        expect(people.sort()).toEqual([f.actors.member.userId, f.actors.teamLead.userId].sort());
        expect((await get('member', `/employee_performance?employeeId=${f.actors.outsider.userId}`)).status).toBe(403);

        const count = async () => (await get('member', '/tasks')).body.data.metrics.totalTasks as number;
        const before = await count();
        // The lead's task in a project the member takes no part in.
        const task = async (confidential: boolean) => {
            const projectId = await f.createProject({ confidential });
            await f.models.ProjectTeamMember.deleteMany({ projectId: oid(projectId) });
            await f.createTask(projectId, f.actors.teamLead.userId);
            return projectId;
        };
        await task(false);
        expect(await count()).toBe(before + 1);
        const secret = await task(true);
        expect(await count()).toBe(before + 1);
        await f.models.ProjectTeamMember.create({ projectId: oid(secret), userId: oid(f.actors.member.userId), addedById: oid(f.actors.admin.userId) } as any);
        expect(await count()).toBe(before + 2);
    });

    it('a manager keeps what their manager permissions give until a switch says otherwise', async () => {
        const manager: Who = 'workspaceManager';
        await turn(person(manager), 'reports', 'ON', 'PAGE');
        const shown = async () => ok(await f.as(manager, 'get', '/manager/reports')).reports as any[];
        expect((await shown()).every((r) => r.view && r.export)).toBe(true);
        expect((await list(manager)).covers).toBe('MANAGED');
        expect(await row(manager, 'REPORT_TASK_MANAGEMENT_VIEW')).toMatchObject({ value: 'DEFAULT', allowed: true });
        expect(await row('member', 'REPORT_DEADLINE_DELIVERY_VIEW')).toMatchObject({ value: 'DEFAULT', allowed: false });

        await turn(person(manager), 'REPORT_TASK_MANAGEMENT_VIEW', 'OFF');
        await turn(person(manager), 'REPORT_TASK_MANAGEMENT_EXPORT', 'OFF');
        expect((await shown()).filter((r) => !r.view || !r.export).map((r) => r.type)).toEqual(['tasks']);
        for (const path of ['/manager/reports/tasks', '/manager/tasks/reports', '/manager/reports/export?reportType=tasks', '/reports/tasks', '/reports/tasks/export']) {
            expect((await f.as(manager, 'get', path)).status, path).toBe(403);
        }
        expect((await f.as(manager, 'get', '/manager/reports/deadlines')).status).toBe(200);
        expect((await f.as(manager, 'get', '/manager/reports/export?reportType=deadlines')).status).toBe(200);

        // Manager permissions off: only the reports turned on stay.
        await turn(person(manager), 'MANAGER_REPORTS_EXPORT', 'OFF', 'MANAGER');
        expect((await f.as(manager, 'get', '/manager/reports/export?reportType=deadlines')).status).toBe(403);
        await turn(person(manager), 'REPORT_DEADLINE_DELIVERY_EXPORT', 'ON');
        expect((await f.as(manager, 'get', '/manager/reports/export?reportType=deadlines')).status).toBe(200);
        expect((await f.as(manager, 'get', '/manager/reports/export?reportType=workload')).status).toBe(403);
    });
});
