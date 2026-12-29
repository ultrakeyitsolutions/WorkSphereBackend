/**
 * Attendance hub: one row per person with the right name, shift, punches, worked time and status,
 * and corrections that land on the person they were made for.
 * Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const HOUR = 3_600_000;
const oid = (id: string) => new Types.ObjectId(id);

describe('attendance hub', () => {
    let f: AccessFixture;
    let Attendance: any, CompanyMember: any;
    // A Wednesday, a Saturday and a Thursday, all in the past
    const [workday, saturday, holiday] = ['2025-06-11', '2025-06-14', '2025-06-12'];
    const today = () => new Date().toISOString().slice(0, 10);
    const id = (a: ActorName) => f.actors[a].userId;
    const list = async (query: string) => {
        const res = await f.as('admin', 'get', `/company/attendance/admin?limit=100&${query}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const rowOf = async (a: ActorName, date: string) => (await list(`date=${date}`)).employees.find((r: any) => r.employee.id === id(a));
    const at = (date: string, hour: number) => new Date(Date.parse(`${date}T00:00:00Z`) + hour * HOUR);
    const record = (a: ActorName, date: string, over: any) => Attendance.collection.insertOne({
        companyId: f.companyA._id, employeeId: oid(id(a)), date, status: 'PRESENT', shiftId: null, activeBreak: null,
        metrics: { lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0 }, ...over,
    });

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ Attendance } = await import('../src/modules/attendance/attendance.model'));
        CompanyMember = (await import('../src/modules/companyadmin/invitations/company-member.model')).default;
        const { Company } = await import('../src/modules/super-admin/companies/company.model');
        const { Shift } = await import('../src/modules/shifts/shift.model');
        const { EmployeeShiftAssignment } = await import('../src/modules/shifts/employee-shift-assignment.model');
        const { Holiday } = await import('../src/modules/attendance/holiday.model');
        const { LeaveRequest } = await import('../src/modules/attendance/leave.model');
        const companyId = f.companyA._id;
        await Company.updateOne({ _id: companyId }, { $set: { timezone: 'UTC' } });

        const [day, night] = [new Types.ObjectId(), new Types.ObjectId()];
        const shift = (_id: Types.ObjectId, name: string, code: string, startTime: string, endTime: string, isDefault: boolean) => ({
            _id, companyId, name, code, startTime, endTime, isDefault, timezone: 'UTC', isActive: true, crossesMidnight: endTime < startTime, workingDays: [1, 2, 3, 4, 5], createdAt: new Date(),
        });
        await Shift.collection.insertMany([shift(day, 'Day', 'DAY', '09:00', '18:00', true), shift(night, 'Night', 'NGT', '22:00', '06:00', false)] as any);
        await EmployeeShiftAssignment.collection.insertOne({
            companyId, employeeId: oid(id('teamLead')), shiftId: night, status: 'ACTIVE', effectiveFrom: new Date('2025-01-01T00:00:00Z'), effectiveTo: null, createdAt: new Date(),
        } as any);
        await Holiday.collection.insertOne({ companyId, name: 'Founders Day', date: holiday, type: 'PUBLIC', status: 'PUBLISHED' } as any);
        await LeaveRequest.collection.insertOne({
            companyId, employeeId: oid(id('roleManager')), leaveType: 'CASUAL', durationType: 'FULL_DAY', status: 'APPROVED', startDate: workday, endDate: workday,
        } as any);

        const designation = new Types.ObjectId();
        await CompanyMember.db.collection('designations').insertOne({ _id: designation, companyId, name: 'Designer', isActive: true });
        await CompanyMember.updateOne({ userId: oid(id('member')) }, { $set: { designationId: designation } });
        // Left over from a deleted account: used to show as "Unknown"
        await CompanyMember.create({ companyId, userId: new Types.ObjectId(), memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: designation } as any);

        await record('member', workday, {
            shiftId: day, scheduled: { shiftName: 'Day', shiftCode: 'DAY', startTime: at(workday, 9), endTime: at(workday, 18) },
            actual: { firstCheckIn: at(workday, 9.5), lastCheckOut: at(workday, 18), workedMinutes: 450 }, metrics: { lateMinutes: 20, earlyLeaveMinutes: 0, overtimeMinutes: 0 },
        });
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    it('names everyone, with their designation, and leaves out deleted accounts and clients', async () => {
        const { employees, pagination } = await list(`date=${workday}`);
        expect(employees.map((r: any) => r.employee.name)).not.toContain('Unknown');
        const ids = employees.map((r: any) => r.employee.id);
        expect(ids).toEqual(expect.arrayContaining([id('admin'), id('member')]));
        expect(ids).not.toContain(id('client'));
        expect(pagination.total).toBe(employees.length);
        expect((await rowOf('member', workday)).employee.designation).toBe('Designer');
    });

    it('shows the shift, punches and worked time of the day', async () => {
        const row = await rowOf('member', workday);
        expect(row).toMatchObject({ status: 'PRESENT', lateMinutes: 20, workedHours: 7.5, shift: { name: 'Day', startTime: '09:00', endTime: '18:00' } });
        expect([row.checkIn, row.checkOut]).toEqual([at(workday, 9.5).toISOString(), at(workday, 18).toISOString()]);
    });

    it('shows the planned shift and the real reason when nobody punched in', async () => {
        expect(await rowOf('teamLead', workday)).toMatchObject({ status: 'ABSENT', shift: { name: 'Night', startTime: '22:00' } });
        expect(await rowOf('roleManager', workday)).toMatchObject({ status: 'LEAVE', shift: { name: 'Day' } });
        expect((await rowOf('member', saturday)).status).toBe('WEEK_OFF');
        expect((await rowOf('member', holiday)).status).toBe('HOLIDAY');
    });

    it('counts time so far for open days, and flags forgotten check-outs', async () => {
        await record('member', today(), { actual: { firstCheckIn: new Date(Date.now() - 2 * HOUR), lastCheckOut: null, workedMinutes: 0 } });
        expect(await rowOf('member', today())).toMatchObject({ isWorking: true, isMissingCheckOut: false, workedHours: 2, shift: { name: 'Day' } });
        await record('member', '2025-06-10', { actual: { firstCheckIn: at('2025-06-10', 9), lastCheckOut: null, workedMinutes: 0 } });
        expect(await rowOf('member', '2025-06-10')).toMatchObject({ isWorking: false, isMissingCheckOut: true, workedHours: 0 });
    });

    it('filters and searches the whole company, and counts match the rows', async () => {
        const all = await list(`date=${workday}`);
        expect(all.summary).toMatchObject({ total: all.employees.length, present: 1, late: 1, leave: 1, checkedIn: 1, onTimeRate: 0, averageHours: 7.5 });
        const late = await list(`date=${workday}&status=LATE&limit=1`);
        expect([late.pagination.total, late.employees[0].employee.id]).toEqual([1, id('member')]);
        expect(late.summary).toEqual(all.summary);
        expect((await list(`date=${workday}&search=designer`)).employees).toHaveLength(1);
        expect((await f.as('admin', 'get', '/company/attendance/admin?date=nope')).status).toBe(400);
        expect((await f.as('member', 'get', '/company/attendance/admin')).status).toBe(403);
    });

    it("saves an admin's correction on the employee, not on the admin", async () => {
        const body = { employeeId: id('teamLead'), date: '2025-06-09', status: 'PRESENT', firstCheckIn: at('2025-06-09', 22), lastCheckOut: at('2025-06-09', 30), reason: 'Forgot to check in' };
        expect((await f.as('member', 'post', '/company/attendance/adjustments', body)).status).toBe(403);
        const res = await f.as('admin', 'post', '/company/attendance/adjustments', body);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(await rowOf('teamLead', '2025-06-09')).toMatchObject({ status: 'PRESENT', workedHours: 8, lateMinutes: 0, shift: { name: 'Night' } });
        expect(await Attendance.countDocuments({ employeeId: oid(id('admin')) })).toBe(0);
        const own = await f.as('member', 'post', '/company/attendance/adjustments', { ...body, employeeId: id('member') });
        expect([own.status, own.body.data.adjustment.status]).toEqual([201, 'PENDING']);
        const outsider = { ...body, employeeId: String(new Types.ObjectId()) };
        expect((await f.as('admin', 'post', '/company/attendance/adjustments', outsider)).status).toBe(404);
    });
});
