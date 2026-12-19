import { describe, it, expect, vi, afterEach } from 'vitest';
import { Types } from 'mongoose';
import { IntervalUtil } from '../src/modules/performance/utils/interval.util';
import { DateRangeUtil } from '../src/modules/performance/utils/date-range.util';
import { ProductivityService } from '../src/modules/performance/services/productivity.service';
import { PerformanceRepository, distributeMinutes } from '../src/modules/performance/repositories/performance.repository';
import { PerformanceService } from '../src/modules/performance/performance.service';
import { Attendance } from '../src/modules/attendance/attendance.model';
import { Holiday } from '../src/modules/attendance/holiday.model';
import { OptionalHolidaySelection } from '../src/modules/attendance/optional-holiday-selection.model';
import Team from '../src/modules/teams/team.model';
import { LeaveRequest } from '../src/modules/attendance/leave.model';
import { EmployeeShiftAssignment } from '../src/modules/shifts/employee-shift-assignment.model';
import { Shift } from '../src/modules/shifts/shift.model';
import { TimeTracking } from '../src/modules/task-tracking/time-tracking.model';
import { Task } from '../src/modules/tasks/task.model';
import { Status } from '../src/modules/tasks/status.model';
import { CalendarEvent } from '../src/modules/calendar/calendar-event.model';
import { User } from '../src/modules/users/user.model';
import { Company } from '../src/modules/super-admin/companies/company.model';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { TeamAccessService } from '../src/modules/manager/services/team-access.service';
import {
    AttendanceMetricsDto,
    TaskMetricsDto,
    TimeTrackingMetricsDto,
} from '../src/modules/performance/performance.types';

// Thursday 2026-11-19 12:00 IST
const NOW = new Date('2026-11-19T06:30:00Z');
const TZ = 'Asia/Kolkata';
const companyId = new Types.ObjectId();
const userId = new Types.ObjectId();

/** Chainable mongoose query stub resolving to `result`. */
const chain = (result: any): any => {
    const q: any = {};
    for (const m of ['populate', 'select', 'sort', 'skip', 'limit']) q[m] = () => q;
    q.lean = () => Promise.resolve(result);
    q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
    return q;
};

const period = (q: any) => DateRangeUtil.resolvePeriod({ timezone: TZ, ...q }, null, NOW);

afterEach(() => vi.restoreAllMocks());

