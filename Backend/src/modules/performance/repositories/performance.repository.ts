import { Types } from 'mongoose';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import { HolidayResolver } from '../../attendance/holiday-resolver';
import { isScheduledWorkingDay } from '../../shifts/work-schedule';
import { LeaveRequest } from '../../attendance/leave.model';
import { LeaveStatus } from '../../attendance/attendance.types';
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { EmployeeShiftAssignment } from '../../shifts/employee-shift-assignment.model';
import { Shift } from '../../shifts/shift.model';
import { TimeTracking, TrackingState, IntervalType } from '../../task-tracking/time-tracking.model';
import { Task } from '../../tasks/task.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { CalendarEvent } from '../../calendar/calendar-event.model';
import { TaskActivity } from '../../task-activities/task-activity.model';
import {
    resolveTaskStatusSets,
    taskCompletedAt,
    taskDueAt,
    TaskStatusSets,
} from '../../dashboard/utils/dashboard-metrics';
import {
    AttendanceMetricsDto,
    MeetingMetricsDto,
    PerformancePeriod,
    ProjectMetricsDto,
    TaskMetricsDto,
    TimeTrackingMetricsDto,
} from '../performance.types';
import { IntervalUtil, TimeInterval } from '../utils/interval.util';
import { DateRangeUtil } from '../utils/date-range.util';

const MS_PER_MIN = 60_000;
const DEFAULT_WORKING_DAYS = [1, 2, 3, 4, 5]; // Mon-Fri, same default as the attendance module
const ACTIVE_TRACKING_STATES = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];
/** A tracking session cannot reasonably run longer than this; bounds the overlap query. */
const MAX_SESSION_SPAN_MS = 31 * 24 * 60 * MS_PER_MIN;

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));

const pctOrNull = (part: number, whole: number) =>
    whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : null;

/**
 * Splits a total of whole minutes across days in proportion to each day's milliseconds
 * (largest-remainder method), so the per-day values always sum exactly to the total.
 */
export function distributeMinutes(msByDay: Map<string, number>, totalMinutes: number): Map<string, number> {
    const totalMs = [...msByDay.values()].reduce((a, b) => a + b, 0);
    const out = new Map<string, number>();
    if (totalMs <= 0 || totalMinutes <= 0) {
        for (const k of msByDay.keys()) out.set(k, 0);
        return out;
    }
    const exact = [...msByDay.entries()].map(([k, ms]) => ({ k, v: (ms / totalMs) * totalMinutes }));
    let assigned = 0;
    for (const e of exact) {
        const f = Math.floor(e.v);
        out.set(e.k, f);
        assigned += f;
    }
    exact
        .sort((a, b) => (b.v - Math.floor(b.v)) - (a.v - Math.floor(a.v)))
        .slice(0, totalMinutes - assigned)
        .forEach((e) => out.set(e.k, (out.get(e.k) || 0) + 1));
    return out;
}

/** Adds the part of [start, end) that falls on each calendar day (period timezone) to `byDay`. */
function addSplitByDay(byDay: Map<string, number>, start: Date, end: Date, period: PerformancePeriod) {
    let cur = start;
    while (cur < end) {
        const key = DateRangeUtil.dateKey(cur, period);
        const next = DateRangeUtil.startOfNextDay(key, period);
        const segEnd = next < end ? next : end;
        byDay.set(key, (byDay.get(key) || 0) + (segEnd.getTime() - cur.getTime()));
        cur = segEnd;
    }
}

export interface AttendanceDay {
    date: string;
    kind: 'PRESENT' | 'HALF_DAY' | 'ABSENT' | 'LEAVE' | 'HOLIDAY' | 'WEEK_OFF' | 'NOT_YET';
    minutes: number;
}

export class PerformanceRepository {
    // ── Attendance ─────────────────────────────────────────────────────────────

