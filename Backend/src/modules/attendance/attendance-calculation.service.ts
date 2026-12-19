import { Types } from 'mongoose';
import { EmployeeShiftAssignmentService } from '../shifts/employee-shift-assignment.service';
import { ResolvedEmployeeShift } from '../shifts/shift.types';
import { LeaveRequest } from './leave.model';
import {
    AttendanceStatus,
    IHolidayDocument,
    ILeaveRequestDocument,
    LeaveStatus,
    PunchStatus,
    CheckoutStatus,
} from './attendance.types';
import { TimezoneUtils } from './utils/timezone.utils';
import { HolidayResolver, AppliedHoliday } from './holiday-resolver';
import { isScheduledWorkingDay } from '../shifts/work-schedule';

/** A holiday as attendance code sees it: the stored fields plus the occurrence date. */
export type ResolvedHoliday = IHolidayDocument & AppliedHoliday;

export interface DayContext {
    /** The day off (full or half) that applies to this person, if any. */
    holiday: ResolvedHoliday | null;
    /** Off by the shift's working pattern (after any WORKING_DAY override). */
    isWeekOff: boolean;
    /** A WORKING_DAY entry made this normally-off date a working day. */
    isWorkingDayOverride: boolean;
}

/** How long after an overnight shift's end a punch still belongs to it (late check-outs). */
const OVERNIGHT_TAIL_MS = 4 * 60 * 60 * 1000;

