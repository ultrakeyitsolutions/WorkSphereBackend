/**
 * Shared analytics context for every Manager Workspace metric (dashboard, team
 * cards, task list filters and the 10 reports).
 *
 * All manager numbers are built from the same definitions the company dashboard
 * uses (see dashboard/utils/dashboard-metrics.ts), so a "completed", "overdue" or
 * "blocked" task means the same thing everywhere in the product.
 *
 * ── Definitions ────────────────────────────────────────────────────────────────
 *  Task in scope  : not archived, its project is not deleted/archived/cancelled,
 *                   and it matches the manager's (filtered) scope.
 *  Completed      : completedDate set OR status name means done (not cancelled).
 *  Cancelled      : status name means cancelled/rejected/won't do.
 *  Open           : neither completed nor cancelled.
 *  Blocked        : open and status name means blocked / on hold.
 *  Due day        : calendar day of dueDate (fallback deliveryDate) in the
 *                   company timezone. Date-only values (stored as UTC midnight)
 *                   keep their own calendar day.
 *  Overdue        : open and due day is before today.
 *  On time        : completed on or before the due day.
 *  Period         : resolved in the company timezone; supports today, yesterday,
 *                   this_week, last_7_days, last_30_days, this_month, last_month,
 *                   custom (YYYY-MM-DD start/end).
 */
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { ManagerAccessScope } from './team-access.service';
import { Team } from '../../teams/team.model';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { Task } from '../../tasks/task.model';
import { Company } from '../../super-admin/companies/company.model';
import { DashboardDateRangeService } from '../../dashboard/services/dashboard-date-range.service';
import { ResolvedDateRange, DashboardQueryDto } from '../../dashboard/dashboard.types';
import {
    TaskStatusSets,
    resolveTaskStatusSets,
    classifyStatusName,
} from '../../dashboard/utils/dashboard-metrics';

export interface ManagerAnalyticsQuery {
    period?: string;
    startDate?: string;
    endDate?: string;
    teamId?: string;
    employeeId?: string;
    projectId?: string;
    timezone?: string;
}

export const SUPPORTED_PERIODS = [
    'today',
    'yesterday',
    'this_week',
    'week',
    'last_7_days',
    'last_30_days',
    'this_month',
    'month',
    'last_month',
    'last_90_days',
    'this_year',
    'custom',
] as const;

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CUSTOM_RANGE_DAYS = 366;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ManagerAnalyticsContext {
    companyId: Types.ObjectId;
    now: Date;
    timezone: string;
    range: ResolvedDateRange;
    todayYmd: string;
    statuses: TaskStatusSets;
    /** Teams, employees and projects after applying the request filters. */
    teamIds: Types.ObjectId[];
    employeeIds: Types.ObjectId[];
    projectIds: Types.ObjectId[];
    /** Projects excluded from analytics (deleted / archived / cancelled). */
    deadProjectIds: Types.ObjectId[];
    /** Mongo filter selecting every task in the (filtered) scope. */
    taskFilter: Record<string, unknown>;
    filtersApplied: { teamId: string | null; employeeId: string | null; projectId: string | null };
    reportingPeriod: { period: string; startDate: string; endDate: string; timezone: string };
}

// ── Small helpers ─────────────────────────────────────────────────────────────

const toObjectId = (value: string, label: string): Types.ObjectId => {
    if (!value || !Types.ObjectId.isValid(value)) throw AppError.badRequest(`Invalid ${label}`);
    return new Types.ObjectId(value);
};

const includesId = (ids: Types.ObjectId[], id: Types.ObjectId | string) => {
    const s = String(id);
    return ids.some((x) => String(x) === s);
};

export const uniqueIds = (ids: (Types.ObjectId | string | null | undefined)[]): Types.ObjectId[] => {
    const seen = new Set<string>();
    const out: Types.ObjectId[] = [];
    for (const id of ids) {
        if (!id) continue;
        const s = String((id as any)?._id ?? id);
        if (!Types.ObjectId.isValid(s) || seen.has(s)) continue;
        seen.add(s);
        out.push(new Types.ObjectId(s));
    }
    return out;
};

