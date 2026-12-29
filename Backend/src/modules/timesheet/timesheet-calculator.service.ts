import { ITimeTracking, IntervalType, TrackingState } from '../task-tracking/time-tracking.model';
import { breakPhrase, isOverLimit, PairedBreak, toMinutes } from '../attendance/breaks/break.rules';
import { ITaskActivity, ActivityType } from '../task-activities/task-activity.model';
import {
    ProductivityMetrics,
    AnomalyRecord,
    AnomalyType,
    AnomalySeverity,
    OvertimeRecord,
    TimesheetHealthSummary,
    TimesheetHealthStatus,
    TimelineEntry,
    TimelineEventKind
} from './timesheet.types';

/** Default working hours per day when the attendance record has no shift schedule */
const DEFAULT_REGULAR_HOURS = 8;

/** Score deducted per anomaly severity */
const ANOMALY_DEDUCTIONS: Record<AnomalySeverity, number> = {
    [AnomalySeverity.HIGH]:   25,
    [AnomalySeverity.MEDIUM]: 15,
    [AnomalySeverity.LOW]:     5
};

const MS_PER_HOUR = 3_600_000;
const ACTIVE_STATES = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];

/**
 * Attendance for one employee on one calendar day, read from the real stored fields
 * (`actual.firstCheckIn`, `actual.lastCheckOut`, `actual.workedMinutes`, `scheduled.workingMinutes`).
 */
export interface DayAttendance {
    attendanceId: string;
    checkIn: Date | null;
    checkOut: Date | null;
    workedMinutes: number;
    scheduledMinutes: number | null;
    /** Times were changed by an admin (attendance adjustment) */
    isEdited?: boolean;
    /** Breaks taken during the day (Take break → Resume work) */
    breaks?: PairedBreak[];
}

/** One calendar day in the company timezone, as UTC instants. */
export interface DayWindow {
    date: string;       // YYYY-MM-DD (company timezone)
    start: Date;        // local 00:00:00.000
    end: Date;          // local 23:59:59.999
}

type BreakSpan = Pick<PairedBreak, 'startedAt' | 'endedAt'>;

/** Milliseconds of [from, to] that are not inside a break (breaks of one person never overlap). */
function msOutsideBreaks(from: number, to: number, breaks: BreakSpan[], now: Date): number {
    if (to <= from) return 0;
    const inside = breaks.reduce(
        (sum, b) => sum + Math.max(0, Math.min((b.endedAt ?? now).getTime(), to) - Math.max(b.startedAt.getTime(), from)), 0
    );
    return Math.max(0, to - from - inside);
}

// ─── TimesheetCalculatorService ──────────────────────────────────────────────

export class TimesheetCalculatorService {

    /** Division-safe percentage, clamped to [0, 100], 1 decimal place. 0 when denominator is 0. */
    static safePercentage(numerator: number, denominator: number): number {
        if (!denominator || denominator <= 0) return 0;
        const v = Math.min(100, Math.max(0, (numerator / denominator) * 100));
        return Math.round(v * 10) / 10;
    }

    /** Convert milliseconds to hours (2 decimal places). */
    static msToHours(ms: number): number {
        return Math.round((ms / MS_PER_HOUR) * 100) / 100;
    }

    /**
     * Milliseconds of WORK and BREAK/HOLD time inside [from, to], for a set of sessions.
     * Each interval is clipped to the window, so a session that crosses midnight is split
     * between days and is never counted twice. An open interval runs until "now" only while
     * its session is still active; for a finished session it ends at the session's end.
     * Time inside `breaks` is left out: it is counted once, as break time.
     */
    static clippedIntervalMs(
        sessions: ITimeTracking[],
        from: Date,
        to: Date,
        now: Date,
        breaks: BreakSpan[] = []
    ): { workMs: number; breakMs: number } {
        const winStart = from.getTime();
        const winEnd = Math.min(to.getTime(), now.getTime());
        let workMs = 0;
        let breakMs = 0;
        if (winEnd <= winStart) return { workMs, breakMs };

        for (const session of sessions) {
            const isActive = ACTIVE_STATES.includes(session.state);
            for (const interval of session.intervals || []) {
                const start = new Date(interval.startedAt).getTime();
                let end: number;
                if (interval.endedAt) end = new Date(interval.endedAt).getTime();
                else if (isActive) end = now.getTime();
                else end = session.endedAt ? new Date(session.endedAt).getTime() : start;

                const overlap = msOutsideBreaks(Math.max(start, winStart), Math.min(end, winEnd), breaks, now);
                if (overlap <= 0) continue;
                if (interval.type === IntervalType.WORK) workMs += overlap;
                else breakMs += overlap; // BREAK and HOLD
            }
        }
        return { workMs, breakMs };
    }

