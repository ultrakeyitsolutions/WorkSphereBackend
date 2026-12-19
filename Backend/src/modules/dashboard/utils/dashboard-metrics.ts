/**
 * Shared metric definitions for every dashboard widget (company admin + member).
 *
 * Every widget MUST use these helpers so that "completed", "open", "overdue" etc.
 * mean exactly the same thing on every card and chart.
 *
 * ── Definitions ────────────────────────────────────────────────────────────────
 *  Task in scope   : not archived, belongs to a project that is not deleted,
 *                    archived or cancelled.
 *  Cancelled task  : status name matches cancel / reject / archive / won't do.
 *  Completed task  : not cancelled AND (status name matches complete / done /
 *                    closed / resolved OR completedDate is set).
 *  Open task       : not completed and not cancelled.
 *  Completed at    : completedDate, or updatedAt when the task was moved to a
 *                    completed status without a completedDate (legacy data).
 *  Due date        : dueDate, falling back to deliveryDate.
 *  Overdue task    : open task whose due date is before "now".
 */
import { Types } from 'mongoose';
import { Status } from '../../tasks/status.model';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { TimeTracking, TrackingState, IntervalType } from '../../task-tracking/time-tracking.model';
import { ResolvedDateRange } from '../dashboard.types';
import { DashboardDateRangeService } from '../services/dashboard-date-range.service';

// ── Status classification ───────────────────────────────────────────────────

export const COMPLETED_STATUS_REGEX = /\b(complete|completed|done|closed|resolved|finished|delivered)\b/i;
export const CANCELLED_STATUS_REGEX = /cancel|reject|archive|won'?t\s*do|discard/i;
export const IN_PROGRESS_STATUS_REGEX = /in[\s_-]?progress|doing|ongoing|working|\bactive\b|started/i;
export const REVIEW_STATUS_REGEX = /review|\bqa\b|testing|verif|approval/i;
export const BLOCKED_STATUS_REGEX = /block|on[\s_-]?hold/i;

export interface TaskStatusSets {
    completedIds: Types.ObjectId[];
    cancelledIds: Types.ObjectId[];
    /** completed + cancelled — anything that is no longer open work */
    closedIds: Types.ObjectId[];
    inProgressIds: Types.ObjectId[];
    reviewIds: Types.ObjectId[];
    blockedIds: Types.ObjectId[];
    nameById: Map<string, { name: string; color: string }>;
}

export const classifyStatusName = (rawName: string) => {
    const name = (rawName || '').trim();
    const isCancelled = CANCELLED_STATUS_REGEX.test(name);
    const isCompleted = !isCancelled && COMPLETED_STATUS_REGEX.test(name);
    return {
        isCancelled,
        isCompleted,
        isInProgress: !isCancelled && !isCompleted && IN_PROGRESS_STATUS_REGEX.test(name),
        isReview: !isCancelled && !isCompleted && REVIEW_STATUS_REGEX.test(name),
        isBlocked: !isCancelled && !isCompleted && BLOCKED_STATUS_REGEX.test(name),
    };
};

export const resolveTaskStatusSets = async (companyId: Types.ObjectId): Promise<TaskStatusSets> => {
    // Include inactive statuses: old tasks may still reference them.
    const statuses = await Status.find({
        $or: [{ companyId }, { companyId: null }, { companyId: { $exists: false } }],
    })
        .select('_id name color')
        .lean();

    const sets: TaskStatusSets = {
        completedIds: [],
        cancelledIds: [],
        closedIds: [],
        inProgressIds: [],
        reviewIds: [],
        blockedIds: [],
        nameById: new Map(),
    };

    for (const s of statuses) {
        const id = s._id as Types.ObjectId;
        const c = classifyStatusName(s.name);
        sets.nameById.set(String(id), { name: s.name, color: s.color || '#6B7280' });
        if (c.isCompleted) sets.completedIds.push(id);
        if (c.isCancelled) sets.cancelledIds.push(id);
        if (c.isInProgress) sets.inProgressIds.push(id);
        if (c.isReview) sets.reviewIds.push(id);
        if (c.isBlocked) sets.blockedIds.push(id);
    }
    sets.closedIds = [...sets.completedIds, ...sets.cancelledIds];
    return sets;
};