const isValidTimezone = (tz?: string | null): tz is string => {
    if (!tz || !tz.trim()) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

export interface ShiftScheduleResolution {
    shift: ResolvedEmployeeShift | null;
    shiftId: Types.ObjectId | null;
    shiftName: string | null;
    shiftCode: string | null;
    cycleDate: string; // "YYYY-MM-DD"
    scheduledStartTime: Date | null;
    scheduledEndTime: Date | null;
    scheduledWorkingMinutes: number;
    gracePeriodMinutes: number;
    earlyCheckoutGraceMinutes: number;
    /** Minutes past the scheduled end before any overtime counts (0 = from the first minute). */
    overtimeThresholdMinutes: number;
    isOvernight: boolean;
    isAssigned: boolean;
}

export interface AttendanceStatusEvaluationInput {
    hasCheckIn: boolean;
    hasCheckOut: boolean;
    workedMinutes: number;
    scheduledWorkingMinutes: number;
    halfDayThresholdMinutes: number;
    leave: ILeaveRequestDocument | null;
    holiday: (IHolidayDocument & { isHalfDay?: boolean }) | null;
    isWeekOff: boolean;
    isShiftConcluded?: boolean;
    hasAssignedShift?: boolean;
}

export interface WorkInterval {
    start: Date;
    end: Date | null;
    isBreak?: boolean;
}

export class AttendanceCalculationService {
    /**
     * The shift cycle a punch (or a moment) belongs to, with its scheduled start and end.
     *
     *  - Times are in the shift's own timezone (falls back to the company timezone).
     *  - Overnight shifts: a punch belongs to YESTERDAY's overnight cycle while it is before that
     *    cycle's end (+4h for late check-outs). When it is also near today's start, the nearer
     *    boundary wins, so 07:00 after a 22:00-06:00 night is that night's check-out, while 08:00
     *    before a 09:00 day shift is today's check-in.
     *  - The shift is looked up for the cycle's own date, so a new assignment that starts
     *    today does not swallow last night's check-out.
     *  - scheduledWorkingMinutes excludes the shift's unpaid break.
     */
    static async resolveShiftSchedule(
        companyId: string,
        employeeId: string,
        punchTime: Date = new Date(),
        timezone = 'Asia/Kolkata'
    ): Promise<ShiftScheduleResolution> {
        const companyDate = TimezoneUtils.formatDateInTimezone(punchTime, timezone);
        let todayShift = await EmployeeShiftAssignmentService.resolveEmployeeShiftForDate(companyId, employeeId, companyDate);

        if (!todayShift) {
            return {
                shift: null,
                shiftId: null,
                shiftName: null,
                shiftCode: null,
                cycleDate: companyDate,
                scheduledStartTime: null,
                scheduledEndTime: null,
                scheduledWorkingMinutes: 0,
                gracePeriodMinutes: 0,
                earlyCheckoutGraceMinutes: 0,
                overtimeThresholdMinutes: 0,
                isOvernight: false,
                isAssigned: false,
            };
        }

        const tzOf = (sh: ResolvedEmployeeShift) => (isValidTimezone(sh.timezone) ? sh.timezone : timezone);

        // The calendar date in the shift's timezone may differ from the company's
        let todayKey = TimezoneUtils.formatDateInTimezone(punchTime, tzOf(todayShift));
        if (todayKey !== companyDate) {
            todayShift = (await EmployeeShiftAssignmentService.resolveEmployeeShiftForDate(companyId, employeeId, todayKey)) || todayShift;
            todayKey = TimezoneUtils.formatDateInTimezone(punchTime, tzOf(todayShift));
        }

        const cycle = (sh: ResolvedEmployeeShift, dateKey: string) => {
            const tz = tzOf(sh);
            const start = TimezoneUtils.constructDateTimeInTimezone(dateKey, sh.startTime || '09:00', tz);
            const endDateKey = sh.crossesMidnight ? TimezoneUtils.addDaysToDateString(dateKey, 1) : dateKey;
            const end = TimezoneUtils.constructDateTimeInTimezone(endDateKey, sh.endTime || '17:30', tz);
            return { shift: sh, dateKey, start, end };
        };

        let chosen = cycle(todayShift, todayKey);

        const yesterdayKey = TimezoneUtils.addDaysToDateString(todayKey, -1);
        const yesterdayShift = await EmployeeShiftAssignmentService.resolveEmployeeShiftForDate(companyId, employeeId, yesterdayKey);
        if (yesterdayShift?.crossesMidnight) {
            const prev = cycle(yesterdayShift, yesterdayKey);
            const t = punchTime.getTime();
            if (t <= prev.end.getTime() + OVERNIGHT_TAIL_MS) {
                const sinceEnd = t - prev.end.getTime(); // negative while the night shift is still running
                const untilStart = chosen.start.getTime() - t;
                if (sinceEnd <= 0 || untilStart > OVERNIGHT_TAIL_MS || sinceEnd <= untilStart) chosen = prev;
            }
        }

        const sh = chosen.shift;
        const spanMinutes = Math.max(0, Math.round((chosen.end.getTime() - chosen.start.getTime()) / 60000));

        return {
            shift: sh,
            shiftId: sh.shiftId ? new Types.ObjectId(sh.shiftId) : null,
            shiftName: sh.name || null,
            shiftCode: sh.code || null,
            cycleDate: chosen.dateKey,
            scheduledStartTime: chosen.start,
            scheduledEndTime: chosen.end,
            scheduledWorkingMinutes: Math.max(0, spanMinutes - (sh.breakDurationMinutes || 0)),
            gracePeriodMinutes: sh.gracePeriodMinutes ?? 0,
            earlyCheckoutGraceMinutes: sh.earlyCheckoutGracePeriodMinutes ?? 0,
            overtimeThresholdMinutes: Math.max(0, sh.overtimeThresholdMinutes ?? 0),
            isOvernight: !!sh.crossesMidnight,
            // The company default shift is a real schedule; only the "no default configured" fallback is not.
            isAssigned: sh.source ? sh.source !== 'FALLBACK' : sh.isAssigned,
        };
    }

    /**
     * The day off that applies on dateStr. With employeeId it respects scope (shift / team / designation)
     * and optional-holiday picks; without it only company-wide holidays count. Drafts never count.
     */
    static async resolveHoliday(
        companyId: string,
        dateStr: string,
        employeeId?: string | null,
        shiftId?: string | null
    ): Promise<ResolvedHoliday | null> {
        const { holiday } = await HolidayResolver.resolveDay(companyId, employeeId || null, dateStr, shiftId);
        return (holiday as ResolvedHoliday) || null;
    }

    /**
     * Holiday + week-off for one person on one date, in one call. Use this everywhere a day's status is worked out.
     */
    static async resolveDayContext(
        companyId: string,
        employeeId: string | null,
        dateStr: string,
        shift: ResolvedEmployeeShift | null
    ): Promise<DayContext> {
        const day = await HolidayResolver.resolveDay(companyId, employeeId, dateStr, shift?.shiftId || null);
        const isWorkingDayOverride = !!day.workingDay;
        return {
            holiday: (day.holiday as ResolvedHoliday) || null,
            isWeekOff: isWorkingDayOverride ? false : this.resolveWeekOff(dateStr, shift),
            isWorkingDayOverride,
        };
    }

    /**
     * Resolves whether an employee has an Approved Leave covering dateStr.
     */
    static async resolveLeave(
        companyId: string,
        employeeId: string,
        dateStr: string
    ): Promise<ILeaveRequestDocument | null> {
        const leave = await LeaveRequest.findOne({
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(employeeId),
            status: LeaveStatus.APPROVED,
            startDate: { $lte: dateStr },
            endDate: { $gte: dateStr },
        }).lean();

        return leave as ILeaveRequestDocument | null;
    }

    /**
     * Resolves whether a given date is a Week-Off day based on shift working days.
     */
    static resolveWeekOff(
        dateStr: string,
        shift: Pick<ResolvedEmployeeShift, 'workingDays' | 'weekOffRules' | 'rotation'> | null
    ): boolean {
        // Weekdays, nth-weekday rules (2nd/4th Saturday...) and rotations: see shifts/work-schedule.ts
        return !isScheduledWorkingDay(shift, dateStr);
    }

    /**
     * Calculates late arrival minutes against scheduled start time and grace minutes.
     * Defined rule: lateMinutes = max(0, actualCheckIn - (scheduledShiftStart + gracePeriod))
     * Applied only when the employee has an applicable shift and valid check-in.
     * Grace period of 0 is fully supported.
     */
    static calculateLateMinutes(
        checkInTime: Date | null,
        scheduledStartTime: Date | null,
        graceMinutes: number = 0
    ): {
        lateMinutes: number;
        minutesPastScheduledStart: number;
        punchStatus: PunchStatus;
        gracePeriodMinutes: number;
    } {
        if (!checkInTime || !scheduledStartTime) {
            return {
                lateMinutes: 0,
                minutesPastScheduledStart: 0,
                punchStatus: 'ON_TIME',
                gracePeriodMinutes: graceMinutes || 0,
            };
        }

        const checkInMs = checkInTime.getTime();
        const startMs = scheduledStartTime.getTime();
        const gracePeriod = Math.max(0, graceMinutes || 0);
        const graceMs = gracePeriod * 60 * 1000;
        const graceThresholdMs = startMs + graceMs;

        const minutesPastScheduledStart = Math.max(
            0,
            Math.round((checkInMs - startMs) / (60 * 1000))
        );

        if (checkInMs > graceThresholdMs) {
            const lateMinutes = Math.max(
                0,
                Math.round((checkInMs - graceThresholdMs) / (60 * 1000))
            );
            return {
                lateMinutes,
                minutesPastScheduledStart,
                punchStatus: 'LATE',
                gracePeriodMinutes: gracePeriod,
            };
        }

        return {
            lateMinutes: 0,
            minutesPastScheduledStart,
            punchStatus: 'ON_TIME',
            gracePeriodMinutes: gracePeriod,
        };
    }

    /**
     * Calculates early departure and overtime minutes on check-out.
     * Defined rule: earlyDepartureMinutes = max(0, scheduledShiftEnd - actualCheckOut)
     * Calculated only when there is a valid completed checkout and scheduled shift end.
     * If checked out after scheduled end, earlyDepartureMinutes is 0.
     */
    static calculateEarlyLeaveAndOvertime(
        checkOutTime: Date | null,
        scheduledEndTime: Date | null,
        earlyCheckoutGraceMinutes: number = 0,
        overtimeThresholdMinutes: number = 0
    ): {
        earlyLeaveMinutes: number;
        overtimeMinutes: number;
        checkoutStatus: CheckoutStatus;
        earlyCheckoutGraceMinutes: number;
    } {
        if (!checkOutTime || !scheduledEndTime) {
            return {
                earlyLeaveMinutes: 0,
                overtimeMinutes: 0,
                checkoutStatus: 'ON_TIME',
                earlyCheckoutGraceMinutes: earlyCheckoutGraceMinutes || 0,
            };
        }

        const checkOutMs = checkOutTime.getTime();
        const endMs = scheduledEndTime.getTime();
        const earlyGrace = Math.max(0, earlyCheckoutGraceMinutes || 0);
        const earlyThresholdMs = endMs - earlyGrace * 60 * 1000;

        let earlyLeaveMinutes = 0;
        let overtimeMinutes = 0;
        let checkoutStatus: CheckoutStatus = 'ON_TIME';

        if (checkOutMs < earlyThresholdMs) {
            checkoutStatus = 'EARLY_OUT';
            earlyLeaveMinutes = Math.max(
                0,
                Math.round((endMs - checkOutMs) / (60 * 1000))
            );
        } else if (checkOutMs > endMs) {
            // Staying on counts as overtime only once it passes the shift's threshold; then all of it counts.
            const extra = Math.max(0, Math.round((checkOutMs - endMs) / (60 * 1000)));
            if (extra > 0 && extra >= Math.max(0, overtimeThresholdMinutes || 0)) {
                checkoutStatus = 'OVERTIME';
                overtimeMinutes = extra;
            }
        }

        return {
            earlyLeaveMinutes,
            overtimeMinutes,
            checkoutStatus,
            earlyCheckoutGraceMinutes: earlyGrace,
        };
    }

    /**
     * Calculates net worked minutes between firstCheckIn and lastCheckOut minus break duration.
     * Rejects reversed or invalid timestamps.
     */
    static calculateWorkedMinutes(
        firstCheckIn: Date | null,
        lastCheckOut: Date | null,
        breakMinutes: number = 0
    ): number {
        if (!firstCheckIn || !lastCheckOut) return 0;
        const diffMs = lastCheckOut.getTime() - firstCheckIn.getTime();
        if (diffMs < 0) return 0; // Reversed timestamps rejected

        const diffMinutes = Math.round(diffMs / (60 * 1000));
        return Math.max(0, diffMinutes - (breakMinutes || 0));
    }

    /**
     * Non-overlapping interval accumulator to calculate net working time without double-counting.
     */
    static calculateIntervalsWorkedMinutes(
        intervals: WorkInterval[]
    ): { elapsedMinutes: number; breakMinutes: number; netWorkedMinutes: number } {
        if (!intervals || intervals.length === 0) {
            return { elapsedMinutes: 0, breakMinutes: 0, netWorkedMinutes: 0 };
        }

        const validIntervals = intervals
            .filter((i) => i.start && i.end && i.end.getTime() >= i.start.getTime())
            .sort((a, b) => a.start.getTime() - b.start.getTime());

        if (validIntervals.length === 0) {
            return { elapsedMinutes: 0, breakMinutes: 0, netWorkedMinutes: 0 };
        }

        const minStart = validIntervals[0].start.getTime();
        const maxEnd = Math.max(...validIntervals.map((i) => i.end!.getTime()));
        const elapsedMinutes = Math.round((maxEnd - minStart) / (60 * 1000));

        let breakMinutes = 0;
        const workSegments: Array<{ start: number; end: number }> = [];

        for (const item of validIntervals) {
            const s = item.start.getTime();
            const e = item.end!.getTime();
            if (item.isBreak) {
                breakMinutes += Math.round((e - s) / (60 * 1000));
            } else {
                workSegments.push({ start: s, end: e });
            }
        }

        // Merge overlapping work segments
        let mergedWorkMs = 0;
        if (workSegments.length > 0) {
            let currentStart = workSegments[0].start;
            let currentEnd = workSegments[0].end;

            for (let i = 1; i < workSegments.length; i++) {
                const seg = workSegments[i];
                if (seg.start <= currentEnd) {
                    currentEnd = Math.max(currentEnd, seg.end);
                } else {
                    mergedWorkMs += currentEnd - currentStart;
                    currentStart = seg.start;
                    currentEnd = seg.end;
                }
            }
            mergedWorkMs += currentEnd - currentStart;
        }

        const netWorkedMinutes = Math.max(0, Math.round(mergedWorkMs / (60 * 1000)));

        return {
            elapsedMinutes,
            breakMinutes,
            netWorkedMinutes,
        };
    }

    /**
     * Pure calculation engine to derive the canonical AttendanceStatus based on all business criteria.
     * Precedence: Holiday (worked → Present) -> Approved Leave -> Week Off -> Half-day holiday -> Present / Half Day -> Absent / Pending.
     * If employee has no assigned shift, absence is NOT assigned before confirmation.
     */
    static calculateAttendanceStatus(input: AttendanceStatusEvaluationInput): AttendanceStatus {
        const {
            hasCheckIn,
            workedMinutes,
            halfDayThresholdMinutes,
            leave,
            holiday,
            isWeekOff,
            isShiftConcluded,
            hasAssignedShift = true,
        } = input;

        // 1. Full-day holiday: off, unless they worked it (then it counts as worked; comp-off may follow)
        if (holiday && !holiday.isHalfDay) {
            return hasCheckIn ? AttendanceStatus.PRESENT : AttendanceStatus.HOLIDAY;
        }

        // 2. Approved Full-day Leave precedence
        if (leave && leave.durationType !== 'HALF_DAY') {
            return AttendanceStatus.LEAVE;
        }

        // 3. Approved Half-day Leave precedence
        if (leave && leave.durationType === 'HALF_DAY') {
            return AttendanceStatus.HALF_DAY;
        }

        // 4. Week-Off precedence (if employee did not punch in)
        if (isWeekOff && !hasCheckIn) {
            return AttendanceStatus.WEEK_OFF;
        }

        // 4b. Half-day holiday: only half the shift is owed
        if (holiday?.isHalfDay) {
            if (hasCheckIn) return AttendanceStatus.PRESENT;
            return isShiftConcluded ? AttendanceStatus.HALF_DAY : AttendanceStatus.HOLIDAY;
        }

        // 5. Check-in event exists
        if (hasCheckIn) {
            if (workedMinutes > 0 && workedMinutes < halfDayThresholdMinutes && isShiftConcluded) {
                return AttendanceStatus.HALF_DAY;
            }
            return AttendanceStatus.PRESENT;
        }

        // 6. No check-in event
        if (isShiftConcluded) {
            // Only mark absent if the employee has a designated working shift on this day
            if (hasAssignedShift) {
                return AttendanceStatus.ABSENT;
            }
            return AttendanceStatus.PENDING;
        }

        return AttendanceStatus.PENDING;
    }
}