    /**
     * Metrics for one user on one calendar day.
     *
     *   productionHours = WORK intervals inside the day
     *   breakHours      = breaks taken that day + BREAK / HOLD timer intervals outside those breaks
     *   totalWorkHours  = time present that day:
     *                       checked out           → attendance worked minutes (or check-out − check-in)
     *                       still checked in today → now − check-in − breaks so far
     *                       never checked out (past day) → tracked time only (flagged as an anomaly)
     *                       no attendance          → tracked time (production + timer pauses)
     *                     and never less than production + timer pauses. Breaks are never part of it.
     *                     With a project filter: production + timer pauses on that project only.
     *   idleHours       = totalWorkHours − production − timer pauses
     *   overtimeHours   = totalWorkHours − scheduled shift hours (default 8h); 0 with a project filter
     *   productivityScore = production / totalWorkHours × 100
     */
    static calculateDayMetrics(
        attendance: DayAttendance | null,
        sessions: ITimeTracking[],
        day: DayWindow,
        now: Date = new Date(),
        isProjectFiltered: boolean = false,
        breaks: BreakSpan[] = attendance?.breaks || []
    ): ProductivityMetrics {
        const { workMs, breakMs: pausedMs } = TimesheetCalculatorService.clippedIntervalMs(sessions, day.start, day.end, now, breaks);
        const trackedMs = workMs + pausedMs;
        let takenBreakMs = 0;

        let presentMs = trackedMs;
        let regularHours = DEFAULT_REGULAR_HOURS;

        if (!isProjectFiltered && attendance?.checkIn) {
            if (attendance.scheduledMinutes && attendance.scheduledMinutes > 0) {
                regularHours = attendance.scheduledMinutes / 60;
            }
            const inMs = attendance.checkIn.getTime();
            const isOpenDay = !attendance.checkOut && day.end.getTime() >= now.getTime();
            const until = attendance.checkOut ?? (isOpenDay ? now : null);
            for (const b of attendance.breaks || []) {
                const end = Math.min((b.endedAt ?? until ?? b.startedAt).getTime(), (until ?? b.endedAt ?? b.startedAt).getTime());
                takenBreakMs += Math.max(0, end - Math.max(b.startedAt.getTime(), inMs));
            }
            if (attendance.checkOut) {
                const windowMs = Math.max(0, attendance.checkOut.getTime() - inMs - takenBreakMs);
                presentMs = attendance.workedMinutes > 0 ? attendance.workedMinutes * 60_000 : windowMs;
            } else if (isOpenDay) {
                presentMs = Math.max(0, now.getTime() - inMs - takenBreakMs);
            }
            presentMs = Math.max(presentMs, trackedMs);
        }

        const productionHours = TimesheetCalculatorService.msToHours(workMs);
        const breakHours      = TimesheetCalculatorService.msToHours(pausedMs + takenBreakMs);
        const totalWorkHours  = TimesheetCalculatorService.msToHours(presentMs);
        const idleHours       = TimesheetCalculatorService.msToHours(Math.max(0, presentMs - trackedMs));
        const overtimeHours   = isProjectFiltered
            ? 0
            : TimesheetCalculatorService.calculateOvertime(totalWorkHours, regularHours).overtimeHours;
        const productivityScore = TimesheetCalculatorService.safePercentage(workMs, presentMs);

        return {
            productionHours,
            breakHours,
            idleHours,
            meetingHours: 0,
            efficientHours: 0,
            inefficientHours: 0,
            overtimeHours,
            totalWorkHours,
            productivityScore,
            utilizationPercentage: productivityScore
        };
    }