// ── Project scope ───────────────────────────────────────────────────────────

/** Projects whose tasks count in dashboards: not deleted, archived or cancelled. */
export const liveProjectMatch = (companyId: Types.ObjectId, projectId?: Types.ObjectId) => {
    const match: Record<string, unknown> = {
        companyId,
        deletedAt: null,
        isArchived: { $ne: true },
        status: { $nin: [ProjectStatus.ARCHIVED, ProjectStatus.CANCELLED] },
    };
    if (projectId) match._id = projectId;
    return match;
};

export interface DashboardTaskContext {
    companyId: Types.ObjectId;
    statuses: TaskStatusSets;
    projectIds: Types.ObjectId[];
    /** Base filter for tasks in scope (spread into every Task query). */
    taskBase: Record<string, unknown>;
}

export const buildTaskContext = async (
    companyId: Types.ObjectId,
    filterProjectId?: Types.ObjectId
): Promise<DashboardTaskContext> => {
    const [statuses, projectIds] = await Promise.all([
        resolveTaskStatusSets(companyId),
        Project.find(liveProjectMatch(companyId, filterProjectId)).distinct('_id') as Promise<Types.ObjectId[]>,
    ]);

    return {
        companyId,
        statuses,
        projectIds,
        taskBase: {
            companyId,
            isArchived: { $ne: true },
            projectId: { $in: projectIds },
        },
    };
};

// ── Task filters (always combine with $and so $or keys never collide) ──────────

type Filter = Record<string, unknown>;

export const and = (...filters: (Filter | null | undefined | false)[]): Filter => {
    const parts = filters.filter(Boolean) as Filter[];
    if (parts.length === 0) return {};
    if (parts.length === 1) return parts[0];
    return { $and: parts };
};

export const TaskFilter = {
    notCancelled: (s: TaskStatusSets): Filter => ({ statusId: { $nin: s.cancelledIds } }),

    completed: (s: TaskStatusSets): Filter =>
        and(TaskFilter.notCancelled(s), {
            $or: [{ completedDate: { $ne: null } }, { statusId: { $in: s.completedIds } }],
        }),

    open: (s: TaskStatusSets): Filter => ({
        completedDate: null,
        statusId: { $nin: s.closedIds },
    }),

    /** Completed with an effective completion time inside [start, end]. */
    completedBetween: (s: TaskStatusSets, start: Date, end: Date): Filter =>
        and(TaskFilter.notCancelled(s), {
            $or: [
                { completedDate: { $gte: start, $lte: end } },
                { completedDate: null, statusId: { $in: s.completedIds }, updatedAt: { $gte: start, $lte: end } },
            ],
        }),

    /** Effective due date (dueDate, else deliveryDate) inside [start, end]. */
    dueBetween: (start: Date, end: Date): Filter => ({
        $or: [
            { dueDate: { $gte: start, $lte: end } },
            { dueDate: null, deliveryDate: { $gte: start, $lte: end } },
        ],
    }),

    dueBefore: (at: Date): Filter => ({
        $or: [{ dueDate: { $lt: at } }, { dueDate: null, deliveryDate: { $lt: at } }],
    }),

    overdue: (s: TaskStatusSets, now: Date): Filter => and(TaskFilter.open(s), TaskFilter.dueBefore(now)),

    /**
     * Tasks that were still NOT done at instant `at` (open now, or completed after `at`)
     * and already existed at that time. Used for point-in-time snapshots.
     */
    notDoneAt: (s: TaskStatusSets, at: Date): Filter =>
        and(TaskFilter.notCancelled(s), { createdAt: { $lte: at } }, {
            $or: [
                TaskFilter.open(s),
                { completedDate: { $gt: at } },
                { completedDate: null, statusId: { $in: s.completedIds }, updatedAt: { $gt: at } },
            ],
        }),
};

// ── In-memory helpers (for bucketing lean docs) ────────────────────────────────

