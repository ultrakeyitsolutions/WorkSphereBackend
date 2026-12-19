import { describe, it, expect, vi, afterEach } from 'vitest';
import { Types } from 'mongoose';
import { HolidayResolver } from '../src/modules/attendance/holiday-resolver';
import { AttendanceCalculationService } from '../src/modules/attendance/attendance-calculation.service';
import { AttendanceStatus } from '../src/modules/attendance/attendance.types';
import { CompOffService } from '../src/modules/attendance/comp-off.service';
import { EmployeeShiftAssignmentService } from '../src/modules/shifts/employee-shift-assignment.service';

const id = () => new Types.ObjectId();
const row = (over: Record<string, any>) => ({ _id: id(), name: 'Holiday', date: '2026-01-26', type: 'PUBLIC', ...over }) as any;
const ctx = (over: Partial<{ teamIds: string[]; designationId: string | null; picks: string[] }> = {}) => ({
    teamIds: new Set(over.teamIds || []),
    designationId: over.designationId ?? null,
    optionalPicks: new Set(over.picks || []),
});

describe('holiday resolver — yearly repeats', () => {
    it('repeats on the same day every year from its own year on', () => {
        const republic = row({ date: '2024-01-26', isRecurring: true });
        expect(HolidayResolver.expand([republic], '2026-01-01', '2026-12-31').map((h) => h.date)).toEqual(['2026-01-26']);
        expect(HolidayResolver.expand([republic], '2023-01-01', '2023-12-31')).toEqual([]);
        expect(HolidayResolver.expand([republic], '2025-12-01', '2027-02-01').map((h) => h.date)).toEqual(['2026-01-26', '2027-01-26']);
    });

    it('a Feb 29 repeat only occurs in leap years', () => {
        const leap = row({ date: '2024-02-29', isRecurring: true });
        expect(HolidayResolver.expand([leap], '2026-01-01', '2026-12-31')).toEqual([]);
        expect(HolidayResolver.expand([leap], '2028-01-01', '2028-12-31').map((h) => h.date)).toEqual(['2028-02-29']);
    });

    it('non-repeating holidays stay on their date', () => {
        const diwali = row({ date: '2026-11-08' });
        expect(HolidayResolver.expand([diwali], '2027-01-01', '2027-12-31')).toEqual([]);
    });
});

describe('holiday resolver — who it applies to', () => {
    const teamA = String(id());
    const designation = String(id());
    const nightShift = String(id());

    it('unscoped holidays apply to everyone, including company-wide questions', () => {
        const h = row({});
        expect(HolidayResolver.appliesTo(h, ctx())).toBe(true);
        expect(HolidayResolver.appliesTo(h, null)).toBe(true);
    });

    it('scoped holidays apply to anyone matching a shift, team or designation', () => {
        const h = row({ scope: { teamIds: [teamA], designationIds: [designation], shiftIds: [nightShift] } });
        expect(HolidayResolver.appliesTo(h, ctx({ teamIds: [teamA] }))).toBe(true);
        expect(HolidayResolver.appliesTo(h, ctx({ designationId: designation }))).toBe(true);
        expect(HolidayResolver.appliesTo(h, ctx(), nightShift)).toBe(true);
        expect(HolidayResolver.appliesTo(h, ctx({ teamIds: [String(id())] }), String(id()))).toBe(false);
        expect(HolidayResolver.appliesTo(h, null)).toBe(false); // not a company-wide holiday
    });

    it('optional holidays apply only to people who picked that date', () => {
        const h = row({ type: 'OPTIONAL', date: '2026-03-14' });
        expect(HolidayResolver.appliesTo(h, ctx())).toBe(false);
        expect(HolidayResolver.appliesTo(h, ctx({ picks: [`${h._id}|2026-03-14`] }))).toBe(true);
        expect(HolidayResolver.appliesTo(h, null)).toBe(false);
    });

    it('a full day beats a half day, and a working day is reported separately', () => {
        const half = row({ name: 'Diwali eve', date: '2026-11-07', isHalfDay: true, halfDayPeriod: 'SECOND_HALF' });
        const full = row({ name: 'Local festival', date: '2026-11-07' });
        const working = row({ name: 'Compensatory Saturday', date: '2026-11-14', type: 'WORKING_DAY' });
        const list = [half, full, working];
        expect(HolidayResolver.pick(list, '2026-11-07', ctx()).holiday?.name).toBe('Local festival');
        expect(HolidayResolver.pick([half], '2026-11-07', ctx()).holiday?.isHalfDay).toBe(true);
        const sat = HolidayResolver.pick(list, '2026-11-14', ctx());
        expect(sat.holiday).toBeNull();
        expect(sat.workingDay?.name).toBe('Compensatory Saturday');
    });
});