    /** Returns all-zero metrics. */
    static zeroMetrics(): ProductivityMetrics {
        return {
            productionHours: 0,
            breakHours: 0,
            idleHours: 0,
            meetingHours: 0,
            efficientHours: 0,
            inefficientHours: 0,
            overtimeHours: 0,
            totalWorkHours: 0,
            productivityScore: 0,
            utilizationPercentage: 0
        };
    }

    /** Sum several metric rows; productivity is recomputed from the summed hours (not averaged). */
    static sumMetrics(rows: ProductivityMetrics[]): ProductivityMetrics {
        const r2 = (n: number) => Math.round(n * 100) / 100;
        const acc = rows.reduce(
            (a, m) => {
                a.production += m.productionHours;
                a.brk += m.breakHours;
                a.idle += m.idleHours;
                a.overtime += m.overtimeHours;
                a.total += m.totalWorkHours;
                return a;
            },
            { production: 0, brk: 0, idle: 0, overtime: 0, total: 0 }
        );
        const productivityScore = TimesheetCalculatorService.safePercentage(acc.production, acc.total);
        return {
            productionHours: r2(acc.production),
            breakHours: r2(acc.brk),
            idleHours: r2(acc.idle),
            meetingHours: 0,
            efficientHours: 0,
            inefficientHours: 0,
            overtimeHours: r2(acc.overtime),
            totalWorkHours: r2(acc.total),
            productivityScore,
            utilizationPercentage: productivityScore
        };
    }

    /** Overtime beyond the regular (shift) hours. */
    static calculateOvertime(totalWorkHours: number, regularHours = DEFAULT_REGULAR_HOURS): OvertimeRecord {
        const overtimeHours = Math.max(0, Math.round((totalWorkHours - regularHours) * 100) / 100);
        return { regularHours, overtimeHours, totalWorkHours };
    }