export interface LeanTaskLike {
    statusId?: Types.ObjectId | null;
    completedDate?: Date | null;
    updatedAt?: Date | null;
    createdAt?: Date | null;
    dueDate?: Date | null;
    deliveryDate?: Date | null;
}

const idIn = (id: unknown, ids: Types.ObjectId[]) => !!id && ids.some((x) => String(x) === String(id));

export const isTaskCancelled = (t: LeanTaskLike, s: TaskStatusSets) => idIn(t.statusId, s.cancelledIds);

export const isTaskCompleted = (t: LeanTaskLike, s: TaskStatusSets) =>
    !isTaskCancelled(t, s) && (!!t.completedDate || idIn(t.statusId, s.completedIds));

export const isTaskOpen = (t: LeanTaskLike, s: TaskStatusSets) => !isTaskCompleted(t, s) && !isTaskCancelled(t, s);

export const taskCompletedAt = (t: LeanTaskLike, s: TaskStatusSets): Date | null => {
    if (!isTaskCompleted(t, s)) return null;
    if (t.completedDate) return new Date(t.completedDate);
    return t.updatedAt ? new Date(t.updatedAt) : null;
};

export const taskDueAt = (t: LeanTaskLike): Date | null => {
    const d = t.dueDate || t.deliveryDate;
    return d ? new Date(d) : null;
};

// ── Number helpers ──────────────────────────────────────────────────────────

/** part / whole as a percentage with 1 decimal place; null when whole is 0. */
export const pct = (part: number, whole: number): number | null =>
    whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

/** Same as pct but 0 instead of null for empty denominators. */
export const pct0 = (part: number, whole: number): number => pct(part, whole) ?? 0;

export const round1 = (n: number) => Math.round(n * 10) / 10;
export const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Integer percentages that always add up to exactly 100 (largest-remainder method).
 * Returns zeros when the total is 0.
 */
export const distributePercentages = (counts: number[]): number[] => {
    const total = counts.reduce((a, b) => a + b, 0);
    if (total <= 0) return counts.map(() => 0);
    const raw = counts.map((c) => (c / total) * 100);
    const floored = raw.map(Math.floor);
    let remaining = 100 - floored.reduce((a, b) => a + b, 0);
    const order = raw
        .map((r, i) => ({ i, frac: r - Math.floor(r) }))
        .sort((a, b) => b.frac - a.frac);
    for (const { i } of order) {
        if (remaining <= 0) break;
        floored[i] += 1;
        remaining -= 1;
    }
    return floored;
};

// ── Tracked time ────────────────────────────────────────────────────────────

const ACTIVE_STATES = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];

export interface TrackedSession {
    userId: Types.ObjectId;
    startedAt: Date;
    seconds: number;
}

/**
 * Tracking sessions started inside [start, end], with the seconds of a still-running
 * WORK interval included (workedSeconds is only persisted on pause/stop).
 * Sessions are attributed to the moment they started.
 */
export const fetchTrackedSessions = async (
    ctx: DashboardTaskContext,
    start: Date,
    end: Date,
    extra: Record<string, unknown> = {},
    now = new Date()
): Promise<TrackedSession[]> => {
    const docs = await TimeTracking.find({
        companyId: ctx.companyId,
        projectId: { $in: ctx.projectIds },
        startedAt: { $gte: start, $lte: end },
        ...extra,
    })
        .select('userId startedAt workedSeconds state intervals')
        .lean();

    return docs.map((d) => {
        let seconds = d.workedSeconds || 0;
        if (ACTIVE_STATES.includes(d.state)) {
            const running = (d.intervals || []).find((i) => i.type === IntervalType.WORK && !i.endedAt);
            if (running?.startedAt) {
                seconds += Math.max(0, Math.floor((now.getTime() - new Date(running.startedAt).getTime()) / 1000));
            }
        }
        return { userId: d.userId as Types.ObjectId, startedAt: new Date(d.startedAt), seconds };
    });
};

export const secondsToHours = (seconds: number) => round2(seconds / 3600);

// ── Time buckets (timezone-aware) ──────────────────────────────────────────────