describe('attendance status with holidays', () => {
    const base = {
        hasCheckOut: true,
        workedMinutes: 500,
        scheduledWorkingMinutes: 480,
        halfDayThresholdMinutes: 240,
        leave: null,
        isWeekOff: false,
        isShiftConcluded: true,
    };
    const fullHoliday: any = { name: 'Diwali', isHalfDay: false };
    const halfHoliday: any = { name: 'Diwali eve', isHalfDay: true };

    it('a full-day holiday is HOLIDAY when not worked, PRESENT when worked', () => {
        expect(AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: false, holiday: fullHoliday })).toBe(AttendanceStatus.HOLIDAY);
        expect(AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: true, holiday: fullHoliday })).toBe(AttendanceStatus.PRESENT);
    });

    it('a half-day holiday owes half a day: worked → PRESENT, missed → HALF_DAY', () => {
        expect(AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: true, workedMinutes: 200, holiday: halfHoliday })).toBe(AttendanceStatus.PRESENT);
        expect(AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: false, holiday: halfHoliday })).toBe(AttendanceStatus.HALF_DAY);
        expect(
            AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: false, holiday: halfHoliday, isShiftConcluded: false })
        ).toBe(AttendanceStatus.HOLIDAY);
    });

    it('a half-day holiday on a week-off is still a week-off', () => {
        expect(
            AttendanceCalculationService.calculateAttendanceStatus({ ...base, hasCheckIn: false, holiday: halfHoliday, isWeekOff: true })
        ).toBe(AttendanceStatus.WEEK_OFF);
    });
});

describe('comp-off sizing', () => {
    const shift = { halfDayThresholdMinutes: 240, fullDayThresholdMinutes: 480 };

    it('earns 1, 0.5 or nothing from the shift thresholds', () => {
        expect(CompOffService.daysFor(480, shift)).toBe(1);
        expect(CompOffService.daysFor(300, shift)).toBe(0.5);
        expect(CompOffService.daysFor(120, shift)).toBe(0);
    });

    it('only full-day holidays and week-offs count as days off', () => {
        expect(CompOffService.offDayKind({ name: 'Diwali', isHalfDay: false }, false)).toEqual({ kind: 'HOLIDAY', holidayName: 'Diwali' });
        expect(CompOffService.offDayKind({ name: 'Diwali eve', isHalfDay: true }, false)).toEqual({ kind: null, holidayName: null });
        expect(CompOffService.offDayKind(null, true)).toEqual({ kind: 'WEEK_OFF', holidayName: null });
        expect(CompOffService.offDayKind(null, false)).toEqual({ kind: null, holidayName: null });
    });
});

