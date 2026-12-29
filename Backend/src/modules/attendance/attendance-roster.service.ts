import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { WorkforceCalendarService } from '../calendar/workforce-calendar.service';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import { EmployeeShiftAssignmentService } from '../shifts/employee-shift-assignment.service';
import type { ResolvedEmployeeShift } from '../shifts/shift.types';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { Attendance } from './attendance.model';
import { AdminAttendanceListQueryDto, AttendanceStatus, LeaveStatus } from './attendance.types';
import { breakMinutesWithin } from './breaks/break.rules';
import { BreakService } from './breaks/break.service';
import { HolidayResolver } from './holiday-resolver';
import { LeaveRequest } from './leave.model';
import { OptionalHolidaySelection } from './optional-holiday-selection.model';
import { TimezoneUtils } from './utils/timezone.utils';

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const toHours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

const clock = (at: Date, timezone: string) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

/** Everyone in the company on one day: their shift, punches, worked time and status. Read-only. */
export class AttendanceRosterService {
    static async getDay(companyId: string, query: AdminAttendanceListQueryDto, now = new Date()) {
        const { date, timezone, summary, rows: all } = await this.dayOf(companyId, text(query.date), null, now);

        const employeeId = text(query.employeeId);
        const search = text(query.search).toLowerCase();
        const status = text(query.status).toUpperCase();
        const rows = all.filter(
            (r) =>
                (!employeeId || r.employee.id === employeeId) &&
                (!search || [r.employee.name, r.employee.email, r.employee.designation].some((v) => v.toLowerCase().includes(search))) &&
                (!status || (status === 'LATE' ? r.lateMinutes > 0 : r.status === status))
        );

        const page = Math.max(1, Math.floor(Number(query.page)) || 1);
        const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 20));
        return {
            date,
            timezone,
            // Counted from the same rows the list shows, whatever filter or page is open.
            summary,
            employees: rows.slice((page - 1) * limit, page * limit),
            pagination: { total: rows.length, page, limit, pages: Math.ceil(rows.length / limit) },
        };
    }

    /** One day of the whole company, or of the given people only. */
    static async dayOf(companyId: string, day: string | null, employeeIds: string[] | null, now = new Date()) {
        const timezone = await TimezoneUtils.getCompanyTimezone(companyId);
        const today = TimezoneUtils.formatDateInTimezone(now, timezone);
        const date = day || today;
        if (!DATE_KEY.test(date) || Number.isNaN(Date.parse(date))) throw AppError.badRequest('Date must be formatted as YYYY-MM-DD');
        const rows = await this.loadRows(companyId, date, today, timezone, now, employeeIds);
        return { date, timezone, summary: this.summarise(rows), rows };
    }

    private static async loadRows(companyId: string, date: string, today: string, timezone: string, now: Date, only: string[] | null) {
        const company = new Types.ObjectId(companyId);
        const people = await WorkforceCalendarService.listPeople(companyId, { kind: 'company', userId: '', employeeIds: only }, {});
        const ids = people.map((p) => p.id);
        const employeeIds = ids.map((id) => new Types.ObjectId(id));

        const [records, leaves, holidays, schedule, members] = await Promise.all([
            Attendance.find({ companyId: company, employeeId: { $in: employeeIds }, date }).populate('shiftId', 'name code startTime endTime timezone').lean(),
            LeaveRequest.find({
                companyId: company, employeeId: { $in: employeeIds }, status: LeaveStatus.APPROVED, startDate: { $lte: date }, endDate: { $gte: date },
            }).lean(),
            HolidayResolver.loadRange(companyId, date, date),
            EmployeeShiftAssignmentService.loadSchedule(companyId, ids, date, date),
            CompanyMember.find({ companyId: company, userId: { $in: employeeIds } }).select('userId roleId').populate('roleId', 'name').lean(),
        ]);
        const picks = holidays.length
            ? await OptionalHolidaySelection.find({ companyId: company, employeeId: { $in: employeeIds }, date }).select('employeeId holidayId date').lean()
            : [];
        const openIds = (records as any[]).filter((r) => r.actual?.firstCheckIn && !r.actual.lastCheckOut).map((r) => r._id);
        const breaks = openIds.length ? await BreakService.breaksOf(openIds, now) : new Map();

        const recordOf = new Map((records as any[]).map((r) => [String(r.employeeId), r]));
        const leaveOf = new Map((leaves as any[]).map((l) => [String(l.employeeId), l]));
        const roleOf = new Map((members as any[]).map((m) => [String(m.userId), m.roleId?.name as string | undefined]));
        const picksOf = new Map<string, Set<string>>();
        for (const p of picks as any[]) {
            const key = String(p.employeeId);
            picksOf.set(key, (picksOf.get(key) || new Set()).add(`${p.holidayId}|${p.date}`));
        }

        return people.map((person) => {
            const att = recordOf.get(person.id);
            const planned = schedule.shiftOn(person.id, date);
            const checkIn: Date | null = att?.actual?.firstCheckIn || null;
            const checkOut: Date | null = att?.actual?.lastCheckOut || null;
            // A record with no punch and no decision says nothing yet; the day's plan does.
            const recorded = !!att && (!!checkIn || att.status !== AttendanceStatus.PENDING);

            let status: AttendanceStatus = att?.status;
            if (!recorded) {
                const day = HolidayResolver.pick(
                    holidays,
                    date,
                    { teamIds: new Set(person.teamIds), designationId: person.designationId, optionalPicks: picksOf.get(person.id) || new Set() },
                    planned?.shiftId
                );
                status = AttendanceCalculationService.calculateAttendanceStatus({
                    hasCheckIn: false,
                    hasCheckOut: false,
                    workedMinutes: 0,
                    scheduledWorkingMinutes: 0,
                    halfDayThresholdMinutes: planned?.halfDayThresholdMinutes ?? 240,
                    leave: leaveOf.get(person.id) || null,
                    holiday: day.holiday as any,
                    isWeekOff: !day.workingDay && AttendanceCalculationService.resolveWeekOff(date, planned),
                    isShiftConcluded: date < today,
                    hasAssignedShift: !!planned?.isAssigned,
                });
            }

            // Still at work: today's open session, or last night's shift that runs past midnight.
            const isOpen = !!checkIn && !checkOut;
            const isWorking = isOpen && (date === today || (!!planned?.crossesMidnight && TimezoneUtils.addDaysToDateString(date, 1) === today));
            const workedMinutes = isWorking
                ? AttendanceCalculationService.calculateWorkedMinutes(checkIn!, now, breakMinutesWithin(breaks.get(String(att._id)) || [], checkIn!, now))
                : att?.actual?.workedMinutes || 0;

            return {
                attendanceId: att ? String(att._id) : null,
                employee: {
                    id: person.id,
                    name: person.name,
                    email: person.email,
                    avatar: person.avatar,
                    role: roleOf.get(person.id) || 'EMPLOYEE',
                    designation: person.designation,
                },
                date,
                status,
                shift: this.shiftShown(recorded ? att : null, planned, timezone),
                checkIn,
                checkOut,
                workedMinutes,
                workedHours: toHours(workedMinutes),
                overtimeMinutes: att?.metrics?.overtimeMinutes || 0,
                lateMinutes: att?.metrics?.lateMinutes || 0,
                earlyLeaveMinutes: att?.metrics?.earlyLeaveMinutes || 0,
                punchStatus: att?.punchStatus || 'ON_TIME',
                isWorking,
                isOnBreak: isWorking && !!att.activeBreak,
                isMissingCheckOut: isOpen && !isWorking,
            };
        });
    }

    /** The shift the day was recorded with (it may have changed since), else the one planned for that day. */
    private static shiftShown(att: any, planned: ResolvedEmployeeShift | null, companyTimezone: string) {
        const recorded = att?.shiftId;
        if (recorded?._id) {
            const { shiftName, shiftCode, startTime, endTime } = att.scheduled || {};
            const timezone = recorded.timezone || companyTimezone;
            return {
                _id: String(recorded._id),
                name: (shiftName || recorded.name) as string,
                code: (shiftCode || recorded.code) as string,
                startTime: startTime ? clock(new Date(startTime), timezone) : (recorded.startTime as string),
                endTime: endTime ? clock(new Date(endTime), timezone) : (recorded.endTime as string),
            };
        }
        return planned ? { _id: planned.shiftId, name: planned.name, code: planned.code, startTime: planned.startTime, endTime: planned.endTime } : null;
    }

    private static summarise(rows: Awaited<ReturnType<typeof AttendanceRosterService.loadRows>>) {
        const count = (test: (r: (typeof rows)[number]) => boolean) => rows.filter(test).length;
        const withStatus = (s: AttendanceStatus) => count((r) => r.status === s);
        const sum = (of: (r: (typeof rows)[number]) => number) => rows.reduce((total, r) => total + of(r), 0);

        const present = withStatus(AttendanceStatus.PRESENT);
        const halfDay = withStatus(AttendanceStatus.HALF_DAY);
        const leave = withStatus(AttendanceStatus.LEAVE);
        const dayOff = withStatus(AttendanceStatus.HOLIDAY) + withStatus(AttendanceStatus.WEEK_OFF);
        const expected = rows.length - leave - dayOff;
        const checkedIn = count((r) => !!r.checkIn);
        const late = count((r) => !!r.checkIn && r.lateMinutes > 0);
        // A forgotten check-out has no known length, so it would only pull the average down.
        const timed = count((r) => !!r.checkIn && !r.isMissingCheckOut);
        const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
        return {
            total: rows.length,
            present,
            absent: withStatus(AttendanceStatus.ABSENT),
            halfDay,
            leave,
            dayOff,
            notCheckedIn: withStatus(AttendanceStatus.PENDING),
            checkedIn,
            late,
            earlyLeave: count((r) => r.earlyLeaveMinutes > 0),
            /** Of the people who were due to work that day. */
            presentRate: percent(present + halfDay * 0.5, expected),
            onTimeRate: percent(checkedIn - late, checkedIn),
            averageHours: timed ? toHours(sum((r) => (r.checkIn && !r.isMissingCheckOut ? r.workedMinutes : 0)) / timed) : 0,
            overtimeMinutes: sum((r) => r.overtimeMinutes),
        };
    }
}
