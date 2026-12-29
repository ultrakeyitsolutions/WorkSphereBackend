/**
 * Unified calendar: working days, holidays, shifts and leave per role, filters, shift change
 * requests, event visibility and past-event protection. Real Express app, isolated in-memory
 * MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const key = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
/** The next date (at least `from` days ahead) falling on an ISO weekday (1 = Monday). */
const next = (isoDay: number, from = 7) => {
    for (let i = from; ; i++) if (((new Date(`${key(i)}T00:00:00Z`).getUTCDay() + 6) % 7) + 1 === isoDay) return key(i);
};

describe('workforce calendar', () => {
    let f: AccessFixture;
    let general = '';
    let night = '';
    let superToken = '';
    const monday = next(1);
    const tuesday = new Date(Date.parse(`${monday}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const sunday = new Date(Date.parse(`${monday}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
    const oid = (id: string) => new Types.ObjectId(id);
    const id = (a: ActorName) => f.actors[a].userId;
    const feed = async (actor: ActorName, start: string, end = start, extra = '') => {
        const res = await f.as(actor, 'get', `/company/calendar/workforce?startDate=${start}&endDate=${end}${extra}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const peopleOn = (day: any) => day.shifts.flatMap((s: any) => s.people.map((p: any) => p.id)).sort();

    beforeAll(async () => {
        f = await createAccessFixture();
        const { Shift } = await import('../src/modules/shifts/shift.model');
        const { EmployeeShiftAssignment } = await import('../src/modules/shifts/employee-shift-assignment.model');
        const { default: Holiday } = await import('../src/modules/attendance/holiday.model') as any;
        const { LeaveRequest } = await import('../src/modules/attendance/leave.model');
        const { ShiftChangeRequest } = await import('../src/modules/shifts/shift-change-request.model');
        await ShiftChangeRequest.createIndexes();
        const base = { companyId: f.companyA._id, isActive: true, createdBy: oid(id('admin')) };
        general = String((await Shift.create({ ...base, name: 'General', code: 'GEN', startTime: '09:00', endTime: '18:00', isDefault: true, workingDays: [1, 2, 3, 4, 5] } as any))._id);
        night = String((await Shift.create({ ...base, name: 'Night', code: 'NGT', startTime: '22:00', endTime: '06:00', crossesMidnight: true, workingDays: [1, 2, 3, 4, 5, 6, 7] } as any))._id);
        await EmployeeShiftAssignment.create({ companyId: f.companyA._id, employeeId: oid(id('member')), shiftId: oid(night), effectiveFrom: new Date(`${monday}T00:00:00.000Z`), effectiveTo: null, status: 'ACTIVE', assignedBy: oid(id('admin')) } as any);
        const HolidayModel = Holiday ?? (await import('../src/modules/attendance/holiday.model') as any).Holiday;
        await HolidayModel.create({ companyId: f.companyA._id, name: 'Founders Day', date: tuesday, type: 'COMPANY', createdBy: oid(id('admin')) });
        await LeaveRequest.create({ companyId: f.companyA._id, employeeId: oid(id('outsider')), leaveType: 'CASUAL', durationType: 'FULL_DAY', startDate: monday, endDate: monday, totalDays: 1, reason: 'Trip', status: 'APPROVED' } as any);
        const superUser: any = await f.models.User.create({ name: 'Root', email: 'root@access.example', password: 'x'.repeat(20), role: (await f.models.Role.findOne({ name: 'SUPER_ADMIN' }))!._id } as any);
        const { generateAccessToken } = await import('../src/utils/tokens');
        superToken = generateAccessToken({ userId: String(superUser._id), email: superUser.email, role: 'SUPER_ADMIN' } as any);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    it('marks working days, holidays and weekly offs from the company rules', async () => {
        const data = await feed('admin', monday, sunday);
        const kinds = Object.fromEntries(data.days.map((d: any) => [d.date, d.kind]));
        expect(kinds[monday]).toBe('working');
        expect(kinds[tuesday]).toBe('holiday');
        expect(kinds[sunday]).toBe('weekly_off');
        expect(data.days[1].holiday.name).toBe('Founders Day');
        expect(data.permissions).toMatchObject({ scope: 'company', canManageShifts: true, canManageHolidays: true });
    });

    it('shows an admin everyone, with leave and the night shift', async () => {
        const [day] = (await feed('admin', monday)).days;
        const people = peopleOn(day);
        expect(people).toContain(id('member'));
        expect(people).toContain(id('teamLead'));
        expect(people).not.toContain(id('client'));
        expect(people).not.toContain(id('outsider'));
        expect(day.leaves.map((l: any) => l.person.id)).toEqual([id('outsider')]);
        expect(day.shifts.find((s: any) => s.shiftId === night).people.map((p: any) => p.id)).toEqual([id('member')]);
    });

    it('shows a member only themselves, whoever they ask for', async () => {
        const [day] = (await feed('member', monday)).days;
        expect(peopleOn(day)).toEqual([id('member')]);
        expect(day.leaveCount).toBe(0);
        const [other] = (await feed('member', monday, monday, `&employeeIds=${id('teamLead')}`)).days;
        expect(peopleOn(other)).toEqual([]);
        // Their own pattern: the night shift works on Sunday.
        expect((await feed('member', sunday)).days[0].kind).toBe('working');
        const options = await f.as('member', 'get', '/company/calendar/workforce/options');
        expect(options.body.data).toMatchObject({ people: [], teams: [], managers: [] });
    });

    it('combines filters', async () => {
        expect(peopleOn((await feed('admin', monday, monday, '&periods=night')).days[0])).toEqual([id('member')]);
        expect(peopleOn((await feed('admin', monday, monday, `&periods=night&employeeIds=${id('teamLead')}`)).days[0])).toEqual([]);
        expect(peopleOn((await feed('admin', monday, monday, `&teamIds=${f.teamId}`)).days[0])).toEqual([id('teamLead')]);
        const onLeave = (await feed('admin', monday, monday, '&statuses=on_leave')).days[0];
        expect([onLeave.leaveCount, onLeave.shifts.length, onLeave.offCount]).toEqual([1, 0, 0]);
        const bad = await f.as('admin', 'get', '/company/calendar/workforce?startDate=x&endDate=y');
        expect(bad.status).toBe(400);
        expect((await f.as('admin', 'get', `/company/calendar/workforce?startDate=${key(0)}&endDate=${key(200)}`)).status).toBe(400);
    });

    it('keeps shift requests and shift pages behind the Shifts module', async () => {
        expect((await feed('member', monday)).permissions.canRequestShiftChange).toBe(false);
        expect((await f.as('member', 'get', '/company/shift-requests')).status).toBe(403);
        await f.models.CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.shifts': true } });
        expect((await feed('member', monday)).permissions.canRequestShiftChange).toBe(true);
    });

    it('closes the shift reads to other members but keeps their own', async () => {
        expect((await f.as('member', 'get', `/company/shift-assignments/employees/${id('teamLead')}/current`)).status).toBe(403);
        expect((await f.as('member', 'get', '/company/shift-assignments/employees/me/current')).status).toBe(200);
        expect((await f.as('member', 'get', `/company/shift-assignments/employees/${id('member')}/current`)).status).toBe(200);
        expect((await f.as('admin', 'get', `/company/shift-assignments/employees/${id('teamLead')}/current`)).status).toBe(200);
        const list = await f.as('outsider', 'get', '/company/shift-assignments');
        expect(list.status, JSON.stringify(list.body)).toBe(200);
        expect(JSON.stringify(list.body)).not.toContain(id('member'));
    });

    it('runs a shift change from request to approval', async () => {
        const { NotificationEventBus } = await import('../src/modules/notifications/notification.event-bus');
        const sent: any[] = [];
        const listen = (n: any) => { if (String(n.type).startsWith('SHIFT_CHANGE_')) sent.push(n); };
        NotificationEventBus.getInstance().on('*', listen);
        const body = { shiftId: night, fromDate: monday, toDate: monday, reason: 'Covering for a colleague' };
        expect((await f.as('teamLead', 'post', '/company/shift-requests', { ...body, fromDate: key(-3) })).status).toBe(400);
        const made = await f.as('teamLead', 'post', '/company/shift-requests', body);
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        expect((await f.as('teamLead', 'post', '/company/shift-requests', body)).status).toBe(409);
        const requestId = made.body.data._id;
        expect((await f.as('member', 'get', '/company/shift-requests')).body.data).toHaveLength(0);
        expect((await f.as('admin', 'get', '/company/shift-requests?status=PENDING')).body.data).toHaveLength(1);
        expect((await f.as('teamLead', 'patch', `/company/shift-requests/${requestId}/approve`, {})).status).toBe(403);
        expect((await f.as('member', 'delete', `/company/shift-requests/${requestId}`)).status).toBe(404);
        const ok = await f.as('admin', 'patch', `/company/shift-requests/${requestId}/approve`, {});
        expect(ok.status, JSON.stringify(ok.body)).toBe(200);
        const [day] = (await feed('teamLead', monday)).days;
        expect(day.shifts[0].shiftId).toBe(night);
        expect((await f.as('admin', 'patch', `/company/shift-requests/${requestId}/reject`, {})).status).toBe(404);
        await vi.waitFor(() => expect(sent.map((n) => n.type)).toEqual(['SHIFT_CHANGE_REQUESTED', 'SHIFT_CHANGE_APPROVED']));
        NotificationEventBus.getInstance().off('*', listen);
        expect(sent[0].recipientIds).toEqual([id('admin')]);
        expect(sent[0].actionUrl).toBe('/companyadmin/pages/shifts?tab=requests');
        expect(sent[1].recipientIds).toEqual([id('teamLead')]);
    });

    it('shows people only the events they are part of and freezes finished ones', async () => {
        const { CalendarEvent } = await import('../src/modules/calendar/calendar-event.model');
        const make = (title: string, startOffset: number, who: ActorName) => CalendarEvent.create({
            companyId: f.companyA._id, title, startTime: new Date(Date.now() + startOffset), endTime: new Date(Date.now() + startOffset + 3_600_000),
            organizer: { userId: oid(id('admin')), name: 'Admin', email: 'a@access.example' },
            participants: [{ userId: oid(id(who)), name: who, email: `${who}@access.example` }], createdBy: oid(id('admin')),
        } as any);
        const old = await make('Finished', -86_400_000, 'member');
        await make('Private sync', 86_400_000, 'teamLead');
        const titles = async (a: ActorName, q = '') => {
            const res = await f.as(a, 'get', `/company/calendar/events${q}`);
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            return (res.body.data.events ?? res.body.data).map((e: any) => e.title).sort();
        };
        expect(await titles('member')).toEqual(['Finished']);
        expect(await titles('member', '?search=sync')).toEqual([]);
        expect(await titles('admin')).toEqual(['Finished', 'Private sync']);
        const res = await f.as('admin', 'put', `/company/calendar/events/${old._id}`, { title: 'Changed' });
        const patched = res.status === 404 ? await f.as('admin', 'patch', `/company/calendar/events/${old._id}`, { title: 'Changed' }) : res;
        expect(patched.status, JSON.stringify(patched.body)).toBe(400);
    });

    it('lets a super admin read any company calendar, and nobody else', async () => {
        const call = (token: string, path: string) => request(f.app).get(`/api/super-admin/companies/${f.companyId}/calendar${path}`).set('Authorization', `Bearer ${token}`);
        const path = `/workforce?startDate=${monday}&endDate=${monday}`;
        const res = await call(superToken, path);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.data.peopleCount).toBeGreaterThan(3);
        expect((await call(superToken, '/options')).status).toBe(200);
        expect((await call(f.actors.admin.token, path)).status).toBe(403);
    });
});