describe('shift cycle resolution (night shifts, timezones, breaks)', () => {
    afterEach(() => vi.restoreAllMocks());

    const shiftOf = (over: Record<string, any>) => ({
        shiftId: String(id()),
        name: 'Shift',
        code: 'S',
        startTime: '09:00',
        endTime: '18:00',
        crossesMidnight: false,
        timezone: 'Asia/Kolkata',
        gracePeriodMinutes: 10,
        earlyCheckoutGracePeriodMinutes: 5,
        workingDays: [1, 2, 3, 4, 5, 6, 7],
        breakDurationMinutes: 0,
        isAssigned: true,
        source: 'ASSIGNMENT' as const,
        ...over,
    });

    /** IST wall-clock time → instant. */
    const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);

    const mockShifts = (byDate: Record<string, any>) =>
        vi
            .spyOn(EmployeeShiftAssignmentService, 'resolveEmployeeShiftForDate')
            .mockImplementation(async (_c: string, _e: string, day: string) => byDate[day] ?? byDate.default ?? null);

    const company = String(id());
    const employee = String(id());

    it('a check-out at 06:30 belongs to last night\'s 22:00-06:00 shift', async () => {
        const night = shiftOf({ startTime: '22:00', endTime: '06:00', crossesMidnight: true });
        mockShifts({ default: night });
        const r = await AttendanceCalculationService.resolveShiftSchedule(company, employee, ist('2026-03-11', '06:30'));
        expect(r.cycleDate).toBe('2026-03-10');
        expect(r.scheduledStartTime?.toISOString()).toBe(ist('2026-03-10', '22:00').toISOString());
        expect(r.scheduledEndTime?.toISOString()).toBe(ist('2026-03-11', '06:00').toISOString());
    });

    it('an early check-in at 17:00 for a 22:00 night shift is today\'s cycle', async () => {
        const night = shiftOf({ startTime: '22:00', endTime: '06:00', crossesMidnight: true });
        mockShifts({ default: night });
        const r = await AttendanceCalculationService.resolveShiftSchedule(company, employee, ist('2026-03-11', '17:00'));
        expect(r.cycleDate).toBe('2026-03-11');
    });

    it('after switching from nights to a 09:00 day shift, 08:00 is the new day shift and 06:30 is last night', async () => {
        const night = shiftOf({ startTime: '22:00', endTime: '06:00', crossesMidnight: true });
        const day = shiftOf({ startTime: '09:00', endTime: '18:00' });
        mockShifts({ '2026-03-10': night, '2026-03-11': day });
        const morning = await AttendanceCalculationService.resolveShiftSchedule(company, employee, ist('2026-03-11', '08:00'));
        expect(morning.cycleDate).toBe('2026-03-11');
        expect(morning.shiftName).toBe(day.name);
        const checkout = await AttendanceCalculationService.resolveShiftSchedule(company, employee, ist('2026-03-11', '06:30'));
        expect(checkout.cycleDate).toBe('2026-03-10');
        expect(checkout.isOvernight).toBe(true);
    });

    it('uses the shift\'s own timezone for the scheduled times', async () => {
        const london = shiftOf({ timezone: 'Europe/London', startTime: '09:00', endTime: '17:00' });
        mockShifts({ default: london });
        const r = await AttendanceCalculationService.resolveShiftSchedule(company, employee, new Date('2026-07-01T10:00:00Z'), 'Asia/Kolkata');
        expect(r.cycleDate).toBe('2026-07-01');
        expect(r.scheduledStartTime?.toISOString()).toBe('2026-07-01T08:00:00.000Z'); // 09:00 BST
    });

    it('scheduled working minutes exclude the break; the default shift counts as a real schedule', async () => {
        mockShifts({ default: shiftOf({ breakDurationMinutes: 60, source: 'DEFAULT', isAssigned: false }) });
        const r = await AttendanceCalculationService.resolveShiftSchedule(company, employee, ist('2026-03-11', '10:00'));
        expect(r.scheduledWorkingMinutes).toBe(480);
        expect(r.isAssigned).toBe(true);
    });
});

describe('overtime threshold', () => {
    const end = new Date('2026-03-11T12:30:00Z');
    const at = (min: number) => new Date(end.getTime() + min * 60_000);

    it('counts any extra time when the threshold is 0', () => {
        const r = AttendanceCalculationService.calculateEarlyLeaveAndOvertime(at(10), end, 5, 0);
        expect(r.overtimeMinutes).toBe(10);
        expect(r.checkoutStatus).toBe('OVERTIME');
    });

    it('ignores extra time below the threshold, then counts all of it', () => {
        const below = AttendanceCalculationService.calculateEarlyLeaveAndOvertime(at(20), end, 5, 30);
        expect(below.overtimeMinutes).toBe(0);
        expect(below.checkoutStatus).toBe('ON_TIME');
        const above = AttendanceCalculationService.calculateEarlyLeaveAndOvertime(at(45), end, 5, 30);
        expect(above.overtimeMinutes).toBe(45);
        expect(above.checkoutStatus).toBe('OVERTIME');
    });

    it('still flags early leave regardless of the threshold', () => {
        const r = AttendanceCalculationService.calculateEarlyLeaveAndOvertime(at(-20), end, 5, 30);
        expect(r.checkoutStatus).toBe('EARLY_OUT');
        expect(r.earlyLeaveMinutes).toBe(20);
    });
});