export interface TimeBucket {
    date: string;
    label: string;
    periodStart: string;
    periodEnd: string;
    startMs: number;
    endMs: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const pickInterval = (
    dayCount: number,
    requested?: string
): 'day' | 'week' | 'month' => {
    if (requested === 'day' || requested === 'week' || requested === 'month') return requested;
    if (dayCount > 92) return 'month';
    if (dayCount > 14) return 'week';
    return 'day';
};

/**
 * Builds buckets from the calendar days of the range in the range's timezone.
 * Weeks are consecutive 7-day blocks starting at the range start; months are
 * calendar months clipped to the range. Buckets never extend outside the range.
 */
export const buildTimeBuckets = (range: ResolvedDateRange, interval: 'day' | 'week' | 'month'): TimeBucket[] => {
    const tz = range.timezone;
    const dayBounds = (dayStr: string) => {
        const [y, m, d] = dayStr.split('-').map(Number);
        return {
            y, m, d,
            start: DashboardDateRangeService.getUtcDateForTimezone(y, m, d, 0, 0, 0, 0, tz),
            end: DashboardDateRangeService.getUtcDateForTimezone(y, m, d, 23, 59, 59, 999, tz),
        };
    };

    const groups: string[][] = [];
    if (interval === 'day') {
        range.days.forEach((d) => groups.push([d]));
    } else if (interval === 'week') {
        for (let i = 0; i < range.days.length; i += 7) groups.push(range.days.slice(i, i + 7));
    } else {
        for (const d of range.days) {
            const key = d.slice(0, 7);
            const last = groups[groups.length - 1];
            if (last && last[0].slice(0, 7) === key) last.push(d);
            else groups.push([d]);
        }
    }

    return groups.map((days) => {
        const first = dayBounds(days[0]);
        const last = dayBounds(days[days.length - 1]);
        let label: string;
        if (interval === 'day') label = `${MONTHS[first.m - 1]} ${String(first.d).padStart(2, '0')}`;
        else if (interval === 'week')
            label = days.length === 1
                ? `${MONTHS[first.m - 1]} ${first.d}`
                : `${MONTHS[first.m - 1]} ${first.d} - ${MONTHS[last.m - 1]} ${last.d}`;
        else label = `${MONTHS[first.m - 1]} ${first.y}`;

        return {
            date: interval === 'month' ? days[0].slice(0, 7) : days[0],
            label,
            periodStart: first.start.toISOString(),
            periodEnd: last.end.toISOString(),
            startMs: first.start.getTime(),
            endMs: last.end.getTime(),
        };
    });
};

export const inBucket = (d: Date | null | undefined, b: TimeBucket) => {
    if (!d) return false;
    const t = d.getTime();
    return t >= b.startMs && t <= b.endMs;
};

// ── Workload classification ─────────────────────────────────────────────────

export const WORKLOAD_THRESHOLDS = {
    /** More than this many open tasks = overloaded */
    overloadedOpenTasks: 10,
    /** More than this many overdue tasks = overloaded */
    overloadedOverdueTasks: 3,
    /** Fewer than this many open tasks = under capacity */
    underCapacityOpenTasks: 3,
};

export type WorkloadStatus = 'under_capacity' | 'balanced' | 'overloaded';

export const classifyWorkload = (openTasks: number, overdueTasks: number): WorkloadStatus => {
    if (openTasks > WORKLOAD_THRESHOLDS.overloadedOpenTasks || overdueTasks > WORKLOAD_THRESHOLDS.overloadedOverdueTasks) {
        return 'overloaded';
    }
    if (openTasks < WORKLOAD_THRESHOLDS.underCapacityOpenTasks) return 'under_capacity';
    return 'balanced';
};

// ── Priority ordering ───────────────────────────────────────────────────────

export const PRIORITY_WEIGHT: Record<string, number> = { URGENT: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
export const priorityWeight = (p?: string | null) => PRIORITY_WEIGHT[String(p || '').toUpperCase()] ?? 2;

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whole days a date is past "now" (0 if not past). */
export const daysOverdue = (due: Date | null, now: Date) =>
    due && due < now ? Math.max(1, Math.floor((now.getTime() - due.getTime()) / MS_PER_DAY)) : 0;