const validateQuery = (query: ManagerAnalyticsQuery) => {
    const period = String(query.period || 'today');
    if (!(SUPPORTED_PERIODS as readonly string[]).includes(period)) {
        throw AppError.badRequest(`Unsupported period "${period}". Use one of: ${SUPPORTED_PERIODS.join(', ')}`);
    }
    if (period === 'custom') {
        if (!query.startDate || !query.endDate) {
            throw AppError.badRequest('startDate and endDate (YYYY-MM-DD) are required for a custom period');
        }
        if (!YMD_REGEX.test(query.startDate) || !YMD_REGEX.test(query.endDate)) {
            throw AppError.badRequest('startDate and endDate must use the YYYY-MM-DD format');
        }
        const start = Date.parse(`${query.startDate}T00:00:00Z`);
        const end = Date.parse(`${query.endDate}T00:00:00Z`);
        if (Number.isNaN(start) || Number.isNaN(end)) throw AppError.badRequest('Invalid startDate or endDate');
        if (start > end) throw AppError.badRequest('startDate cannot be after endDate');
        if ((end - start) / MS_PER_DAY + 1 > MAX_CUSTOM_RANGE_DAYS) {
            throw AppError.badRequest(`Custom range cannot exceed ${MAX_CUSTOM_RANGE_DAYS} days`);
        }
    }
    return period;
};

// ── Calendar-day helpers (company timezone) ───────────────────────────────────

const isUtcMidnight = (d: Date) =>
    d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;

/** Calendar day (YYYY-MM-DD) of an instant in the given timezone. */
export const ymdInTz = (d: Date, tz: string) => DashboardDateRangeService.formatDateInTimezone(d, tz);

/**
 * Calendar day a due date refers to. Date-only values are stored as UTC midnight,
 * so their UTC calendar day is the intended day regardless of timezone.
 */
export const dueDayOf = (d: Date | string | null | undefined, tz: string): string | null => {
    if (!d) return null;
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return null;
    return isUtcMidnight(date) ? date.toISOString().slice(0, 10) : ymdInTz(date, tz);
};

/** Whole calendar days between two YYYY-MM-DD strings (b - a). */
export const daysBetweenYmd = (a: string, b: string) =>
    Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / MS_PER_DAY);