    /** Detect anomalies for a single user-day. */
    static detectAnomalies(
        metrics: ProductivityMetrics,
        attendance: DayAttendance | null,
        sessions: ITimeTracking[],
        activities: ITaskActivity[],
        day: DayWindow,
        now: Date = new Date(),
        isProjectFiltered: boolean = false
    ): AnomalyRecord[] {
        const anomalies: AnomalyRecord[] = [];
        const hasAttendance = !!attendance?.checkIn;
        if (!hasAttendance && metrics.totalWorkHours === 0 && activities.length === 0) return anomalies;

        const anchor = attendance?.checkIn ?? day.start;

        // ── MISSING_CHECKOUT: checked in, never checked out, and the (local) day is over ──
        if (!isProjectFiltered && hasAttendance && !attendance!.checkOut && now > day.end) {
            anomalies.push({
                type: AnomalyType.MISSING_CHECKOUT,
                severity: AnomalySeverity.MEDIUM,
                title: "Didn't check out",
                description: 'Checked in but never checked out, so only task time is counted for this day.',
                timestamp: attendance!.checkIn!.toISOString()
            });
        }

        // ── LONG_BREAK: a break longer than the company allows, or a single BREAK / HOLD timer
        //    interval (outside those breaks) longer than 60 minutes ──
        const taken = attendance?.breaks || [];
        for (const b of isProjectFiltered ? [] : taken) {
            const ms = (b.endedAt ?? attendance?.checkOut ?? (now <= day.end ? now : b.startedAt)).getTime() - b.startedAt.getTime();
            if (!isOverLimit({ ms, limitMinutes: b.limitMinutes })) continue;
            anomalies.push({
                type: AnomalyType.LONG_BREAK,
                severity: AnomalySeverity.MEDIUM,
                title: 'Long break',
                description: `Took ${breakPhrase(b.type)} of ${toMinutes(ms)} minutes (the limit is ${b.limitMinutes}).`,
                timestamp: b.startedAt.toISOString(),
                duration: TimesheetCalculatorService.msToHours(ms)
            });
        }
        const LONG_BREAK_THRESHOLD_MS = 60 * 60 * 1000;
        const dayStart = day.start.getTime();
        const dayEnd = Math.min(day.end.getTime(), now.getTime());
        for (const session of sessions) {
            const isActive = ACTIVE_STATES.includes(session.state);
            for (const interval of session.intervals || []) {
                if (interval.type === IntervalType.WORK) continue;
                const start = new Date(interval.startedAt).getTime();
                const end = interval.endedAt
                    ? new Date(interval.endedAt).getTime()
                    : isActive ? now.getTime() : (session.endedAt ? new Date(session.endedAt).getTime() : start);
                const durationMs = msOutsideBreaks(Math.max(start, dayStart), Math.min(end, dayEnd), taken, now);
                if (durationMs > LONG_BREAK_THRESHOLD_MS) {
                    const durationHours = TimesheetCalculatorService.msToHours(durationMs);
                    anomalies.push({
                        type: AnomalyType.LONG_BREAK,
                        severity: AnomalySeverity.MEDIUM,
                        title: 'Long break',
                        description: `A task was ${interval.type === IntervalType.BREAK ? 'on break' : 'on hold'} for ${durationHours.toFixed(1)}h in one go (more than 1h).`,
                        timestamp: new Date(Math.max(start, dayStart)).toISOString(),
                        duration: durationHours,
                        taskId:    session.taskId?.toString() ?? null,
                        projectId: session.projectId?.toString() ?? null
                    });
                    break; // once per session
                }
            }
        }

        // ── EXCESSIVE_IDLE: idle > 50% of time present (at least 1h present) ──
        if (!isProjectFiltered && metrics.totalWorkHours >= 1 && metrics.idleHours > metrics.totalWorkHours * 0.5) {
            const pct = ((metrics.idleHours / metrics.totalWorkHours) * 100).toFixed(0);
            anomalies.push({
                type: AnomalyType.EXCESSIVE_IDLE,
                severity: AnomalySeverity.HIGH,
                title: 'Mostly idle',
                description: `${metrics.idleHours.toFixed(1)}h of ${metrics.totalWorkHours.toFixed(1)}h at work had no task running (${pct}%).`,
                timestamp: anchor.toISOString(),
                duration: metrics.idleHours
            });
        }

        // ── NO_TASK_ASSIGNED: no task work while present 2h or more ──
        if (!isProjectFiltered && metrics.productionHours === 0 && metrics.totalWorkHours >= 2) {
            anomalies.push({
                type: AnomalyType.NO_TASK_ASSIGNED,
                severity: AnomalySeverity.HIGH,
                title: 'No task time',
                description: `At work for ${metrics.totalWorkHours.toFixed(1)}h but no task timer was started.`,
                timestamp: anchor.toISOString(),
                duration: metrics.totalWorkHours
            });
        }

        // ── EXCESSIVE_HOURS: more than 12h in one day ──
        if (metrics.totalWorkHours > 12) {
            anomalies.push({
                type: AnomalyType.EXCESSIVE_HOURS,
                severity: AnomalySeverity.HIGH,
                title: 'Very long day',
                description: `Worked ${metrics.totalWorkHours.toFixed(1)}h in one day (more than 12h).`,
                timestamp: anchor.toISOString(),
                duration: metrics.totalWorkHours
            });
        }

        // ── FREQUENT_PAUSE_RESUME: more than 5 pauses in the day ──
        const pauseCount = activities.filter(a => a.type === ActivityType.TASK_PAUSED).length;
        if (pauseCount > 5) {
            anomalies.push({
                type: AnomalyType.FREQUENT_PAUSE_RESUME,
                severity: AnomalySeverity.LOW,
                title: 'Many pauses',
                description: `Tasks were paused ${pauseCount} times this day (more than 5).`,
                timestamp: anchor.toISOString()
            });
        }

        return anomalies;
    }

