/**
 * Breaks: start / resume, one active break at a time, check-out during a break, worked-time maths,
 * task timer, timesheet, live monitoring, policy, history, report, corrections and who may do what.
 * Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const MIN = 60_000;
const oid = (id: string) => new Types.ObjectId(id);

describe('break management', () => {
    let f: AccessFixture;
    let superToken = '';
    let Attendance: any, AttendanceEvent: any, TimeTracking: any, AuditLog: any, Presence: any, CompanySettings: any;
    const id = (a: ActorName) => f.actors[a].userId;
    const start = (a: ActorName, body: object = { type: 'LUNCH' }) => f.as(a, 'post', '/attendance/break/start', body);
    const end = (a: ActorName) => f.as(a, 'post', '/attendance/break/end', {});
    const checkOut = (a: ActorName, body: object = {}) => f.as(a, 'post', '/attendance/check-out', body);
    const status = async (a: ActorName) => (await f.as(a, 'get', '/attendance/status')).body.data;
    const record = (a: ActorName) => Attendance.findOne({ employeeId: oid(id(a)) }).sort({ date: -1 }).lean();
    const events = (a: ActorName, type: string) => AttendanceEvent.find({ employeeId: oid(id(a)), type }).sort({ timestamp: 1 }).lean();
    /** Moves everything recorded so far into the past, as if `minutes` had gone by. */
    const pass = async (a: ActorName, minutes: number) => {
        const by = minutes * MIN;
        const att: any = await record(a);
        const $set: any = { 'actual.firstCheckIn': new Date(att.actual.firstCheckIn.getTime() - by) };
        if (att.activeBreak) $set['activeBreak.startedAt'] = new Date(att.activeBreak.startedAt.getTime() - by);
        await Attendance.updateOne({ _id: att._id }, { $set });
        for (const e of await AttendanceEvent.find({ attendanceId: att._id }).lean()) {
            await AttendanceEvent.updateOne({ _id: e._id }, { $set: { timestamp: new Date(e.timestamp.getTime() - by) } });
        }
        for (const s of await TimeTracking.find({ userId: oid(id(a)) })) {
            s.startedAt = new Date(s.startedAt.getTime() - by);
            for (const i of s.intervals) {
                i.startedAt = new Date(i.startedAt.getTime() - by);
                if (i.endedAt) i.endedAt = new Date(i.endedAt.getTime() - by);
            }
            s.markModified('intervals');
            await s.save();
        }
    };
    const policy = (over: any = {}, lunch: any = {}) => ({
        enabled: true, dailyLimitMinutes: null,
        types: ['LUNCH', 'TEA', 'PERSONAL', 'OTHER'].map((type) => ({ type, enabled: true, limitMinutes: 60, paid: false, ...(type === 'LUNCH' ? lunch : {}) })),
        ...over,
    });
    const today = async () => (await status('member')).date as string;

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ Attendance } = await import('../src/modules/attendance/attendance.model'));
        ({ AttendanceEvent } = await import('../src/modules/attendance/attendance-event.model'));
        ({ TimeTracking } = await import('../src/modules/task-tracking/time-tracking.model'));
        ({ CompanySettings } = await import('../src/modules/companyadmin/settings/company-settings.model'));
        ({ EmployeePresenceService: Presence } = await import('../src/modules/companyadmin/live-monitoring/services/employee-presence.service'));
        AuditLog = (await import('../src/modules/audit-logs/audit-log.model') as any).AuditLog;
        const { TaskExplanationRatingService } = await import('../src/modules/task-explanation-rating/task-explanation-rating.service');
        vi.spyOn(TaskExplanationRatingService, 'hasUserRatedTask').mockResolvedValue(true as any);
        const superUser: any = await f.models.User.create({ name: 'Root', email: 'root@access.example', password: 'x'.repeat(20), role: (await f.models.Role.findOne({ name: 'SUPER_ADMIN' }))!._id } as any);
        const { generateAccessToken } = await import('../src/utils/tokens');
        superToken = generateAccessToken({ userId: String(superUser._id), email: superUser.email, role: 'SUPER_ADMIN' } as any);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => {
        await Promise.all([Attendance.deleteMany({}), AttendanceEvent.deleteMany({}), TimeTracking.deleteMany({})]);
        await CompanySettings.updateMany({}, { $unset: { 'attendancePolicies.breaks': 1 } });
        await f.as('member', 'post', '/attendance/check-in', {});
    });

    it('needs a check-in first', async () => {
        const res = await start('teamLead');
        expect(res.status).toBe(409);
        expect(res.body.errors.code).toBe('CHECK_IN_REQUIRED');
    });

    it('starts a break with a kind and reason, stays checked in, and uses the server clock', async () => {
        await pass('member', 120);
        const before = Date.now();
        const res = await start('member', { type: 'TEA', reason: 'Chai', timestamp: '2020-01-01T00:00:00Z' });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const s = await status('member');
        expect(s.isCheckedIn).toBe(true);
        expect(s.breaks.active).toMatchObject({ type: 'TEA', reason: 'Chai', limitMinutes: 60, paid: false });
        expect(new Date(s.breaks.active.startedAt).getTime()).toBeGreaterThanOrEqual(before);
        expect(new Date(s.serverTime).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('counts several breaks and keeps worked time and break time apart', async () => {
        await pass('member', 60);
        await start('member'); await pass('member', 30); await end('member');
        await pass('member', 60);
        await start('member', { type: 'TEA' }); await pass('member', 10);
        const during = await status('member');
        expect(during.breaks.count).toBe(2);
        expect(Math.round(during.breaks.totalSeconds / 60)).toBe(40);
        expect(Math.round(during.breaks.workedSeconds / 60)).toBe(120);
        await end('member');
        await pass('member', 20);
        expect((await checkOut('member')).status).toBe(200);
        const att: any = await record('member');
        // 60 + 30 + 60 + 10 + 20 = 180 minutes at work, 40 of them on break
        expect(att.actual.workedMinutes).toBe(140);
    });

    it('allows one active break, also when several devices start one together', async () => {
        const results = await Promise.all(['LUNCH', 'TEA', 'PERSONAL', 'OTHER'].map((type) => start('member', { type })));
        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
        expect(results.filter((r) => r.status === 409)).toHaveLength(3);
        expect(await events('member', 'BREAK_START')).toHaveLength(1);
    });

    it('answers a retried start or resume without recording it twice', async () => {
        expect((await start('member')).status).toBe(200);
        expect((await start('member')).status).toBe(200);
        const ends = await Promise.all(Array.from({ length: 8 }, () => end('member')));
        expect(ends.every((r) => r.status === 200)).toBe(true);
        expect(await events('member', 'BREAK_START')).toHaveLength(1);
        expect(await events('member', 'BREAK_END')).toHaveLength(1);
        await pass('member', 5);
        const late = await end('member');
        expect(late.status).toBe(409);
        expect(late.body.errors.code).toBe('NO_ACTIVE_BREAK');
    });

    it('refuses check-out during a break until it is confirmed, then ends the break', async () => {
        await pass('member', 60);
        await start('member'); await pass('member', 15);
        const refused = await checkOut('member');
        expect(refused.status).toBe(409);
        expect(refused.body.errors.code).toBe('BREAK_ACTIVE');
        expect((await status('member')).isCheckedIn).toBe(true);
        expect((await checkOut('member', { endBreak: true })).status).toBe(200);
        const att: any = await record('member');
        expect(att.activeBreak).toBeNull();
        expect(att.actual.workedMinutes).toBe(60);
        const [closed] = await events('member', 'BREAK_END');
        expect(closed.metadata.closedBy).toBe('CHECK_OUT');
        expect((await start('member')).status).toBe(409);
    });

    it('leaves a day without breaks exactly as before', async () => {
        await pass('member', 90);
        await checkOut('member');
        expect((await record('member') as any).actual.workedMinutes).toBe(90);
    });

    describe('task timer and timesheet', () => {
        let taskId = '';
        const timer = (action: string, body: object = { taskId }) => f.as('member', 'post', `/company/task-tracking/${action}`, body);
        const session = () => TimeTracking.findOne({ userId: oid(id('member')) }).lean();
        beforeEach(async () => { taskId = await f.createTask(await f.createProject(), id('member')); });

        it('pauses the running timer and starts it again on resume', async () => {
            const started = await timer('start');
            expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
            await pass('member', 30);
            await start('member');
            expect((await session() as any).state).toBe('PAUSED');
            const blocked = await timer('resume');
            expect(blocked.status).toBe(409);
            expect(blocked.body.errors.code).toBe('BREAK_ACTIVE');
            await pass('member', 20);
            await end('member');
            const s: any = await session();
            expect(s.state).toBe('TRACKING');
            expect(Math.round(s.workedSeconds / 60)).toBe(30);
        });

        it('does not touch a timer that was already paused, and starts none during a break', async () => {
            await start('member');
            expect((await timer('start')).status).toBe(409);
            await end('member');
            await timer('start');
            await timer('pause');
            await start('member'); await pass('member', 1); await end('member');
            expect((await session() as any).state).toBe('PAUSED');
        });

        it('shows breaks once in the timesheet, outside working time', async () => {
            await timer('start');
            await pass('member', 60);
            await start('member'); await pass('member', 30); await end('member');
            await pass('member', 30);
            await timer('pause');
            await checkOut('member');
            const date = (await record('member') as any).date;
            // Keep the whole made-up day inside its own calendar date, whatever time the test runs.
            const { TimesheetCalculatorService } = await import('../src/modules/timesheet/timesheet-calculator.service');
            const { BreakService } = await import('../src/modules/attendance/breaks/break.service');
            const att: any = await record('member');
            const window = { date, start: new Date(att.actual.firstCheckIn.getTime() - MIN), end: new Date(Date.now() + MIN) };
            const day = {
                attendanceId: String(att._id), checkIn: att.actual.firstCheckIn, checkOut: att.actual.lastCheckOut,
                workedMinutes: att.actual.workedMinutes, scheduledMinutes: 480, breaks: (await BreakService.breaksOf([att._id])).get(String(att._id)),
            };
            const m = TimesheetCalculatorService.calculateDayMetrics(day, [await session() as any], window);
            expect(m.totalWorkHours).toBe(1.5);
            expect(m.breakHours).toBe(0.5);
            expect(m.productionHours).toBe(1.5);
            expect(m.idleHours).toBe(0);
            const kinds = TimesheetCalculatorService.buildTimeline(day, []).map((e) => e.kind);
            expect(kinds).toEqual(['CHECK_IN', 'BREAK_START', 'BREAK_END', 'CHECK_OUT']);
            const res = await f.as('member', 'get', `/company/timesheets?startDate=${date}&endDate=${date}`);
            expect(res.status, JSON.stringify(res.body)).toBe(200);
        });
    });

    it('updates live monitoring at once: kind, start and duration, then back to work', async () => {
        const live = async () => (await Presence.resolveCompanyEmployeesPresence(f.companyId)).find((p: any) => p.employeeId === id('member'));
        expect((await live()).workStatus).toBe('IDLE');
        await start('member');
        expect(await live()).toMatchObject({ workStatus: 'ON_BREAK', breakType: 'LUNCH', breakLimitMinutes: 60, isCheckedIn: true });
        await end('member');
        expect(await live()).toMatchObject({ workStatus: 'IDLE', breakType: null, breakStartedAt: null });
        await checkOut('member');
        Presence.invalidate(f.companyId);
        expect((await live()).workStatus).toBe('CHECKED_OUT');
    });

    describe('policy', () => {
        it('is changed by admins only, applies to new breaks and is audited', async () => {
            expect((await f.as('member', 'put', '/company/attendance/breaks/policy', policy())).status).toBe(403);
            expect((await f.as('roleManager', 'put', '/company/attendance/breaks/policy', policy())).status).toBe(403);
            expect((await f.as('admin', 'put', '/company/attendance/breaks/policy', policy({ types: [] }))).status).toBe(422);
            await start('member'); await pass('member', 5); await end('member');

            const saved = await f.as('admin', 'put', '/company/attendance/breaks/policy', policy({ dailyLimitMinutes: 90 }, { limitMinutes: 45, paid: true }));
            expect(saved.status, JSON.stringify(saved.body)).toBe(200);
            const seen = (await f.as('member', 'get', '/company/attendance/breaks/policy')).body.data;
            expect(seen.dailyLimitMinutes).toBe(90);
            expect(seen.types[0]).toEqual({ type: 'LUNCH', enabled: true, limitMinutes: 45, paid: true });

            await start('member');
            const [first, second] = await events('member', 'BREAK_START');
            expect(first.metadata).toMatchObject({ paid: false, limitMinutes: 60 });
            expect(second.metadata).toMatchObject({ paid: true, limitMinutes: 45 });
            await vi.waitFor(async () => expect(await AuditLog.countDocuments({ action: 'BREAK_POLICY_UPDATED' })).toBe(1));
        });

        it('can turn a kind of break off, without trapping someone on one', async () => {
            await start('member');
            await f.as('admin', 'put', '/company/attendance/breaks/policy', policy({}, { enabled: false }));
            await pass('member', 1);
            expect((await end('member')).status).toBe(200);
            expect((await start('member')).status).toBe(403);
            expect((await start('member', { type: 'TEA' })).status).toBe(200);
        });
    });

    describe('history, report and corrections', () => {
        const list = async (actor: ActorName, extra = '', path = '') => {
            const d = await today();
            return f.as(actor, 'get', `/company/attendance/breaks${path}?startDate=${d}&endDate=${d}${extra}`);
        };
        beforeEach(async () => {
            await f.as('admin', 'put', '/company/attendance/breaks/policy', policy({}, { limitMinutes: 20, paid: true }));
            await pass('member', 60);
            await start('member', { type: 'LUNCH', reason: 'Canteen' }); await pass('member', 30); await end('member');
            await pass('member', 30);
            await start('member', { type: 'TEA' }); await pass('member', 10); await end('member');
        });

        it('shows admins everyone, managers their team and employees themselves', async () => {
            const admin = (await list('admin')).body.data;
            expect(admin.totals).toMatchObject({ breaks: 2, people: 1, minutes: 40, paidMinutes: 30, overLimit: 1 });
            expect(admin.canAdjust).toBe(true);
            expect(admin.rows.map((r: any) => r.type)).toEqual(['TEA', 'LUNCH']);
            expect(admin.rows[1]).toMatchObject({ reason: 'Canteen', isOverLimit: true, status: 'finished', person: { id: id('member') } });
            expect((await list('member')).body.data).toMatchObject({ canAdjust: false, totals: { breaks: 2 } });
            expect((await list('outsider')).body.data.rows).toEqual([]);
            expect((await list('outsider', `&employeeIds=${id('member')}`)).body.data.rows).toEqual([]);
        });

        it('filters by employee, team and kind', async () => {
            expect((await list('admin', `&employeeIds=${id('teamLead')}`)).body.data.rows).toEqual([]);
            expect((await list('admin', `&teamIds=${f.teamId}`)).body.data.rows).toEqual([]); // the member is not in this team
            expect((await list('admin', '&types=TEA')).body.data.totals.breaks).toBe(1);
            expect((await list('admin', '&types=NAP')).status).toBe(400);
        });

        it('reports working hours against break hours', async () => {
            await pass('member', 20);
            await checkOut('member');
            const { rows, totals } = (await list('admin', '', '/report')).body.data;
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                workedMinutes: 110, breakMinutes: 40, paidBreakMinutes: 30, unpaidBreakMinutes: 10, payableMinutes: 140, breakCount: 2, longBreaks: 1,
            });
            expect(totals.workedMinutes).toBe(110);
        });

        it('lets an admin correct a break: recalculated, audited, no overlaps', async () => {
            await pass('member', 20);
            await checkOut('member');
            const [lunch, tea] = await events('member', 'BREAK_START');
            const fix = (actor: ActorName, body: object) => f.as(actor, 'patch', `/company/attendance/breaks/${lunch._id}`, body);
            const at = (minutes: number) => new Date(lunch.timestamp.getTime() + minutes * MIN).toISOString();

            expect((await fix('member', { endedAt: at(10), reason: 'mine' })).status).toBe(403);
            expect((await fix('admin', { endedAt: at(10) })).status).toBe(422);
            expect((await fix('admin', { endedAt: at(-5), reason: 'wrong way' })).status).toBe(400);
            expect((await fix('admin', { startedAt: at(-600), reason: 'before work' })).status).toBe(400);
            expect((await fix('admin', { endedAt: new Date(tea.timestamp.getTime() + MIN).toISOString(), reason: 'overlap' })).status).toBe(409);

            const ok = await fix('admin', { endedAt: at(10), reason: 'Forgot to resume' });
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            expect((await record('member') as any).actual.workedMinutes).toBe(130);
            const row = (await list('admin')).body.data.rows.find((r: any) => r.id === String(lunch._id));
            expect(Math.round(row.seconds / 60)).toBe(10);
            expect(row.adjustments).toHaveLength(1);
            expect(row.adjustments[0].reason).toBe('Forgot to resume');
            await vi.waitFor(async () => expect(await AuditLog.countDocuments({ action: 'BREAK_ADJUSTED' })).toBe(1));
        });

        it('lets an admin end a break that is still running', async () => {
            await start('member', { type: 'OTHER' }); await pass('member', 10);
            const open = (await events('member', 'BREAK_START')).at(-1);
            const res = await f.as('admin', 'patch', `/company/attendance/breaks/${open._id}`, {
                endedAt: new Date(open.timestamp.getTime() + 5 * MIN).toISOString(), reason: 'Back at the desk',
            });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const s = await status('member');
            expect(s.breaks.active).toBeNull();
            expect(s.isCheckedIn).toBe(true);
        });

        it('keeps breaks out of the worked time when an attendance correction is approved', async () => {
            const att: any = await record('member');
            const out = new Date(att.actual.firstCheckIn.getTime() + 130 * MIN);
            const asked = await f.as('member', 'post', '/attendance/adjustments', { attendanceId: String(att._id), date: att.date, lastCheckOut: out.toISOString(), reason: 'Forgot to check out' });
            expect(asked.status, JSON.stringify(asked.body)).toBeLessThan(300);
            await f.as('admin', 'patch', `/company/attendance/admin/adjustments/${(asked.body.data.adjustment ?? asked.body.data)._id}/approve`, {});
            expect((await record('member') as any).actual.workedMinutes).toBe(90);
        });

        it('keeps companies apart', async () => {
            const { user, company } = { user: f.actors.otherAdmin, company: f.companyB };
            const token = f.tokenFor({ _id: user.userId, email: user.email }, 'COMPANY_ADMIN', company);
            const d = await today();
            const res = await f.send(token, 'get', `/company/attendance/breaks?startDate=${d}&endDate=${d}&employeeIds=${id('member')}`);
            expect(res.body.data?.rows ?? []).toEqual([]);
            const [lunch] = await events('member', 'BREAK_START');
            const patched = await f.send(token, 'patch', `/company/attendance/breaks/${lunch._id}`, { type: 'TEA', reason: 'other company' });
            expect(patched.status).toBe(404);
        });

        it('gives super admins the history, report and policy of any company', async () => {
            const d = await today();
            const call = (method: 'get' | 'put', path: string, token = superToken) =>
                (request(f.app) as any)[method](`/api/super-admin/companies/${f.companyId}/breaks${path}`).set('Authorization', `Bearer ${token}`);
            const history = await call('get', `?startDate=${d}&endDate=${d}`);
            expect(history.status, JSON.stringify(history.body)).toBe(200);
            expect(history.body.data).toMatchObject({ canAdjust: false, totals: { breaks: 2 } });
            expect((await call('get', `/report?startDate=${d}&endDate=${d}`)).body.data.rows).toHaveLength(1);
            expect((await call('put', '/policy').send(policy({ dailyLimitMinutes: 120 }))).body.data.dailyLimitMinutes).toBe(120);
            expect((await call('get', '/policy', f.actors.admin.token)).status).toBe(403);
        });
    });
});