    /**
     * Attendance for the elapsed days of the period.
     *
     * Each day is classified with the attendance module's precedence:
     *   stored record (with a check-in → present/half day; HOLIDAY / WEEK_OFF / LEAVE / ABSENT as stored)
     *   otherwise derived: holiday → full-day approved leave → shift week-off → absent.
     * Today without a check-in is NOT counted as expected yet (the day is not over).
     * Worked minutes come from the record's `actual.workedMinutes`; today's still-open
     * check-in is measured live up to now. Past records without a check-out keep their
     * stored value (never estimated).
     */
    public static async getAttendanceMetrics(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        now: Date = new Date()
    ): Promise<{ metrics: AttendanceMetricsDto; days: AttendanceDay[]; rawLogs: any[] }> {
        const dates = DateRangeUtil.elapsedDates(period);
        const empty: AttendanceMetricsDto = {
            totalDaysInRange: 0,
            expectedWorkingDays: 0,
            checkedInDays: 0,
            halfDays: 0,
            absentDays: 0,
            leaveDays: 0,
            holidayDays: 0,
            weekOffDays: 0,
            totalCheckedInMinutes: 0,
            averageCheckedInMinutesPerDay: 0,
            attendanceRatePercentage: null,
        };
        if (dates.length === 0) return { metrics: empty, days: [], rawLogs: [] };

        const cId = oid(companyId);
        const uId = oid(userId);
        const first = dates[0];
        const last = dates[dates.length - 1];
        const lastDayEnd = new Date(DateRangeUtil.startOfNextDay(last, period).getTime() - 1);

        const [records, leaves, assignments, fallbackShift] = await Promise.all([
            Attendance.find({ companyId: cId, employeeId: uId, date: { $gte: first, $lte: last } }).lean(),
            LeaveRequest.find({
                companyId: cId,
                employeeId: uId,
                status: LeaveStatus.APPROVED,
                startDate: { $lte: last },
                endDate: { $gte: first },
            })
                .select('startDate endDate durationType')
                .lean(),
            EmployeeShiftAssignment.find({
                companyId: cId,
                employeeId: uId,
                status: { $in: ['ACTIVE', 'SCHEDULED', 'EXPIRED'] }, // expired = past days still worked that shift
                effectiveFrom: { $lte: lastDayEnd },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: period.from } }],
            })
                .populate('shiftId', 'workingDays weekOffRules rotation isActive')
                .sort({ effectiveFrom: -1 })
                .lean(),
            Shift.findOne({ companyId: cId, isDefault: true, isActive: true }).select('workingDays weekOffRules rotation').lean()
                .then((s) => s || Shift.findOne({ companyId: cId, isActive: true }).sort({ createdAt: 1 }).select('workingDays weekOffRules rotation').lean()),
        ]);

        const recordsByDate = new Map<string, any[]>();
        for (const r of records as any[]) {
            const list = recordsByDate.get(r.date) || [];
            list.push(r);
            recordsByDate.set(r.date, list);
        }


        const leaveOn = (d: string) =>
            (leaves as any[]).find((l) => l.startDate <= d && l.endDate >= d) || null;

        const fallbackPattern: any = fallbackShift || { workingDays: DEFAULT_WORKING_DAYS };
        // Assignments are sorted newest effectiveFrom first, matching resolveEmployeeShift().
        const shiftOn = (d: string): any => {
            const a = (assignments as any[]).find((x) => {
                const s: any = x.shiftId;
                if (!s?.isActive) return false;
                const fromKey = DateRangeUtil.dateKey(new Date(x.effectiveFrom), period);
                const toKey = x.effectiveTo ? DateRangeUtil.dateKey(new Date(x.effectiveTo), period) : null;
                return fromKey <= d && (!toKey || toKey >= d);
            });
            return a?.shiftId || fallbackPattern;
        };

        // Holidays that apply to this person (published, scoped, optional picks, yearly repeats)
        const holidayDays = await HolidayResolver.forEmployeeRange(String(companyId), String(userId), first, last, (d) => {
            const sh = shiftOn(d);
            return sh?._id ? String(sh._id) : null;
        });
        const isHoliday = (d: string) => {
            const h = holidayDays.get(d)?.holiday;
            return !!h && !h.isHalfDay;
        };
        const isWeekOffOn = (d: string) => !holidayDays.get(d)?.workingDay && !isScheduledWorkingDay(shiftOn(d), d);

        const days: AttendanceDay[] = [];
        const m = { ...empty, totalDaysInRange: dates.length };

        for (const d of dates) {
            const recs = recordsByDate.get(d) || [];
            const withCheckIn = recs.filter((r) => r.actual?.firstCheckIn);
            const status: string | undefined = recs[0]?.status;

            if (withCheckIn.length > 0) {
                let minutes = 0;
                for (const r of withCheckIn) {
                    const stored = Math.max(0, Math.round(r.actual?.workedMinutes || 0));
                    const open = !r.actual?.lastCheckOut || new Date(r.actual.lastCheckOut) < new Date(r.actual.firstCheckIn);
                    if (open && d === period.todayDate) {
                        const live = Math.round((now.getTime() - new Date(r.actual.firstCheckIn).getTime()) / MS_PER_MIN);
                        minutes += Math.max(stored, live, 0);
                    } else {
                        minutes += stored;
                    }
                }
                const kind = recs.some((r) => r.status === AttendanceStatus.HALF_DAY) ? 'HALF_DAY' : 'PRESENT';
                days.push({ date: d, kind, minutes });
                continue;
            }

            let kind: AttendanceDay['kind'];
            if (status === AttendanceStatus.HOLIDAY) kind = 'HOLIDAY';
            else if (status === AttendanceStatus.WEEK_OFF) kind = 'WEEK_OFF';
            else if (status === AttendanceStatus.LEAVE) kind = 'LEAVE';
            else if (status === AttendanceStatus.ABSENT) kind = 'ABSENT';
            else if (isHoliday(d)) kind = 'HOLIDAY';
            else if (leaveOn(d)) kind = 'LEAVE'; // full or half-day approved leave without a check-in
            else if (isWeekOffOn(d)) kind = 'WEEK_OFF';
            else if (d === period.todayDate) kind = 'NOT_YET';
            else kind = 'ABSENT';
            days.push({ date: d, kind, minutes: 0 });
        }

        for (const day of days) {
            switch (day.kind) {
                case 'PRESENT': m.checkedInDays++; break;
                case 'HALF_DAY': m.checkedInDays++; m.halfDays++; break;
                case 'ABSENT': m.absentDays++; break;
                case 'LEAVE': m.leaveDays++; break;
                case 'HOLIDAY': m.holidayDays++; break;
                case 'WEEK_OFF': m.weekOffDays++; break;
                default: break;
            }
            m.totalCheckedInMinutes += day.minutes;
        }
        m.expectedWorkingDays = m.checkedInDays + m.absentDays;
        m.averageCheckedInMinutesPerDay = m.checkedInDays > 0 ? Math.round(m.totalCheckedInMinutes / m.checkedInDays) : 0;
        m.attendanceRatePercentage = pctOrNull(m.checkedInDays, m.expectedWorkingDays);

        return { metrics: m, days, rawLogs: records as any[] };
    }

    // ── Time tracking ──────────────────────────────────────────────────────────

    /**
     * Tracked time from WORK / BREAK / HOLD intervals, clipped to [period.from, period.effectiveTo].
     * A still-running interval of an active session runs until now. Legacy sessions without
     * intervals contribute their `workedSeconds` at their start time.
     */
    public static async getTimeTrackingMetrics(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        now: Date = new Date()
    ): Promise<{ metrics: TimeTrackingMetricsDto; workMinutesByDay: Map<string, number>; rawLogs: any[] }> {
        const from = period.from;
        const to = period.effectiveTo;

        const sessions = await TimeTracking.find({
            companyId: oid(companyId),
            userId: oid(userId),
            startedAt: { $lte: to, $gte: new Date(from.getTime() - MAX_SESSION_SPAN_MS) },
            $or: [{ endedAt: null }, { endedAt: { $gte: from } }],
        })
            .populate('taskId', 'title taskNumber')
            .sort({ startedAt: -1 })
            .lean();

        const ms = { WORK: 0, BREAK: 0, HOLD: 0 };
        const workByDay = new Map<string, number>();
        const workIntervals: TimeInterval[] = [];

        const clip = (s: Date, e: Date) => {
            const cs = s < from ? from : s;
            const ce = e > to ? to : e;
            return ce > cs ? { start: cs, end: ce } : null;
        };

        for (const session of sessions as any[]) {
            const intervals: any[] = Array.isArray(session.intervals) ? session.intervals : [];
            const isActive = ACTIVE_TRACKING_STATES.includes(session.state);

            if (intervals.length === 0) {
                // Legacy session: only total seconds are known; attribute them to the start time.
                const secs = session.workedSeconds || 0;
                const start = session.startedAt ? new Date(session.startedAt) : null;
                if (secs > 0 && start && start >= from && start <= to) {
                    const end = new Date(start.getTime() + secs * 1000);
                    ms.WORK += secs * 1000;
                    const key = DateRangeUtil.dateKey(start, period);
                    workByDay.set(key, (workByDay.get(key) || 0) + secs * 1000);
                    workIntervals.push({ start, end });
                }
                continue;
            }

            for (const iv of intervals) {
                if (!iv.startedAt) continue;
                const end = iv.endedAt ? new Date(iv.endedAt) : isActive ? now : null;
                if (!end) continue; // open interval on a finished session: end unknown, not counted
                const c = clip(new Date(iv.startedAt), end);
                if (!c) continue;
                const dur = c.end.getTime() - c.start.getTime();
                if (iv.type === IntervalType.WORK) {
                    ms.WORK += dur;
                    addSplitByDay(workByDay, c.start, c.end, period);
                    workIntervals.push(c);
                } else if (iv.type === IntervalType.BREAK) {
                    ms.BREAK += dur;
                } else if (iv.type === IntervalType.HOLD) {
                    ms.HOLD += dur;
                }
            }
        }

        const workMinutes = Math.round(ms.WORK / MS_PER_MIN);
        const breakMinutes = Math.round(ms.BREAK / MS_PER_MIN);
        const holdMinutes = Math.round(ms.HOLD / MS_PER_MIN);
        const workMinutesByDay = distributeMinutes(workByDay, workMinutes);
        const trackedDays = [...workByDay.values()].filter((v) => v > 0).length;

        return {
            metrics: {
                totalTrackedMinutes: workMinutes + breakMinutes + holdMinutes,
                workMinutes,
                breakMinutes,
                holdMinutes,
                netProductiveMinutes: IntervalUtil.calculateNetMinutes(workIntervals),
                trackedDays,
                avgDailyTrackedMinutes: trackedDays > 0 ? Math.round(workMinutes / trackedDays) : 0,
            },
            workMinutesByDay,
            rawLogs: sessions as any[],
        };
    }

    // ── Tasks ──────────────────────────────────────────────────────────────────

    /**
     * Filter for tasks in scope of the period: assigned to the user, not archived, not cancelled,
     * created on/before the period end, and not already completed before the period start.
     * Completion uses the shared dashboard definition (completedDate, else a completed status).
     */
    public static taskScopeFilter(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        s: TaskStatusSets
    ) {
        return {
            companyId: oid(companyId),
            assignedToId: oid(userId),
            isArchived: { $ne: true },
            createdAt: { $lte: period.to },
            statusId: { $nin: s.cancelledIds },
            $or: [
                { completedDate: { $gte: period.from } },
                { completedDate: null, statusId: { $nin: s.completedIds } },
                { completedDate: null, statusId: { $in: s.completedIds }, updatedAt: { $gte: period.from } },
            ],
        };
    }

    public static async getTaskMetrics(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        now: Date = new Date()
    ): Promise<{ metrics: TaskMetricsDto; completedByDay: Map<string, number> }> {
        const s = await resolveTaskStatusSets(oid(companyId));
        const tasks = await Task.find(this.taskScopeFilter(companyId, userId, period, s))
            .select('statusId completedDate updatedAt dueDate deliveryDate createdAt')
            .lean();

        const overdueAt = period.to < now ? period.to : now;
        const inProgressIds = new Set(s.inProgressIds.map(String));
        const completedByDay = new Map<string, number>();

        let completed = 0;
        let inProgress = 0;
        let pending = 0;
        let overdue = 0;

        for (const t of tasks as any[]) {
            const doneAt = taskCompletedAt(t, s);
            if (doneAt && doneAt >= period.from && doneAt <= period.to) {
                completed++;
                const key = DateRangeUtil.dateKey(doneAt, period);
                completedByDay.set(key, (completedByDay.get(key) || 0) + 1);
                continue;
            }
            // Open at the end of the period
            if (t.statusId && inProgressIds.has(String(t.statusId))) inProgress++;
            else pending++;
            const due = taskDueAt(t);
            if (due && due < overdueAt) overdue++;
        }

        const totalAssigned = tasks.length;
        return {
            metrics: {
                totalAssigned,
                completed,
                inProgress,
                pending,
                overdue,
                completionRatePercentage: pctOrNull(completed, totalAssigned),
            },
            completedByDay,
        };
    }

    public static async getDetailedTasks(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        pageVal = 1,
        limitVal = 25
    ) {
        const page = Math.max(1, pageVal || 1);
        const limit = Math.min(100, Math.max(1, limitVal || 25));
        const s = await resolveTaskStatusSets(oid(companyId));
        const filter = this.taskScopeFilter(companyId, userId, period, s);

        const [tasks, total] = await Promise.all([
            Task.find(filter)
                .populate('projectId', 'name')
                .populate('statusId', 'name')
                .sort({ updatedAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            Task.countDocuments(filter),
        ]);

        return { tasks, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
    }

    // ── Projects ───────────────────────────────────────────────────────────────

    /** Current project memberships (team member or in-charge) in this company. Not period-based. */
    public static async getProjectMetrics(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId
    ): Promise<ProjectMetricsDto> {
        const uId = oid(userId);
        const [teamMemberProjects, inChargeProjects] = await Promise.all([
            ProjectTeamMember.find({ userId: uId }).select('projectId').lean(),
            ProjectInCharge.find({ userId: uId }).select('projectId').lean(),
        ]);

        const projectIds = new Set<string>();
        for (const tm of teamMemberProjects as any[]) projectIds.add(String(tm.projectId));
        for (const ic of inChargeProjects as any[]) projectIds.add(String(ic.projectId));
        if (projectIds.size === 0) return { totalProjects: 0, activeProjects: 0, completedProjects: 0 };

        const projects = await Project.find({
            _id: { $in: [...projectIds].map((id) => oid(id)) },
            companyId: oid(companyId),
            deletedAt: null,
        })
            .select('status')
            .lean();

        let activeProjects = 0;
        let completedProjects = 0;
        for (const p of projects as any[]) {
            if (p.status === ProjectStatus.COMPLETED || p.status === ProjectStatus.ARCHIVED) completedProjects++;
            else activeProjects++;
        }
        return { totalProjects: projects.length, activeProjects, completedProjects };
    }

    // ── Meetings ───────────────────────────────────────────────────────────────

    /** Meetings starting in [from, effectiveTo] the user organized or was invited to and did not decline. */
    public static meetingScopeFilter(companyId: string | Types.ObjectId, userId: string | Types.ObjectId, period: PerformancePeriod) {
        const uId = oid(userId);
        return {
            companyId: oid(companyId),
            startTime: { $gte: period.from, $lte: period.effectiveTo },
            $or: [
                { 'organizer.userId': uId },
                { participants: { $elemMatch: { userId: uId, status: { $ne: 'declined' } } } },
            ],
        };
    }

    public static myMeetingStatus(m: any, userId: string): 'organizer' | 'accepted' | 'pending' | 'tentative' | 'declined' {
        if (String(m.organizer?.userId) === userId) return 'organizer';
        const p = (m.participants || []).find((x: any) => String(x.userId) === userId);
        return (p?.status as any) || 'pending';
    }

    public static async getMeetingMetrics(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod
    ): Promise<{ metrics: MeetingMetricsDto; meetingsByDay: Map<string, number>; rawLogs: any[] }> {
        const meetings = await CalendarEvent.find(this.meetingScopeFilter(companyId, userId, period))
            .sort({ startTime: -1 })
            .lean();

        const uid = String(userId);
        const metrics: MeetingMetricsDto = {
            totalMeetings: meetings.length,
            totalMeetingMinutes: 0,
            organizedCount: 0,
            attendedCount: 0,
            awaitingResponseCount: 0,
        };
        const meetingsByDay = new Map<string, number>();
        let attendedMs = 0;

        for (const m of meetings as any[]) {
            const status = this.myMeetingStatus(m, uid);
            if (status === 'organizer') metrics.organizedCount++;
            else if (status === 'accepted') metrics.attendedCount++;
            else metrics.awaitingResponseCount++;

            if ((status === 'organizer' || status === 'accepted') && m.startTime && m.endTime) {
                attendedMs += Math.max(0, new Date(m.endTime).getTime() - new Date(m.startTime).getTime());
            }
            const key = DateRangeUtil.dateKey(new Date(m.startTime), period);
            meetingsByDay.set(key, (meetingsByDay.get(key) || 0) + 1);
        }
        metrics.totalMeetingMinutes = Math.round(attendedMs / MS_PER_MIN);

        return { metrics, meetingsByDay, rawLogs: meetings as any[] };
    }

    public static async getDetailedMeetings(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod,
        pageVal = 1,
        limitVal = 25
    ) {
        const page = Math.max(1, pageVal || 1);
        const limit = Math.min(100, Math.max(1, limitVal || 25));
        const filter = this.meetingScopeFilter(companyId, userId, period);

        const [meetings, total] = await Promise.all([
            CalendarEvent.find(filter)
                .sort({ startTime: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            CalendarEvent.countDocuments(filter),
        ]);

        const uid = String(userId);
        return {
            meetings: (meetings as any[]).map((m) => ({ ...m, myStatus: this.myMeetingStatus(m, uid) })),
            total,
            page,
            limit,
            pages: Math.max(1, Math.ceil(total / limit)),
        };
    }

    // ── Timeline sources ───────────────────────────────────────────────────────

    public static async getTaskActivities(
        companyId: string | Types.ObjectId,
        userId: string | Types.ObjectId,
        period: PerformancePeriod
    ): Promise<any[]> {
        return TaskActivity.find({
            companyId: oid(companyId),
            userId: oid(userId),
            createdAt: { $gte: period.from, $lte: period.effectiveTo },
        })
            .populate('taskId', 'title taskNumber')
            .sort({ createdAt: -1 })
            .lean();
    }
}
