/**
 * Timesheet filters: every view (table, trend, comparison, time by project) answers for the chosen
 * employee and project. Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const HOUR = 3_600_000;

describe('timesheet filters', () => {
    let f: AccessFixture;
    const [web, app] = [new Types.ObjectId(), new Types.ObjectId()];
    const key = (daysAgo: number) => new Date(Date.now() - daysAgo * 24 * HOUR).toISOString().slice(0, 10);
    const id = (a: ActorName) => f.actors[a].userId;
    const read = async (path: string, query: string) => {
        const res = await f.as('admin', 'get', `/company/timesheets${path}?${query}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const range = () => `startDate=${key(6)}&endDate=${key(1)}`;
    const periods = () => `currentStart=${key(6)}&currentEnd=${key(1)}&previousStart=${key(12)}&previousEnd=${key(7)}`;
    const worked = (rows: any[]) => { const m = rows.find((r) => r.metric === 'productionHours'); return [m.currentValue, m.previousValue]; };

    beforeAll(async () => {
        f = await createAccessFixture();
        const { TimeTracking } = await import('../src/modules/task-tracking/time-tracking.model');
        const { Project } = await import('../src/modules/companyadmin/projects/project.model');
        const { Company } = await import('../src/modules/super-admin/companies/company.model');
        await Company.updateOne({ _id: f.companyA._id }, { $set: { timezone: 'UTC' } });
        await Project.collection.insertMany([[web, 'Web'], [app, 'App']].map(([_id, name]) => ({ _id, name, companyId: f.companyA._id })) as any);
        const session = (who: ActorName, projectId: Types.ObjectId, daysAgo: number, from: number, hours: number) => {
            const startedAt = new Date(Date.parse(`${key(daysAgo)}T00:00:00Z`) + from * HOUR);
            const endedAt = new Date(startedAt.getTime() + hours * HOUR);
            return { companyId: f.companyA._id, userId: new Types.ObjectId(id(who)), projectId, taskId: new Types.ObjectId(), state: 'COMPLETED', startedAt, endedAt, intervals: [{ type: 'WORK', startedAt, endedAt }] };
        };
        await TimeTracking.collection.insertMany([
            session('member', web, 2, 9, 3), session('member', app, 2, 13, 2),
            session('teamLead', web, 3, 9, 1),
            // Only the team lead worked on Web in the period before
            session('teamLead', web, 8, 9, 4), session('member', app, 8, 9, 6),
        ] as any);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    it('applies the project to the table, the comparison and the project split', async () => {
        const all = await read('', range());
        expect(all.grandTotalProductionHours).toBe(6);
        const table = await read('', `${range()}&projectId=${web}`);
        expect([table.grandTotalWorkHours, table.grandTotalProductionHours]).toEqual([4, 4]);
        expect(worked(await read('/comparison', periods()))).toEqual([6, 10]);
        expect(worked(await read('/comparison', `${periods()}&projectId=${web}`))).toEqual([4, 4]);
        const split = await read('/project-distribution', `${range()}&projectId=${web}`);
        expect(split.map((p: any) => [p.projectName, p.totalHours])).toEqual([['Web', 4]]);
    });

    it('combines the employee with the project', async () => {
        const query = `&employeeId=${id('member')}&projectId=${web}`;
        expect((await read('', range() + query)).grandTotalProductionHours).toBe(3);
        expect(worked(await read('/comparison', periods() + query))).toEqual([3, 0]);
        expect((await read('/project-distribution', range() + query))[0].totalHours).toBe(3);
        const trend = await read('/trend', range() + query);
        expect(trend.reduce((sum: number, d: any) => sum + d.metrics.productionHours, 0)).toBe(3);
    });

    it('includes the admin, who has no membership record, in the default week', async () => {
        const { Attendance } = await import('../src/modules/attendance/attendance.model');
        const at = (hour: number) => new Date(Date.parse(`${key(1)}T00:00:00Z`) + hour * HOUR);
        await Attendance.collection.insertOne({
            companyId: f.companyA._id, employeeId: new Types.ObjectId(id('admin')), date: key(1), status: 'PRESENT',
            actual: { firstCheckIn: at(9), lastCheckOut: at(16), workedMinutes: 420 },
        } as any);
        const week = await read('', `startDate=${key(6)}&endDate=${key(0)}&pageSize=100`);
        expect(week.users.find((u: any) => u.userId === id('admin')).totalWorkHours).toBe(7);
        expect((await read('', `${range()}&employeeId=${id('admin')}`)).grandTotalWorkHours).toBe(7);
        const people = (await read('/people', '')).map((p: any) => p.id);
        expect(people).toContain(id('admin'));
        expect(people).toContain(id('roleManager'));
        expect(people).not.toContain(id('client'));
        expect((await f.as('member', 'get', '/company/timesheets/people')).status).toBe(403);
    });

    it("refuses another company's project", async () => {
        const res = await f.as('admin', 'get', `/company/timesheets/comparison?${periods()}&projectId=${new Types.ObjectId()}`);
        expect(res.status).toBe(404);
    });
});