    /** Health for one day: 100 minus deductions per anomaly, clamped to [0, 100]. */
    static calculateHealthSummary(anomalies: AnomalyRecord[]): TimesheetHealthSummary {
        let score = 100;
        for (const anomaly of anomalies) score -= ANOMALY_DEDUCTIONS[anomaly.severity];
        score = Math.max(0, score);
        return { status: TimesheetCalculatorService.healthStatus(score), score, flags: anomalies.length };
    }

    /**
     * Health across a period: the average of the daily health scores on days that had
     * any time or anomalies (so one bad day out of 7 doesn't zero the whole week).
     */
    static calculatePeriodHealth(dailyHealth: TimesheetHealthSummary[], totalFlags: number): TimesheetHealthSummary {
        if (dailyHealth.length === 0) {
            return { status: TimesheetHealthStatus.GOOD, score: 100, flags: totalFlags };
        }
        const score = Math.round(dailyHealth.reduce((a, h) => a + h.score, 0) / dailyHealth.length);
        return { status: TimesheetCalculatorService.healthStatus(score), score, flags: totalFlags };
    }

    private static healthStatus(score: number): TimesheetHealthStatus {
        if (score >= 75) return TimesheetHealthStatus.GOOD;
        if (score >= 50) return TimesheetHealthStatus.ATTENTION;
        return TimesheetHealthStatus.CRITICAL;
    }

    /** Chronological events for one day: check-in/out plus task activity. */
    static buildTimeline(
        attendance: DayAttendance | null,
        activities: (ITaskActivity & { taskTitle?: string; projectName?: string })[],
    ): TimelineEntry[] {
        const entries: TimelineEntry[] = [];

        if (attendance?.checkIn) {
            entries.push({
                timestamp: attendance.checkIn.toISOString(),
                kind: 'CHECK_IN',
                title: 'Checked in',
                description: ''
            });
            if (attendance.checkOut) {
                entries.push({
                    timestamp: attendance.checkOut.toISOString(),
                    kind: 'CHECK_OUT',
                    title: 'Checked out',
                    description: ''
                });
            }
        }
        for (const b of attendance?.breaks || []) {
            entries.push({ timestamp: b.startedAt.toISOString(), kind: 'BREAK_START', title: `Started ${breakPhrase(b.type)}`, description: '' });
            if (b.endedAt) {
                entries.push({
                    timestamp: b.endedAt.toISOString(), kind: 'BREAK_END',
                    title: b.closedBy === 'CHECK_OUT' ? 'Break ended by check-out' : 'Resumed work', description: `${toMinutes(b.ms)} minutes`
                });
            }
        }

        const activityKindMap: Partial<Record<ActivityType, TimelineEventKind>> = {
            [ActivityType.TASK_STARTED]:   'TASK_STARTED',
            [ActivityType.TASK_PAUSED]:    'TASK_PAUSED',
            [ActivityType.TASK_RESUMED]:   'TASK_RESUMED',
            [ActivityType.TASK_HELD]:      'TASK_HELD',
            [ActivityType.TASK_COMPLETED]: 'TASK_COMPLETED',
            [ActivityType.TASK_CANCELLED]: 'TASK_CANCELLED'
        };
        const titleMap: Partial<Record<ActivityType, string>> = {
            [ActivityType.TASK_STARTED]:   'Started task',
            [ActivityType.TASK_PAUSED]:    'Paused task',
            [ActivityType.TASK_RESUMED]:   'Resumed task',
            [ActivityType.TASK_HELD]:      'Put task on hold',
            [ActivityType.TASK_COMPLETED]: 'Completed task',
            [ActivityType.TASK_CANCELLED]: 'Cancelled task'
        };

        for (const activity of activities) {
            const kind = activityKindMap[activity.type];
            if (!kind) continue;
            entries.push({
                timestamp: new Date(activity.createdAt).toISOString(),
                kind,
                title: titleMap[activity.type] ?? activity.type,
                description: activity.content ?? '',
                taskId:      activity.taskId?.toString() ?? null,
                taskTitle:   activity.taskTitle ?? null,
                projectId:   activity.projectId?.toString() ?? null,
                projectName: activity.projectName ?? null
            });
        }

        return entries.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    }
}