// ─────────────────────────────────────────────────────────────────────────────
describe('DateRangeUtil', () => {
    it('resolves presets as whole days in the requested timezone (Mon-start weeks)', () => {
        const cases: Array<[string, string, string]> = [
            ['today', '2026-11-19', '2026-11-19'],
            ['yesterday', '2026-11-18', '2026-11-18'],
            ['this_week', '2026-11-16', '2026-11-19'],
            ['last_week', '2026-11-09', '2026-11-15'],
            ['this_month', '2026-11-01', '2026-11-19'],
            ['last_month', '2026-10-01', '2026-10-31'],
        ];
        for (const [range, from, to] of cases) {
            const p = period({ range });
            expect([range, p.fromDate, p.toDate]).toEqual([range, from, to]);
        }
    });

    it('uses timezone boundaries, not server-local midnight', () => {
        const p = period({ range: 'today' });
        expect(p.from.toISOString()).toBe('2026-11-18T18:30:00.000Z'); // 00:00 IST
        expect(p.to.toISOString()).toBe('2026-11-19T18:29:59.999Z'); // 23:59:59.999 IST
        expect(p.effectiveTo.toISOString()).toBe(NOW.toISOString()); // never measures the future
    });

    it('last_week is Monday-Sunday even when today is Sunday', () => {
        const sunday = new Date('2026-11-22T06:30:00Z');
        const p = DateRangeUtil.resolvePeriod({ range: 'last_week', timezone: TZ }, null, sunday);
        expect([p.fromDate, p.toDate]).toEqual(['2026-11-09', '2026-11-15']);
        const tw = DateRangeUtil.resolvePeriod({ range: 'this_week', timezone: TZ }, null, sunday);
        expect([tw.fromDate, tw.toDate]).toEqual(['2026-11-16', '2026-11-22']);
    });

    it('custom range includes the whole last day', () => {
        const p = period({ range: 'custom', from: '2026-11-01', to: '2026-11-10' });
        expect(p.to.toISOString()).toBe('2026-11-10T18:29:59.999Z');
    });

    it('rejects invalid custom ranges', () => {
        expect(() => period({ range: 'custom' })).toThrow(/from/);
        expect(() => period({ range: 'custom', from: '2026-11-10', to: '2026-11-01' })).toThrow(/before/);
        expect(() => period({ range: 'custom', from: '2026-02-30', to: '2026-03-01' })).toThrow();
        expect(() => period({ range: 'custom', from: '2024-01-01', to: '2026-01-01' })).toThrow(/exceed/);
    });

    it('falls back to company timezone, then Asia/Kolkata, ignoring invalid names', () => {
        expect(DateRangeUtil.resolvePeriod({ timezone: 'Not/AZone' }, 'America/New_York', NOW).timezone).toBe('America/New_York');
        expect(DateRangeUtil.resolvePeriod({}, null, NOW).timezone).toBe('Asia/Kolkata');
    });

    it('elapsedDates stops at today and is empty for a future period', () => {
        expect(DateRangeUtil.elapsedDates(period({ range: 'this_month' }))).toHaveLength(19);
        expect(DateRangeUtil.elapsedDates(period({ range: 'custom', from: '2026-12-01', to: '2026-12-05' }))).toEqual([]);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('ProductivityService', () => {
    const att = (o: Partial<AttendanceMetricsDto> = {}): AttendanceMetricsDto => ({
        totalDaysInRange: 0, expectedWorkingDays: 0, checkedInDays: 0, halfDays: 0, absentDays: 0,
        leaveDays: 0, holidayDays: 0, weekOffDays: 0, totalCheckedInMinutes: 0,
        averageCheckedInMinutesPerDay: 0, attendanceRatePercentage: null, ...o,
    });
    const trk = (o: Partial<TimeTrackingMetricsDto> = {}): TimeTrackingMetricsDto => ({
        totalTrackedMinutes: 0, workMinutes: 0, breakMinutes: 0, holdMinutes: 0,
        netProductiveMinutes: 0, trackedDays: 0, avgDailyTrackedMinutes: 0, ...o,
    });
    const tsk = (o: Partial<TaskMetricsDto> = {}): TaskMetricsDto => ({
        totalAssigned: 0, completed: 0, inProgress: 0, pending: 0, overdue: 0, completionRatePercentage: null, ...o,
    });

    it('returns NO_DATA (not 0, not 15) when there is no data at all', () => {
        const r = ProductivityService.calculateScore(att(), trk(), tsk());
        expect(r.score).toBeNull();
        expect(r.rating).toBe('NO_DATA');
        expect(r.breakdown).toEqual({ productionScore: null, taskScore: null, attendanceScore: null, focusScore: null });
    });

    it('scores a single component at full weight', () => {
        const r = ProductivityService.calculateScore(att(), trk(), tsk({ totalAssigned: 4, completed: 3, completionRatePercentage: 75 }));
        expect(r.score).toBe(75);
        expect(r.rating).toBe('GOOD');
        expect(r.appliedWeights).toEqual({ production: 0, task: 1, attendance: 0, focus: 0 });
    });

    it('computes the weighted score from all four components', () => {
        // production = 360/480 = 75, task = 50, attendance = 80, focus = 360/400 = 90
        const r = ProductivityService.calculateScore(
            att({ totalCheckedInMinutes: 480, attendanceRatePercentage: 80 }),
            trk({ workMinutes: 360, breakMinutes: 30, holdMinutes: 10, totalTrackedMinutes: 400 }),
            tsk({ completionRatePercentage: 50 })
        );
        expect(r.breakdown).toEqual({ productionScore: 75, taskScore: 50, attendanceScore: 80, focusScore: 90 });
        // 75*.4 + 50*.3 + 80*.15 + 90*.15 = 30 + 15 + 12 + 13.5 = 70.5 → 71
        expect(r.score).toBe(71);
        expect(r.rating).toBe('GOOD');
    });

    it('caps production at 100 and keeps production and focus independent', () => {
        const r = ProductivityService.calculateScore(
            att({ totalCheckedInMinutes: 100 }),
            trk({ workMinutes: 150, breakMinutes: 50, totalTrackedMinutes: 200 }),
            tsk()
        );
        expect(r.breakdown.productionScore).toBe(100);
        expect(r.breakdown.focusScore).toBe(75);
    });
});

describe('distributeMinutes', () => {
    it('splits minutes across days and always sums exactly to the total', () => {
        const byDay = new Map([['a', 20_000], ['b', 20_000], ['c', 20_000]]); // 3 × 20 s = 1 min
        const out = distributeMinutes(byDay, 1);
        expect([...out.values()].reduce((a, b) => a + b, 0)).toBe(1);
        const out2 = distributeMinutes(new Map([['x', 90 * 60_000], ['y', 70 * 60_000]]), 160);
        expect(Object.fromEntries(out2)).toEqual({ x: 90, y: 70 });
    });
});

describe('IntervalUtil', () => {
    it('merges overlaps so overlapping timers are counted once', () => {
        const net = IntervalUtil.calculateNetMinutes([
            { start: new Date('2026-09-16T09:00:00Z'), end: new Date('2026-09-16T11:00:00Z') },
            { start: new Date('2026-09-16T10:30:00Z'), end: new Date('2026-09-16T12:00:00Z') },
        ]);
        expect(net).toBe(180);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceRepository.getAttendanceMetrics', () => {
    const stubAttendance = (records: any[], extra: { holidays?: any[]; leaves?: any[]; assignments?: any[]; shift?: any } = {}) => {
        const findSpy = vi.spyOn(Attendance, 'find').mockReturnValue(chain(records));
        vi.spyOn(Holiday, 'find').mockReturnValue(chain(extra.holidays || []));
        // Who a holiday applies to: teams, designation and optional-holiday picks
        vi.spyOn(Team, 'find').mockReturnValue(chain([]));
        vi.spyOn(CompanyMember, 'findOne').mockReturnValue(chain(null));
        vi.spyOn(OptionalHolidaySelection, 'find').mockReturnValue(chain([]));
        vi.spyOn(LeaveRequest, 'find').mockReturnValue(chain(extra.leaves || []));
        vi.spyOn(EmployeeShiftAssignment, 'find').mockReturnValue(chain(extra.assignments || []));
        vi.spyOn(Shift, 'findOne').mockReturnValue(chain(extra.shift ?? null));
        return findSpy;
    };

    it('queries the stored fields (employeeId + date), not the virtual userId/checkInTime', async () => {
        const findSpy = stubAttendance([]);
        await PerformanceRepository.getAttendanceMetrics(companyId, userId, period({ range: 'this_week' }), NOW);
        const filter = findSpy.mock.calls[0][0] as any;
        expect(filter).toEqual({ companyId, employeeId: userId, date: { $gte: '2026-11-16', $lte: '2026-11-19' } });
        expect(filter).not.toHaveProperty('userId');
        expect(filter).not.toHaveProperty('checkInTime');
    });

    it('classifies each day and totals minutes from the attendance records', async () => {
        stubAttendance([
            { date: '2026-11-16', status: 'PRESENT', actual: { firstCheckIn: new Date('2026-11-16T03:30:00Z'), lastCheckOut: new Date('2026-11-16T12:00:00Z'), workedMinutes: 480 } },
            { date: '2026-11-17', status: 'HALF_DAY', actual: { firstCheckIn: new Date('2026-11-17T03:30:00Z'), lastCheckOut: new Date('2026-11-17T07:00:00Z'), workedMinutes: 200 } },
            // today, still checked in since 09:00 IST → 180 live minutes at 12:00 IST
            { date: '2026-11-19', status: 'PRESENT', actual: { firstCheckIn: new Date('2026-11-19T03:30:00Z'), lastCheckOut: null, workedMinutes: 0 } },
        ]);
        // Sat 14, Sun 15 = week-off (Mon-Fri default); 18 = no record → absent
        const { metrics, days } = await PerformanceRepository.getAttendanceMetrics(
            companyId, userId, period({ range: 'custom', from: '2026-11-14', to: '2026-11-19' }), NOW
        );
        expect(days.map((d) => d.kind)).toEqual(['WEEK_OFF', 'WEEK_OFF', 'PRESENT', 'HALF_DAY', 'ABSENT', 'PRESENT']);
        expect(metrics).toMatchObject({
            totalDaysInRange: 6,
            expectedWorkingDays: 4,
            checkedInDays: 3,
            halfDays: 1,
            absentDays: 1,
            weekOffDays: 2,
            totalCheckedInMinutes: 860,
            averageCheckedInMinutesPerDay: 287,
            attendanceRatePercentage: 75,
        });
    });

    it('excludes holidays (exact + recurring), approved leave and shift week-offs; today without check-in is not yet expected', async () => {
        stubAttendance([], {
            holidays: [{ date: '2026-11-17', isRecurring: false }, { date: '2001-11-18', isRecurring: true }],
            leaves: [{ startDate: '2026-11-16', endDate: '2026-11-16', durationType: 'FULL_DAY' }],
            // Shift works Mon-Sat → Saturday 14 is a working day (absent), Sunday 15 is a week-off
            assignments: [{ effectiveFrom: new Date('2026-01-01T00:00:00Z'), effectiveTo: null, shiftId: { isActive: true, workingDays: [1, 2, 3, 4, 5, 6] } }],
        });
        const { metrics, days } = await PerformanceRepository.getAttendanceMetrics(
            companyId, userId, period({ range: 'custom', from: '2026-11-14', to: '2026-11-19' }), NOW
        );
        expect(days.map((d) => d.kind)).toEqual(['ABSENT', 'WEEK_OFF', 'LEAVE', 'HOLIDAY', 'HOLIDAY', 'NOT_YET']);
        expect(metrics).toMatchObject({ expectedWorkingDays: 1, absentDays: 1, leaveDays: 1, holidayDays: 2, weekOffDays: 1, attendanceRatePercentage: 0 });
    });

    it('returns null attendance rate when there are no expected working days', async () => {
        stubAttendance([]);
        const { metrics } = await PerformanceRepository.getAttendanceMetrics(
            companyId, userId, period({ range: 'custom', from: '2026-11-14', to: '2026-11-15' }), NOW
        );
        expect(metrics.expectedWorkingDays).toBe(0);
        expect(metrics.attendanceRatePercentage).toBeNull();
    });

    it('does not query anything for a period entirely in the future', async () => {
        const findSpy = stubAttendance([]);
        const { metrics } = await PerformanceRepository.getAttendanceMetrics(
            companyId, userId, period({ range: 'custom', from: '2026-12-01', to: '2026-12-31' }), NOW
        );
        expect(findSpy).not.toHaveBeenCalled();
        expect(metrics.totalDaysInRange).toBe(0);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceRepository.getTimeTrackingMetrics', () => {
    it('clips intervals to the period, splits across midnight and counts overlaps once in net time', async () => {
        const iv = (type: string, s: string, e?: string) => ({ type, startedAt: new Date(s), endedAt: e ? new Date(e) : undefined });
        vi.spyOn(TimeTracking, 'find').mockReturnValue(chain([
            // Starts before the period (period starts 2026-11-17T18:30Z): only 60 of 120 work minutes count
            { state: 'COMPLETED', startedAt: new Date('2026-11-17T17:30:00Z'), endedAt: new Date('2026-11-17T19:45:00Z'),
              intervals: [iv('WORK', '2026-11-17T17:30:00Z', '2026-11-17T19:30:00Z'), iv('BREAK', '2026-11-17T19:30:00Z', '2026-11-17T19:45:00Z')] },
            // 23:30-00:30 IST: 30 min on the 18th, 30 min on the 19th; plus 10 min hold
            { state: 'COMPLETED', startedAt: new Date('2026-11-18T18:00:00Z'), endedAt: new Date('2026-11-18T19:10:00Z'),
              intervals: [iv('WORK', '2026-11-18T18:00:00Z', '2026-11-18T19:00:00Z'), iv('HOLD', '2026-11-18T19:00:00Z', '2026-11-18T19:10:00Z')] },
            // Running now: 06:00Z → now (06:30Z) = 30 min
            { state: 'TRACKING', startedAt: new Date('2026-11-19T06:00:00Z'), intervals: [iv('WORK', '2026-11-19T06:00:00Z')] },
            // Finished session with an open interval: end unknown → not counted
            { state: 'COMPLETED', startedAt: new Date('2026-11-19T01:00:00Z'), endedAt: new Date('2026-11-19T02:00:00Z'), intervals: [iv('WORK', '2026-11-19T01:00:00Z')] },
            // Legacy session (no intervals), overlapping the running one: 10 min of work, 0 net extra
            { state: 'COMPLETED', startedAt: new Date('2026-11-19T06:10:00Z'), workedSeconds: 600, intervals: [] },
        ]));

        const { metrics, workMinutesByDay } = await PerformanceRepository.getTimeTrackingMetrics(
            companyId, userId, period({ range: 'custom', from: '2026-11-18', to: '2026-11-19' }), NOW
        );
        expect(metrics).toEqual({
            workMinutes: 160,
            breakMinutes: 15,
            holdMinutes: 10,
            totalTrackedMinutes: 185,
            netProductiveMinutes: 150,
            trackedDays: 2,
            avgDailyTrackedMinutes: 80,
        });
        expect(Object.fromEntries(workMinutesByDay)).toEqual({ '2026-11-18': 90, '2026-11-19': 70 });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceRepository.getTaskMetrics', () => {
    const sDone = new Types.ObjectId();
    const sProg = new Types.ObjectId();
    const sTodo = new Types.ObjectId();
    const sCancel = new Types.ObjectId();
    const sIncomplete = new Types.ObjectId();
    const stubStatuses = () =>
        vi.spyOn(Status, 'find').mockReturnValue(chain([
            { _id: sDone, name: 'Done' },
            { _id: sProg, name: 'In Progress' },
            { _id: sTodo, name: 'To Do' },
            { _id: sCancel, name: 'Cancelled' },
            { _id: sIncomplete, name: 'Incomplete' },
        ]));

    it('builds a period-scoped filter that excludes cancelled tasks and tasks finished before the period', async () => {
        stubStatuses();
        const findSpy = vi.spyOn(Task, 'find').mockReturnValue(chain([]));
        const p = period({ range: 'this_week' });
        const { metrics } = await PerformanceRepository.getTaskMetrics(companyId, userId, p, NOW);

        const f = findSpy.mock.calls[0][0] as any;
        expect(f.assignedToId).toEqual(userId);
        expect(f.createdAt).toEqual({ $lte: p.to });
        expect(f.statusId.$nin.map(String)).toEqual([String(sCancel)]);
        expect(f.$or[0]).toEqual({ completedDate: { $gte: p.from } });
        expect(metrics.completionRatePercentage).toBeNull(); // nothing assigned → no data
    });

    it('counts completed-in-period, open, in-progress and overdue using shared status rules', async () => {
        stubStatuses();
        vi.spyOn(Task, 'find').mockReturnValue(chain([
            { statusId: sDone, completedDate: new Date('2026-11-17T08:00:00Z') },                    // completed (17th)
            { statusId: sDone, completedDate: null, updatedAt: new Date('2026-11-18T08:00:00Z') },    // completed, legacy (18th)
            { statusId: sProg, dueDate: new Date('2026-11-10T00:00:00Z') },                           // in progress, overdue
            { statusId: sTodo, dueDate: new Date('2026-11-25T00:00:00Z') },                           // pending, not overdue
            { statusId: sIncomplete },                                                                 // "Incomplete" is NOT done
        ]));
        const { metrics, completedByDay } = await PerformanceRepository.getTaskMetrics(companyId, userId, period({ range: 'this_week' }), NOW);
        expect(metrics).toEqual({ totalAssigned: 5, completed: 2, inProgress: 1, pending: 2, overdue: 1, completionRatePercentage: 40 });
        expect(Object.fromEntries(completedByDay)).toEqual({ '2026-11-17': 1, '2026-11-18': 1 });
    });

    it('measures a past period as of its end: completed later = open and overdue then', async () => {
        stubStatuses();
        vi.spyOn(Task, 'find').mockReturnValue(chain([
            { statusId: sDone, completedDate: new Date('2026-11-17T08:00:00Z'), dueDate: new Date('2026-11-14T00:00:00Z') },
        ]));
        const { metrics } = await PerformanceRepository.getTaskMetrics(companyId, userId, period({ range: 'last_week' }), NOW);
        expect(metrics).toMatchObject({ totalAssigned: 1, completed: 0, pending: 1, overdue: 1, completionRatePercentage: 0 });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceRepository.getMeetingMetrics', () => {
    it('excludes declined invitations and only counts organized/accepted time', async () => {
        const uid = String(userId);
        const other = new Types.ObjectId();
        const mk = (startH: number, mins: number, organizer: any, myStatus?: string) => ({
            title: 'm',
            startTime: new Date(`2026-11-17T0${startH}:00:00Z`),
            endTime: new Date(new Date(`2026-11-17T0${startH}:00:00Z`).getTime() + mins * 60_000),
            organizer: { userId: organizer },
            participants: myStatus ? [{ userId, status: myStatus }] : [],
        });
        const findSpy = vi.spyOn(CalendarEvent, 'find').mockReturnValue(chain([
            mk(3, 60, userId), mk(4, 30, other, 'accepted'), mk(5, 45, other, 'pending'), mk(6, 15, other, 'tentative'),
        ]));
        const { metrics } = await PerformanceRepository.getMeetingMetrics(companyId, uid, period({ range: 'this_week' }));
        expect(metrics).toEqual({ totalMeetings: 4, totalMeetingMinutes: 90, organizedCount: 1, attendedCount: 1, awaitingResponseCount: 2 });
        const f = findSpy.mock.calls[0][0] as any;
        expect(f.$or[1]).toEqual({ participants: { $elemMatch: { userId, status: { $ne: 'declined' } } } });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceService.resolveAccess (authorization)', () => {
    const target = String(userId);
    const stubTarget = (opts: { member?: boolean; homeCompany?: Types.ObjectId | null } = {}) => {
        vi.spyOn(User, 'findById').mockReturnValue(chain({ _id: userId, name: 'Target', companyId: opts.homeCompany ?? null, role: { name: 'User' } }));
        vi.spyOn(CompanyMember, 'findOne').mockReturnValue(chain(opts.member === false ? null : { roleId: { name: 'Developer' } }));
        vi.spyOn(Company, 'findById').mockReturnValue(chain({ timezone: TZ }));
    };
    const requester = (role: string, id = new Types.ObjectId(), company = companyId) =>
        ({ userId: String(id), role, companyId: String(company), email: 'x@y.z' }) as any;

    it('lets a user view their own performance', async () => {
        stubTarget();
        await expect(PerformanceService.resolveAccess(requester('User', userId), target, {}, NOW)).resolves.toMatchObject({ companyId: String(companyId) });
    });

    it('forbids a regular member from viewing someone else', async () => {
        stubTarget();
        vi.spyOn(TeamAccessService, 'canAccessEmployee').mockResolvedValue(false);
        await expect(PerformanceService.resolveAccess(requester('User'), target, {}, NOW)).rejects.toMatchObject({ statusCode: 403 });
    });

    it('lets a manager view employees in their scope only', async () => {
        stubTarget();
        const spy = vi.spyOn(TeamAccessService, 'canAccessEmployee').mockResolvedValue(true);
        const mgr = requester('MANAGER');
        await expect(PerformanceService.resolveAccess(mgr, target, {}, NOW)).resolves.toBeTruthy();
        expect(spy).toHaveBeenCalledWith(String(companyId), mgr.userId, target);
    });

    it('lets a company admin view members of their own company', async () => {
        stubTarget();
        await expect(PerformanceService.resolveAccess(requester('COMPANY_ADMIN'), target, {}, NOW)).resolves.toBeTruthy();
    });

    it('returns 404 when the target is not in the requester company (even with no home company)', async () => {
        stubTarget({ member: false, homeCompany: null });
        await expect(PerformanceService.resolveAccess(requester('COMPANY_ADMIN'), target, {}, NOW)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('always uses the requester company, not the target home company', async () => {
        const home = new Types.ObjectId();
        stubTarget({ member: true, homeCompany: home });
        const ctx = await PerformanceService.resolveAccess(requester('COMPANY_ADMIN'), target, {}, NOW);
        expect(ctx.companyId).toBe(String(companyId));
    });

    it('rejects an invalid custom range with 422', async () => {
        stubTarget();
        await expect(
            PerformanceService.resolveAccess(requester('User', userId), target, { range: 'custom', from: '2026-11-10', to: '2026-11-01' }, NOW)
        ).rejects.toMatchObject({ statusCode: 422 });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PerformanceService.getDailyTrends', () => {
    it('returns one row per elapsed day whose columns sum to the summary totals', async () => {
        vi.spyOn(PerformanceService, 'resolveAccess').mockResolvedValue({
            companyId: String(companyId), targetUser: { _id: userId, name: 'T' }, membership: null,
            period: period({ range: 'this_week' }),
        });
        vi.spyOn(PerformanceRepository, 'getAttendanceMetrics').mockResolvedValue({
            metrics: { totalCheckedInMinutes: 700 } as any,
            days: [{ date: '2026-11-16', kind: 'PRESENT', minutes: 480 }, { date: '2026-11-19', kind: 'PRESENT', minutes: 220 }],
            rawLogs: [],
        });
        vi.spyOn(PerformanceRepository, 'getTimeTrackingMetrics').mockResolvedValue({
            metrics: { workMinutes: 300 } as any, workMinutesByDay: new Map([['2026-11-16', 200], ['2026-11-17', 100]]), rawLogs: [],
        });
        vi.spyOn(PerformanceRepository, 'getTaskMetrics').mockResolvedValue({
            metrics: { completed: 2 } as any, completedByDay: new Map([['2026-11-18', 2]]),
        });
        vi.spyOn(PerformanceRepository, 'getMeetingMetrics').mockResolvedValue({
            metrics: { totalMeetings: 1 } as any, meetingsByDay: new Map([['2026-11-17', 1]]), rawLogs: [],
        });

        const res = await PerformanceService.getDailyTrends({ userId: String(userId), role: 'User' } as any, String(userId), {}, NOW);
        expect(res.dailyTrends.map((d) => d.date)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19']);
        const sum = (k: keyof (typeof res.dailyTrends)[number]) => res.dailyTrends.reduce((a, d) => a + (d[k] as number), 0);
        expect(sum('checkedInMinutes')).toBe(700);
        expect(sum('trackedMinutes')).toBe(300);
        expect(sum('completedTasksCount')).toBe(2);
        expect(sum('meetingsCount')).toBe(1);
    });
});