export const addDaysYmd = (ymd: string, days: number) =>
    new Date(Date.parse(`${ymd}T00:00:00Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);

// ── Task classification (in-memory, lean docs) ────────────────────────────────

export interface LeanAnalyticsTask {
    _id: Types.ObjectId;
    title?: string;
    taskNumber?: string;
    projectId?: Types.ObjectId | null;
    assignedToId?: Types.ObjectId | null;
    statusId?: Types.ObjectId | null;
    priority?: string;
    criticality?: string;
    progress?: number;
    isReopen?: boolean;
    startDate?: Date | null;
    dueDate?: Date | null;
    deliveryDate?: Date | null;
    completedDate?: Date | null;
    estimatedTime?: { hours?: number; minutes?: number } | null;
    actualHours?: number;
    createdAt?: Date;
    updatedAt?: Date;
}

export type TaskState = 'completed' | 'cancelled' | 'blocked' | 'in_review' | 'in_progress' | 'not_started';

export interface ClassifiedTask {
    task: LeanAnalyticsTask;
    state: TaskState;
    isOpen: boolean;
    isCompleted: boolean;
    isCancelled: boolean;
    dueDay: string | null;
    isOverdue: boolean;
    daysOverdue: number;
    completedAt: Date | null;
    completedDay: string | null;
    /** null when the task is not completed or has no due date */
    onTime: boolean | null;
    isCritical: boolean;
    createdAt: Date | null;
}

/** Fields every analytics query needs (keeps payloads small). */
export const ANALYTICS_TASK_FIELDS =
    '_id title taskNumber projectId assignedToId statusId priority criticality progress isReopen startDate dueDate deliveryDate completedDate estimatedTime actualHours createdAt updatedAt';

export const classifyTask = (t: LeanAnalyticsTask, ctx: Pick<ManagerAnalyticsContext, 'statuses' | 'timezone' | 'todayYmd'>): ClassifiedTask => {
    const statusInfo = t.statusId ? ctx.statuses.nameById.get(String(t.statusId)) : undefined;
    const c = classifyStatusName(statusInfo?.name || '');

    const isCancelled = c.isCancelled;
    const isCompleted = !isCancelled && (!!t.completedDate || c.isCompleted);
    const isOpen = !isCompleted && !isCancelled;

    let state: TaskState;
    if (isCompleted) state = 'completed';
    else if (isCancelled) state = 'cancelled';
    else if (c.isBlocked) state = 'blocked';
    else if (c.isReview) state = 'in_review';
    else if (c.isInProgress || (t.progress ?? 0) > 0) state = 'in_progress';
    else state = 'not_started';

    const dueDay = dueDayOf(t.dueDate || t.deliveryDate, ctx.timezone);
    const isOverdue = isOpen && !!dueDay && dueDay < ctx.todayYmd;

    const completedAt = isCompleted
        ? t.completedDate
            ? new Date(t.completedDate)
            : t.updatedAt
                ? new Date(t.updatedAt)
                : null
        : null;
    const completedDay = completedAt ? ymdInTz(completedAt, ctx.timezone) : null;

    return {
        task: t,
        state,
        isOpen,
        isCompleted,
        isCancelled,
        dueDay,
        isOverdue,
        daysOverdue: isOverdue && dueDay ? daysBetweenYmd(dueDay, ctx.todayYmd) : 0,
        completedAt,
        completedDay,
        onTime: isCompleted && dueDay && completedDay ? completedDay <= dueDay : null,
        isCritical: String(t.criticality || '').toUpperCase() === 'CRITICAL' || String(t.priority || '').toUpperCase() === 'URGENT',
        createdAt: t.createdAt ? new Date(t.createdAt) : null,
    };
};

export const inRange = (d: Date | null | undefined, start: Date, end: Date) =>
    !!d && d.getTime() >= start.getTime() && d.getTime() <= end.getTime();

export const pct = (part: number, whole: number): number | null =>
    whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

export const pct0 = (part: number, whole: number): number => pct(part, whole) ?? 0;

export const round1 = (n: number) => Math.round(n * 10) / 10;

/** Percentage change between two values; null when there is no baseline. */
export const changePct = (current: number, previous: number): number | null =>
    previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : current > 0 ? null : 0;

// ── Context builder ───────────────────────────────────────────────────────────

/**
 * Resolves filters against the manager's authorized scope and returns everything
 * an analytics query needs. Throws 400 for malformed input and 403 when a filter
 * points outside the manager's scope.
 */
export const buildManagerAnalyticsContext = async (
    scope: ManagerAccessScope,
    query: ManagerAnalyticsQuery = {}
): Promise<ManagerAnalyticsContext> => {
    const companyId = scope.companyId;
    const period = validateQuery(query);
    const privileged = scope.isCompanyAdmin || scope.isSuperAdmin;

    let teamIds = [...scope.allTeamIds];
    let employeeIds = [...scope.allAccessibleEmployeeIds];
    let projectIds = [...scope.allAccessibleProjectIds];

    let teamId: Types.ObjectId | null = null;
    let employeeId: Types.ObjectId | null = null;
    let projectId: Types.ObjectId | null = null;

    if (query.teamId) {
        teamId = toObjectId(query.teamId, 'teamId');
        if (!privileged && !includesId(scope.allTeamIds, teamId)) {
            throw AppError.forbidden('Forbidden: You do not have access to the requested team');
        }
        const team = await Team.findOne({ _id: teamId, companyId }).select('leadId memberIds projectIds').lean();
        if (!team) throw AppError.notFound('Team not found');

        const teamMembers = uniqueIds([team.leadId as any, ...((team.memberIds as any[]) || [])]);
        const teamProjects = uniqueIds((team.projectIds as any[]) || []);
        teamIds = [teamId];
        employeeIds = privileged ? teamMembers : teamMembers.filter((id) => includesId(scope.allAccessibleEmployeeIds, id));
        projectIds = privileged ? teamProjects : teamProjects.filter((id) => includesId(scope.allAccessibleProjectIds, id));
    }

    if (query.employeeId) {
        employeeId = toObjectId(query.employeeId, 'employeeId');
        if (!privileged && !includesId(scope.allAccessibleEmployeeIds, employeeId)) {
            throw AppError.forbidden('Forbidden: You do not have access to the requested employee');
        }
        employeeIds = [employeeId];
    }

    if (query.projectId) {
        projectId = toObjectId(query.projectId, 'projectId');
        if (!privileged && !includesId(scope.allAccessibleProjectIds, projectId)) {
            throw AppError.forbidden('Forbidden: You do not have access to the requested project');
        }
        projectIds = [projectId];
    }

    const [companyDoc, statuses, closedProjectIds] = await Promise.all([
        Company.findById(companyId).select('timezone').lean(),
        resolveTaskStatusSets(companyId),
        Project.find({
            companyId,
            $or: [
                { deletedAt: { $ne: null } },
                { isArchived: true },
                { status: { $in: [ProjectStatus.ARCHIVED, ProjectStatus.CANCELLED] } },
            ],
        }).distinct('_id') as Promise<Types.ObjectId[]>,
    ]);
    const deadProjectIds = [...closedProjectIds, ...(scope.hiddenProjectIds ?? [])];

    const range = DashboardDateRangeService.resolve(
        { period, startDate: query.startDate, endDate: query.endDate, timezone: query.timezone } as DashboardQueryDto,
        (companyDoc as any)?.timezone || null
    );
    const now = new Date();
    const todayYmd = ymdInTz(now, range.timezone);

    // Task scope:
    //   employee filter -> tasks assigned to that employee (optionally within project)
    //   project filter  -> tasks of that project
    //   otherwise       -> tasks of accessible projects OR assigned to accessible employees
    const scopeClauses: Record<string, unknown>[] = [];
    if (employeeId) scopeClauses.push({ assignedToId: employeeId });
    if (projectId) scopeClauses.push({ projectId });
    if (!employeeId && !projectId) {
        scopeClauses.push({ $or: [{ projectId: { $in: projectIds } }, { assignedToId: { $in: employeeIds } }] });
    }

    const taskFilter: Record<string, unknown> = {
        companyId,
        isArchived: { $ne: true },
        $and: [...scopeClauses, ...(deadProjectIds.length ? [{ projectId: { $nin: deadProjectIds } }] : [])],
    };

    return {
        companyId,
        now,
        timezone: range.timezone,
        range,
        todayYmd,
        statuses,
        teamIds,
        employeeIds,
        projectIds: projectIds.filter((id) => !includesId(deadProjectIds, id)),
        deadProjectIds,
        taskFilter,
        filtersApplied: {
            teamId: teamId ? String(teamId) : null,
            employeeId: employeeId ? String(employeeId) : null,
            projectId: projectId ? String(projectId) : null,
        },
        reportingPeriod: {
            period: range.period,
            startDate: range.startDateStr,
            endDate: range.endDateStr,
            timezone: range.timezone,
        },
    };
};

/** Loads and classifies every task in the context's scope. */
export const loadScopedTasks = async (
    ctx: ManagerAnalyticsContext,
    extraFilter: Record<string, unknown> = {}
): Promise<ClassifiedTask[]> => {
    const filter = Object.keys(extraFilter).length
        ? { ...ctx.taskFilter, $and: [...((ctx.taskFilter.$and as unknown[]) || []), extraFilter] }
        : ctx.taskFilter;
    const tasks = (await Task.find(filter).select(ANALYTICS_TASK_FIELDS).lean()) as unknown as LeanAnalyticsTask[];
    return tasks.map((t) => classifyTask(t, ctx)).filter((c) => !c.isCancelled);
};

// ── Aggregations shared by dashboard and reports ──────────────────────────────

export interface TaskAggregate {
    total: number;
    open: number;
    notStarted: number;
    inProgress: number;
    inReview: number;
    blocked: number;
    completed: number;
    overdue: number;
    dueToday: number;
    dueNext7Days: number;
    critical: number;
    reopened: number;
    unassigned: number;
    completionRate: number;
    /** Period-based delivery */
    createdInPeriod: number;
    completedInPeriod: number;
    completedOnTime: number;
    completedLate: number;
    completedWithoutDueDate: number;
    onTimeRate: number | null;
    dueInPeriod: number;
    dueInPeriodCompleted: number;
    missedInPeriod: number;
    averageCompletionHours: number | null;
    estimatedOpenHours: number;
}

export const aggregateTasks = (tasks: ClassifiedTask[], ctx: ManagerAnalyticsContext): TaskAggregate => {
    const { startDate, endDate } = ctx.range;
    const next7 = addDaysYmd(ctx.todayYmd, 7);
    const periodStartYmd = ctx.range.startDateStr;
    const periodEndYmd = ctx.range.endDateStr;

    const a: TaskAggregate = {
        total: tasks.length,
        open: 0,
        notStarted: 0,
        inProgress: 0,
        inReview: 0,
        blocked: 0,
        completed: 0,
        overdue: 0,
        dueToday: 0,
        dueNext7Days: 0,
        critical: 0,
        reopened: 0,
        unassigned: 0,
        completionRate: 0,
        createdInPeriod: 0,
        completedInPeriod: 0,
        completedOnTime: 0,
        completedLate: 0,
        completedWithoutDueDate: 0,
        onTimeRate: null,
        dueInPeriod: 0,
        dueInPeriodCompleted: 0,
        missedInPeriod: 0,
        averageCompletionHours: null,
        estimatedOpenHours: 0,
    };

    let completionHoursSum = 0;
    let completionHoursCount = 0;

    for (const c of tasks) {
        const t = c.task;
        if (c.isCompleted) a.completed++;
        if (t.isReopen) a.reopened++;

        if (c.isOpen) {
            a.open++;
            if (c.state === 'blocked') a.blocked++;
            else if (c.state === 'in_review') a.inReview++;
            else if (c.state === 'in_progress') a.inProgress++;
            else a.notStarted++;

            if (c.isOverdue) a.overdue++;
            if (c.dueDay === ctx.todayYmd) a.dueToday++;
            if (c.dueDay && c.dueDay >= ctx.todayYmd && c.dueDay <= next7) a.dueNext7Days++;
            if (c.isCritical) a.critical++;
            if (!t.assignedToId) a.unassigned++;
            const est = t.estimatedTime;
            if (est) a.estimatedOpenHours += (est.hours || 0) + (est.minutes || 0) / 60;
        }

        if (inRange(c.createdAt, startDate, endDate)) a.createdInPeriod++;

        if (c.isCompleted && inRange(c.completedAt, startDate, endDate)) {
            a.completedInPeriod++;
            if (c.onTime === true) a.completedOnTime++;
            else if (c.onTime === false) a.completedLate++;
            else a.completedWithoutDueDate++;

            const startedAt = t.startDate ? new Date(t.startDate) : c.createdAt;
            if (startedAt && c.completedAt && c.completedAt >= startedAt) {
                completionHoursSum += (c.completedAt.getTime() - startedAt.getTime()) / 3_600_000;
                completionHoursCount++;
            }
        }

        if (c.dueDay && c.dueDay >= periodStartYmd && c.dueDay <= periodEndYmd) {
            a.dueInPeriod++;
            if (c.isCompleted) a.dueInPeriodCompleted++;
            // Missed = due day already passed and the task was not delivered on time.
            if (c.dueDay < ctx.todayYmd && (c.isOpen || c.onTime === false)) a.missedInPeriod++;
        }
    }

    a.completionRate = pct0(a.completed, a.total);
    a.onTimeRate = pct(a.completedOnTime, a.completedOnTime + a.completedLate);
    a.averageCompletionHours = completionHoursCount > 0 ? round1(completionHoursSum / completionHoursCount) : null;
    a.estimatedOpenHours = round1(a.estimatedOpenHours);
    return a;
};

/** Completed / created / on-time counts for the previous comparable period. */
export const aggregatePreviousPeriod = (tasks: ClassifiedTask[], ctx: ManagerAnalyticsContext) => {
    const start = ctx.range.previousStartDate;
    const end = ctx.range.previousEndDate;
    if (!start || !end) return null;
    let created = 0;
    let completed = 0;
    let onTime = 0;
    let late = 0;
    for (const c of tasks) {
        if (inRange(c.createdAt, start, end)) created++;
        if (c.isCompleted && inRange(c.completedAt, start, end)) {
            completed++;
            if (c.onTime === true) onTime++;
            else if (c.onTime === false) late++;
        }
    }
    return {
        startDate: ctx.range.previousStartDateStr,
        endDate: ctx.range.previousEndDateStr,
        createdInPeriod: created,
        completedInPeriod: completed,
        onTimeRate: pct(onTime, onTime + late),
    };
};

export type WorkloadStatus = 'under_capacity' | 'balanced' | 'overloaded';

export const WORKLOAD_THRESHOLDS = { overloadedOpenTasks: 10, overloadedOverdueTasks: 3, underCapacityOpenTasks: 3 };

export const classifyWorkload = (open: number, overdue: number): WorkloadStatus => {
    if (open > WORKLOAD_THRESHOLDS.overloadedOpenTasks || overdue > WORKLOAD_THRESHOLDS.overloadedOverdueTasks) return 'overloaded';
    if (open < WORKLOAD_THRESHOLDS.underCapacityOpenTasks) return 'under_capacity';
    return 'balanced';
};

export const groupBy = <T>(items: T[], key: (item: T) => string | null | undefined) => {
    const map = new Map<string, T[]>();
    for (const item of items) {
        const k = key(item);
        if (!k) continue;
        const list = map.get(k);
        if (list) list.push(item);
        else map.set(k, [item]);
    }
    return map;
};
