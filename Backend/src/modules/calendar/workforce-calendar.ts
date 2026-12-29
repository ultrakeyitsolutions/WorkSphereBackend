/**
 * Pure rules of the workforce calendar (no queries), so they can be tested on their own.
 *
 * They follow attendance: a full-day holiday beats everything, a WORKING_DAY entry turns a
 * weekly off into a working day, and otherwise the shift's own pattern decides.
 */
import type { HolidayDay } from '../attendance/holiday-resolver';
import { isScheduledWorkingDay, WorkSchedulePattern } from '../shifts/work-schedule';

export type DayKind = 'working' | 'holiday' | 'weekly_off';
export type ShiftPeriod = 'morning' | 'afternoon' | 'night';

/** What a person is doing on a day. */
export type ScheduleStatus = 'scheduled' | 'on_leave' | 'leave_pending' | 'off';
export const SCHEDULE_STATUSES: ScheduleStatus[] = ['scheduled', 'on_leave', 'leave_pending', 'off'];

export const SHIFT_PERIODS: ShiftPeriod[] = ['morning', 'afternoon', 'night'];

export function dayKind(pattern: WorkSchedulePattern | null | undefined, date: string, day: HolidayDay | undefined): DayKind {
    if (day?.holiday && !day.holiday.isHalfDay) return 'holiday';
    if (day?.workingDay) return 'working';
    return isScheduledWorkingDay(pattern, date) ? 'working' : 'weekly_off';
}

/** Morning starts 04:00-11:59, afternoon 12:00-16:59, night from 17:00 or whenever it passes midnight. */
export function shiftPeriod(shift: { startTime: string; endTime: string; crossesMidnight?: boolean }): ShiftPeriod {
    const hour = Number(shift.startTime.slice(0, 2));
    if (shift.crossesMidnight || hour >= 17 || hour < 4) return 'night';
    return hour < 12 ? 'morning' : 'afternoon';
}
