import { Types } from 'mongoose';
import { Attendance } from '../attendance/attendance.model';
import { TimeTracking, ITimeTracking, TrackingState } from '../task-tracking/time-tracking.model';
import { TaskActivity, ActivityType, ITaskActivity } from '../task-activities/task-activity.model';
import { Task } from '../tasks/task.model';
import { Project } from '../companyadmin/projects/project.model';
import { User } from '../users/user.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Company } from '../super-admin/companies/company.model';
import { TimesheetApproval, ITimesheetApproval } from './timesheet-approval.model';
import { TimesheetCorrection } from './timesheet-correction.model';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { AppError } from '../../utils/AppError';
import { DashboardDateRangeService } from '../dashboard/services/dashboard-date-range.service';
import { TimesheetCalculatorService, DayAttendance, DayWindow } from './timesheet-calculator.service';
import {
    TimesheetFilter,
    TimesheetResponse,
    TimesheetUserSummary,
    TimesheetDayData,
    TimesheetHealthSummary,
    AnomalyRecord,
    TimelineEntry,
    ProjectDistribution,
    ComparisonMetric,
    PeriodFilter,
    TimesheetApprovalStatus,
    ProductivityMetrics
} from './timesheet.types';
import { Request } from 'express';
import { AttendanceAdjustment } from '../attendance/attendance-adjustment.model';
import { AttendanceAdjustmentService } from '../attendance/attendance-adjustment.service';
import { AttendanceCalculationService } from '../attendance/attendance-calculation.service';
import { WorkforceCalendarService } from '../calendar/workforce-calendar.service';
import { BreakService } from '../attendance/breaks/break.service';
import { AdjustmentStatus, AttendanceStatus } from '../attendance/attendance.types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Parse a YYYY-MM-DD string to the UTC start-of-day Date (approval period keys) */
function toStartOfDay(dateStr: string): Date {
    return new Date(`${dateStr}T00:00:00.000Z`);
}

/** Parse a YYYY-MM-DD string to the UTC end-of-day Date (approval period keys) */
function toEndOfDay(dateStr: string): Date {
    return new Date(`${dateStr}T23:59:59.999Z`);
}

const ACTIVE_TRACKING_STATES = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];
const r2 = (n: number) => Math.round(n * 100) / 100;

type EnrichedActivity = ITaskActivity & { taskTitle?: string; projectName?: string };

/**
 * The requested date range expressed as calendar days in the company's timezone.
 * The controller sends `YYYY-MM-DDT00:00Z` / `YYYY-MM-DDT23:59Z`; we read the calendar
 * dates back out and rebuild each day at local midnight.
 */
interface RangeContext {
    timezone: string;
    startStr: string;
    endStr: string;
    days: DayWindow[];
    start: Date;
    end: Date;
}

/** Per user, per day computed data */
interface UserDayResult {
    day: TimesheetDayData;
    hasData: boolean;
}

// ─── TimesheetService ─────────────────────────────────────────────────────────

export class TimesheetService {

    // ──────────────────────────────────────────────────────────────────────────
    // AUTHORIZATION HELPERS
    // ──────────────────────────────────────────────────────────────────────────

    private static async enforceEmployeeBelongsToCompany(companyId: string, employeeId: string): Promise<string> {
        const member = await CompanyMember.findOne({
            companyId: new Types.ObjectId(companyId),
            userId: new Types.ObjectId(employeeId)
        }).lean();
        // A company admin's account belongs to the company without a membership record.
        const belongs = member || (await User.exists({ _id: new Types.ObjectId(employeeId), companyId: new Types.ObjectId(companyId) }));
        if (!belongs) throw AppError.forbidden('EMPLOYEE_NOT_IN_COMPANY');
        return employeeId;
    }

    public static isAdminRole(role?: string): boolean {
        if (!role) return false;
        const r = role.toUpperCase();
        return r === 'COMPANY_ADMIN' || r === 'SUPER_ADMIN' || r === 'ADMIN';
    }

    private static async enforceProjectAccess(companyId: string, userId: string, role: string, projectId: string): Promise<void> {
        if (TimesheetService.isAdminRole(role)) {
            const project = await Project.findOne({
                _id: new Types.ObjectId(projectId),
                companyId: new Types.ObjectId(companyId)
            }).lean();
            if (!project) throw AppError.notFound('PROJECT_NOT_FOUND');
            return;
        }
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('UNAUTHORIZED_PROJECT_ACCESS');
    }

    /** Members always get their own id; admins get the requested employee or null (= everyone). */
    private static async resolveTargetUserId(
        companyId: string,
        requestingUserId: string,
        role: string,
        requestedEmployeeId?: string
    ): Promise<string | null> {
        if (!TimesheetService.isAdminRole(role)) return requestingUserId;
        if (requestedEmployeeId) return TimesheetService.enforceEmployeeBelongsToCompany(companyId, requestedEmployeeId);
        return null;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // RANGE / DATA HELPERS
    // ──────────────────────────────────────────────────────────────────────────

    private static async resolveRange(companyId: string, startDate: Date, endDate: Date): Promise<RangeContext> {
        const company = await Company.findById(companyId).select('timezone').lean();
        const timezone = DashboardDateRangeService.resolveTimezone(undefined, (company as { timezone?: string } | null)?.timezone);
        const startStr = startDate.toISOString().slice(0, 10);
        const endStr = endDate.toISOString().slice(0, 10);

        const days: DayWindow[] = [];
        const [sy, sm, sd] = startStr.split('-').map(Number);
        const cursor = new Date(Date.UTC(sy, sm - 1, sd));
        const last = new Date(`${endStr}T00:00:00.000Z`).getTime();
        while (cursor.getTime() <= last && days.length < 400) {
            const y = cursor.getUTCFullYear();
            const m = cursor.getUTCMonth() + 1;
            const d = cursor.getUTCDate();
            days.push({
                date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
                start: DashboardDateRangeService.getUtcDateForTimezone(y, m, d, 0, 0, 0, 0, timezone),
                end: DashboardDateRangeService.getUtcDateForTimezone(y, m, d, 23, 59, 59, 999, timezone),
            });
            cursor.setUTCDate(cursor.getUTCDate() + 1);
        }

        return {
            timezone,
            startStr,
            endStr,
            days,
            start: days[0]?.start ?? startDate,
            end: days[days.length - 1]?.end ?? endDate,
        };
    }

    /** Ids of everyone on the timesheet (stable order so pagination is consistent). */
    private static async getCompanyEmployeeIds(companyId: string, page: number, pageSize: number) {
        const ids = (await TimesheetService.listPeople(companyId)).map(p => p.id).sort();
        return { userIds: ids.slice((page - 1) * pageSize, page * pageSize), total: ids.length };
    }

    /** Active staff, company admins included and clients left out: the same people as in the calendar and break reports. */
    static async listPeople(companyId: string): Promise<{ id: string; name: string }[]> {
        const people = await WorkforceCalendarService.listPeople(companyId, { kind: 'company', userId: '', employeeIds: null }, {});
        return people.map(p => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Users with tracked time or task activity on a project inside the range. */
    private static async getProjectUserIds(companyId: string, projectId: string, ctx: RangeContext): Promise<string[]> {
        const companyObjId = new Types.ObjectId(companyId);
        const projectObjId = new Types.ObjectId(projectId);
        const [trackingUserIds, activityUserIds] = await Promise.all([
            TimeTracking.find({
                companyId: companyObjId,
                projectId: projectObjId,
                ...TimesheetService.sessionOverlapFilter(ctx)
            }).distinct('userId'),
            TaskActivity.find({
                companyId: companyObjId,
                projectId: projectObjId,
                createdAt: { $gte: ctx.start, $lte: ctx.end }
            }).distinct('userId')
        ]);
        return Array.from(new Set([...trackingUserIds, ...activityUserIds].map(id => id.toString())));
    }

    /** Sessions that overlap the range at all (they are clipped per day later). */
    private static sessionOverlapFilter(ctx: RangeContext) {
        return {
            startedAt: { $lte: ctx.end },
            $or: [
                { endedAt: { $gte: ctx.start } },
                { endedAt: null },
                { state: { $in: ACTIVE_TRACKING_STATES } }
            ]
        };
    }

    /**
     * Load attendance (by its real stored fields), tracking sessions overlapping the range,
     * and task activities for a set of users.
     */
    private static async loadRawData(companyId: string, userIds: string[], ctx: RangeContext, projectId?: string) {
        const companyObjId = new Types.ObjectId(companyId);
        const userObjIds = userIds.map(id => new Types.ObjectId(id));

        const trackingQuery: Record<string, unknown> = {
            companyId: companyObjId,
            userId: { $in: userObjIds },
            ...TimesheetService.sessionOverlapFilter(ctx)
        };
        if (projectId) trackingQuery.projectId = new Types.ObjectId(projectId);

        const activityQuery: Record<string, unknown> = {
            companyId: companyObjId,
            userId: { $in: userObjIds },
            type: {
                $in: [
                    ActivityType.TASK_STARTED,
                    ActivityType.TASK_PAUSED,
                    ActivityType.TASK_RESUMED,
                    ActivityType.TASK_HELD,
                    ActivityType.TASK_COMPLETED,
                    ActivityType.TASK_CANCELLED
                ]
            },
            createdAt: { $gte: ctx.start, $lte: ctx.end }
        };
        if (projectId) activityQuery.projectId = new Types.ObjectId(projectId);

        const [attendanceDocs, trackingSessions, activities] = await Promise.all([
            // Attendance stores employeeId + a YYYY-MM-DD `date` (company local day).
            Attendance.find({
                companyId: companyObjId,
                employeeId: { $in: userObjIds },
                date: { $gte: ctx.startStr, $lte: ctx.endStr }
            }).lean(),
            TimeTracking.find(trackingQuery).lean() as Promise<ITimeTracking[]>,
            TaskActivity.find(activityQuery).lean() as Promise<ITaskActivity[]>
        ]);

        const breaks = await BreakService.breaksOf((attendanceDocs as any[]).map(a => a._id));
        const attendance = new Map<string, DayAttendance>();
        for (const a of attendanceDocs as any[]) {
            attendance.set(`${a.employeeId.toString()}|${a.date}`, {
                attendanceId: a._id.toString(),
                checkIn: a.actual?.firstCheckIn ? new Date(a.actual.firstCheckIn) : null,
                checkOut: a.actual?.lastCheckOut ? new Date(a.actual.lastCheckOut) : null,
                workedMinutes: a.actual?.workedMinutes || 0,
                scheduledMinutes: a.scheduled?.workingMinutes ?? null,
                isEdited: a.source === 'ADJUSTMENT',
                breaks: breaks.get(a._id.toString()) ?? [],
            });
        }

        return { attendance, trackingSessions, activities };
    }

    private static async enrichActivities(activities: ITaskActivity[]): Promise<EnrichedActivity[]> {
        if (!activities.length) return [];
        const taskIds = [...new Set(activities.map(a => a.taskId?.toString()).filter(Boolean))];
        const projectIds = [...new Set(activities.map(a => a.projectId?.toString()).filter(Boolean))];
        const [tasks, projects] = await Promise.all([
            taskIds.length ? Task.find({ _id: { $in: taskIds } }).select('title').lean() : [],
            projectIds.length ? Project.find({ _id: { $in: projectIds } }).select('name').lean() : []
        ]);
        const taskMap = new Map((tasks as any[]).map(t => [t._id.toString(), t.title]));
        const projectMap = new Map((projects as any[]).map(p => [p._id.toString(), p.name]));
        return activities.map(a => ({
            ...a,
            taskTitle: taskMap.get(a.taskId?.toString() ?? '') ?? undefined,
            projectName: projectMap.get(a.projectId?.toString() ?? '') ?? undefined
        })) as EnrichedActivity[];
    }

    /** Compute every day for every user. The single source for all timesheet numbers. */
    private static async computeUserDays(
        companyId: string,
        userIds: string[],
        ctx: RangeContext,
        projectId: string | undefined,
        options: { withTimeline: boolean },
        now = new Date()
    ): Promise<Map<string, UserDayResult[]>> {
        const isProjectFiltered = !!projectId;
        const { attendance, trackingSessions, activities } = await TimesheetService.loadRawData(companyId, userIds, ctx, projectId);
        const enriched = options.withTimeline
            ? await TimesheetService.enrichActivities(activities)
            : (activities as EnrichedActivity[]);

        const sessionsByUser = new Map<string, ITimeTracking[]>();
        for (const s of trackingSessions) {
            const k = s.userId.toString();
            if (!sessionsByUser.has(k)) sessionsByUser.set(k, []);
            sessionsByUser.get(k)!.push(s);
        }
        const activitiesByUserDay = new Map<string, EnrichedActivity[]>();
        for (const a of enriched) {
            const k = `${a.userId.toString()}|${DashboardDateRangeService.formatDateInTimezone(new Date(a.createdAt), ctx.timezone)}`;
            if (!activitiesByUserDay.has(k)) activitiesByUserDay.set(k, []);
            activitiesByUserDay.get(k)!.push(a);
        }

        const result = new Map<string, UserDayResult[]>();
        for (const userId of userIds) {
            const sessions = sessionsByUser.get(userId) ?? [];
            // A night shift's breaks can fall on the next calendar day, so timers are checked against all of them.
            const breaks = ctx.days.flatMap(day => {
                const att = attendance.get(`${userId}|${day.date}`);
                // A break nobody ended stops counting with its day.
                const until = att?.checkOut ?? (day.end >= now ? now : day.end);
                return (att?.breaks ?? []).map(b => ({ startedAt: b.startedAt, endedAt: b.endedAt ?? until }));
            });
            const rows: UserDayResult[] = ctx.days.map(day => {
                const att = attendance.get(`${userId}|${day.date}`) ?? null;
                const dayActivities = activitiesByUserDay.get(`${userId}|${day.date}`) ?? [];
                const metrics = TimesheetCalculatorService.calculateDayMetrics(att, sessions, day, now, isProjectFiltered, breaks);
                const anomalies = TimesheetCalculatorService.detectAnomalies(
                    metrics, att, sessions, dayActivities, day, now, isProjectFiltered
                );
                const health = TimesheetCalculatorService.calculateHealthSummary(anomalies);
                const timeline = options.withTimeline
                    ? TimesheetCalculatorService.buildTimeline(isProjectFiltered ? null : att, dayActivities)
                    : [];
                const hasData = metrics.totalWorkHours > 0 || anomalies.length > 0 || dayActivities.length > 0 || !!att?.checkIn;
                return {
                    hasData,
                    day: {
                        date: day.date,
                        checkInTime: att?.checkIn ? att.checkIn.toISOString() : null,
                        checkOutTime: att?.checkOut ? att.checkOut.toISOString() : null,
                        attendanceId: att?.attendanceId ?? null,
                        isEdited: !!att?.isEdited,
                        timesheetHealth: health,
                        anomalies,
                        activities: timeline,
                        ...metrics
                    }
                };
            });
            result.set(userId, rows);
        }
        return result;
    }

    private static async loadProfiles(userIds: string[]) {
        if (!userIds.length) return () => ({ fullName: 'Unknown', email: '', avatar: null as string | null });
        const users = await User.find({ _id: { $in: userIds.map(id => new Types.ObjectId(id)) } }).select('name email avatar').lean();
        const map = new Map<string, { fullName: string; email: string; avatar: string | null }>();
        for (const u of users as any[]) map.set(u._id.toString(), { fullName: u.name ?? 'Unknown', email: u.email ?? '', avatar: u.avatar ?? null });
        return (id: string) => map.get(id) ?? { fullName: 'Unknown', email: '', avatar: null };
    }

    /** Latest approval record per user that overlaps the range. */
    private static async loadApprovals(companyId: string, userIds: string[], ctx: RangeContext) {
        const docs = await TimesheetApproval.find({
            companyId: new Types.ObjectId(companyId),
            userId: { $in: userIds.map(id => new Types.ObjectId(id)) },
            periodStart: { $lte: toEndOfDay(ctx.endStr) },
            periodEnd: { $gte: toStartOfDay(ctx.startStr) }
        }).sort({ periodEnd: -1, updatedAt: -1 }).lean();
        const map = new Map<string, TimesheetUserSummary['approval']>();
        const exact = (d: any) =>
            new Date(d.periodStart).toISOString().slice(0, 10) === ctx.startStr &&
            new Date(d.periodEnd).toISOString().slice(0, 10) === ctx.endStr;
        // An exact match for the selected dates wins over any other overlapping period
        const ordered = [...(docs as any[])].sort((a, b) => Number(exact(b)) - Number(exact(a)));
        for (const d of ordered) {
            const k = d.userId.toString();
            if (map.has(k)) continue;
            map.set(k, {
                id: d._id.toString(),
                status: d.status,
                periodStart: new Date(d.periodStart).toISOString().slice(0, 10),
                periodEnd: new Date(d.periodEnd).toISOString().slice(0, 10),
                submittedAt: d.submittedAt ? new Date(d.submittedAt).toISOString() : null,
                rejectionReason: d.rejectionReason ?? null
            });
        }
        return map;
    }

    /** Resolve which users a non-paginated endpoint covers. */
    private static async resolveUserScope(
        companyId: string,
        requestingUserId: string,
        role: string,
        ctx: RangeContext,
        employeeId?: string,
        projectId?: string
    ): Promise<string[]> {
        const targetUserId = await TimesheetService.resolveTargetUserId(companyId, requestingUserId, role, employeeId);
        if (projectId) await TimesheetService.enforceProjectAccess(companyId, targetUserId ?? requestingUserId, role, projectId);
        if (targetUserId) return [targetUserId];
        if (projectId) return TimesheetService.getProjectUserIds(companyId, projectId, ctx);
        const { userIds } = await TimesheetService.getCompanyEmployeeIds(companyId, 1, 1000);
        return userIds;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // PUBLIC API
    // ──────────────────────────────────────────────────────────────────────────

    /** Main timesheet table + summary cards. */
    static async getTimesheetData(
        companyId: string,
        requestingUserId: string,
        role: string,
        filter: TimesheetFilter
    ): Promise<TimesheetResponse> {
        const { projectId, page, pageSize } = filter;
        const ctx = await TimesheetService.resolveRange(companyId, filter.startDate, filter.endDate);

        const targetUserId = await TimesheetService.resolveTargetUserId(companyId, requestingUserId, role, filter.employeeId);
        if (projectId) {
            await TimesheetService.enforceProjectAccess(companyId, targetUserId ?? requestingUserId, role, projectId);
        }

        let userIds: string[];
        let total: number;
        if (targetUserId) {
            userIds = [targetUserId];
            total = 1;
        } else if (projectId) {
            const all = await TimesheetService.getProjectUserIds(companyId, projectId, ctx);
            total = all.length;
            userIds = all.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize);
        } else {
            const result = await TimesheetService.getCompanyEmployeeIds(companyId, page, pageSize);
            userIds = result.userIds;
            total = result.total;
        }

        if (!userIds.length) return TimesheetService.emptyResponse(ctx, page, pageSize);

        const [perUser, profileOf, approvals] = await Promise.all([
            TimesheetService.computeUserDays(companyId, userIds, ctx, projectId, { withTimeline: true }),
            TimesheetService.loadProfiles(userIds),
            TimesheetService.loadApprovals(companyId, userIds, ctx)
        ]);

        const users: TimesheetUserSummary[] = userIds.map(userId => {
            const rows = perUser.get(userId) ?? [];
            const dailyHours: Record<string, TimesheetDayData> = {};
            const activeHealth: TimesheetHealthSummary[] = [];
            let flags = 0;
            for (const r of rows) {
                dailyHours[r.day.date] = r.day;
                flags += r.day.anomalies.length;
                if (r.hasData) activeHealth.push(r.day.timesheetHealth);
            }
            const totals = TimesheetCalculatorService.sumMetrics(rows.map(r => r.day));
            return {
                userId,
                ...profileOf(userId),
                timesheetHealth: TimesheetCalculatorService.calculatePeriodHealth(activeHealth, flags),
                dailyHours,
                totalProductionHours: totals.productionHours,
                totalBreakHours: totals.breakHours,
                totalIdleHours: totals.idleHours,
                totalMeetingHours: 0,
                totalEfficientHours: 0,
                totalInefficientHours: 0,
                totalOvertimeHours: totals.overtimeHours,
                totalWorkHours: totals.totalWorkHours,
                totalProductivityScore: totals.productivityScore,
                daysWorked: rows.filter(r => r.day.totalWorkHours > 0).length,
                approval: approvals.get(userId) ?? null
            };
        });

        const grandProduction = r2(users.reduce((s, u) => s + u.totalProductionHours, 0));
        const grandWork = r2(users.reduce((s, u) => s + u.totalWorkHours, 0));

        return {
            startDate: ctx.startStr,
            endDate: ctx.endStr,
            timezone: ctx.timezone,
            users,
            grandTotalProductionHours: grandProduction,
            grandTotalBreakHours: r2(users.reduce((s, u) => s + u.totalBreakHours, 0)),
            grandTotalIdleHours: r2(users.reduce((s, u) => s + u.totalIdleHours, 0)),
            grandTotalMeetingHours: 0,
            grandTotalOvertimeHours: r2(users.reduce((s, u) => s + u.totalOvertimeHours, 0)),
            grandTotalWorkHours: grandWork,
            grandProductivityScore: TimesheetCalculatorService.safePercentage(grandProduction, grandWork),
            pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) }
        };
    }

    /** Daily trend: per day, the sum over the users in scope (productivity from summed hours). */
    static async getProductivityTrend(
        companyId: string,
        requestingUserId: string,
        role: string,
        filter: TimesheetFilter
    ): Promise<{ date: string; metrics: ProductivityMetrics }[]> {
        const ctx = await TimesheetService.resolveRange(companyId, filter.startDate, filter.endDate);
        const userIds = await TimesheetService.resolveUserScope(
            companyId, requestingUserId, role, ctx, filter.employeeId, filter.projectId
        );
        if (!userIds.length) return ctx.days.map(d => ({ date: d.date, metrics: TimesheetCalculatorService.zeroMetrics() }));

        const perUser = await TimesheetService.computeUserDays(companyId, userIds, ctx, filter.projectId, { withTimeline: false });
        return ctx.days.map((d, i) => ({
            date: d.date,
            metrics: TimesheetCalculatorService.sumMetrics(userIds.map(u => perUser.get(u)![i].day))
        }));
    }

    /**
     * Compare two periods (one employee, or everyone when no employee is chosen), on one project when it is chosen.
     * percentageChange = (current − previous) / previous × 100, null when previous is 0.
     * For productivityScore the change is in percentage points.
     */
    static async comparePeriods(
        companyId: string,
        requestingUserId: string,
        role: string,
        currentPeriod: PeriodFilter,
        previousPeriod: PeriodFilter,
        employeeId?: string,
        projectId?: string
    ): Promise<ComparisonMetric[]> {
        const [currentCtx, previousCtx] = await Promise.all([
            TimesheetService.resolveRange(companyId, currentPeriod.startDate, currentPeriod.endDate),
            TimesheetService.resolveRange(companyId, previousPeriod.startDate, previousPeriod.endDate)
        ]);

        const totalsFor = async (ctx: RangeContext) => {
            // Per period: with a project filter, different people can have worked on it before.
            const userIds = await TimesheetService.resolveUserScope(companyId, requestingUserId, role, ctx, employeeId, projectId);
            if (!userIds.length) return TimesheetCalculatorService.zeroMetrics();
            const perUser = await TimesheetService.computeUserDays(companyId, userIds, ctx, projectId, { withTimeline: false });
            const rows: ProductivityMetrics[] = [];
            perUser.forEach(list => list.forEach(r => rows.push(r.day)));
            return TimesheetCalculatorService.sumMetrics(rows);
        };
        const [current, previous] = await Promise.all([totalsFor(currentCtx), totalsFor(previousCtx)]);

        const makeMetric = (key: string, curr: number, prev: number, points = false): ComparisonMetric => {
            const diff = r2(curr - prev);
            let percentageChange: number | null;
            if (points) percentageChange = Math.round(diff * 10) / 10;
            else percentageChange = prev > 0 ? Math.round((diff / prev) * 1000) / 10 : null;
            return {
                metric: key,
                currentValue: curr,
                previousValue: prev,
                percentageChange,
                trend: diff > 0 ? 'UP' : diff < 0 ? 'DOWN' : 'FLAT'
            };
        };

        return [
            makeMetric('totalWorkHours', current.totalWorkHours, previous.totalWorkHours),
            makeMetric('productionHours', current.productionHours, previous.productionHours),
            makeMetric('breakHours', current.breakHours, previous.breakHours),
            makeMetric('productivityScore', current.productivityScore, previous.productivityScore, true)
        ];
    }

    /** Production (WORK) hours per project inside the range, clipped to the range. */
    static async getProjectDistribution(
        companyId: string,
        requestingUserId: string,
        role: string,
        filter: TimesheetFilter
    ): Promise<ProjectDistribution[]> {
        const ctx = await TimesheetService.resolveRange(companyId, filter.startDate, filter.endDate);
        const targetUserId = await TimesheetService.resolveTargetUserId(companyId, requestingUserId, role, filter.employeeId);

        const query: Record<string, unknown> = {
            companyId: new Types.ObjectId(companyId),
            ...TimesheetService.sessionOverlapFilter(ctx)
        };
        if (targetUserId) query.userId = new Types.ObjectId(targetUserId);
        if (filter.projectId) {
            await TimesheetService.enforceProjectAccess(companyId, targetUserId ?? requestingUserId, role, filter.projectId);
            query.projectId = new Types.ObjectId(filter.projectId);
        }
        const sessions = (await TimeTracking.find(query).lean()) as ITimeTracking[];

        const now = new Date();
        const breaksByUser = await TimesheetService.loadBreaks(companyId, [...new Set(sessions.map(s => s.userId.toString()))], ctx, now);
        const projectMs = new Map<string, number>();
        for (const s of sessions) {
            const pId = s.projectId?.toString();
            if (!pId) continue;
            const { workMs } = TimesheetCalculatorService.clippedIntervalMs([s], ctx.start, ctx.end, now, breaksByUser.get(s.userId.toString()));
            if (workMs > 0) projectMs.set(pId, (projectMs.get(pId) ?? 0) + workMs);
        }
        if (!projectMs.size) return [];

        const projectIds = Array.from(projectMs.keys());
        const projects = await Project.find({ _id: { $in: projectIds } }).select('name').lean();
        const nameMap = new Map((projects as any[]).map(p => [p._id.toString(), p.name]));
        const totalMs = Array.from(projectMs.values()).reduce((a, b) => a + b, 0);

        return projectIds
            .map(pId => ({
                projectId: pId,
                projectName: nameMap.get(pId) ?? 'Unknown Project',
                totalHours: TimesheetCalculatorService.msToHours(projectMs.get(pId)!),
                percentageOfTrackedTime: TimesheetCalculatorService.safePercentage(projectMs.get(pId)!, totalMs)
            }))
            .sort((a, b) => b.totalHours - a.totalHours);
    }

    /** Breaks taken in the range, per user, so task time is counted the same way as in the table. */
    private static async loadBreaks(companyId: string, userIds: string[], ctx: RangeContext, now: Date) {
        const records = (await Attendance.find({
            companyId: new Types.ObjectId(companyId),
            employeeId: { $in: userIds.map(id => new Types.ObjectId(id)) },
            date: { $gte: ctx.startStr, $lte: ctx.endStr }
        }).select('employeeId date actual.lastCheckOut').lean()) as any[];
        const breaks = await BreakService.breaksOf(records.map(a => a._id));
        const dayEnds = new Map(ctx.days.map(d => [d.date, d.end]));
        const byUser = new Map<string, { startedAt: Date; endedAt: Date }[]>();
        for (const a of records) {
            const dayEnd = dayEnds.get(a.date) ?? now;
            const until = a.actual?.lastCheckOut ? new Date(a.actual.lastCheckOut) : dayEnd >= now ? now : dayEnd;
            const list = byUser.get(a.employeeId.toString()) ?? [];
            for (const b of breaks.get(a._id.toString()) ?? []) list.push({ startedAt: b.startedAt, endedAt: b.endedAt ?? until });
            byUser.set(a.employeeId.toString(), list);
        }
        return byUser;
    }

    /** Chronological timeline for one user on one (company-local) date. */
    static async getTimeline(
        companyId: string,
        requestingUserId: string,
        role: string,
        targetUserId: string,
        date: string
    ): Promise<TimelineEntry[]> {
        const isAdmin = TimesheetService.isAdminRole(role);
        if (!isAdmin && targetUserId !== requestingUserId) {
            throw AppError.forbidden('CANNOT_VIEW_ANOTHER_EMPLOYEES_TIMELINE');
        }
        if (isAdmin && targetUserId !== requestingUserId) {
            await TimesheetService.enforceEmployeeBelongsToCompany(companyId, targetUserId);
        }

        const ctx = await TimesheetService.resolveRange(companyId, toStartOfDay(date), toEndOfDay(date));
        const { attendance, activities } = await TimesheetService.loadRawData(companyId, [targetUserId], ctx);
        const enriched = await TimesheetService.enrichActivities(activities);
        return TimesheetCalculatorService.buildTimeline(attendance.get(`${targetUserId}|${date}`) ?? null, enriched);
    }

    /** Anomalies per day; on company-wide views each anomaly carries the employee's name. */
    static async getAnomalies(
        companyId: string,
        requestingUserId: string,
        role: string,
        filter: TimesheetFilter
    ): Promise<{ date: string; anomalies: AnomalyRecord[] }[]> {
        const ctx = await TimesheetService.resolveRange(companyId, filter.startDate, filter.endDate);
        const userIds = await TimesheetService.resolveUserScope(
            companyId, requestingUserId, role, ctx, filter.employeeId, filter.projectId
        );
        if (!userIds.length) return [];

        const [perUser, profileOf] = await Promise.all([
            TimesheetService.computeUserDays(companyId, userIds, ctx, filter.projectId, { withTimeline: false }),
            TimesheetService.loadProfiles(userIds)
        ]);

        return ctx.days
            .map((d, i) => ({
                date: d.date,
                anomalies: userIds.flatMap(u =>
                    perUser.get(u)![i].day.anomalies.map(a => ({ ...a, userId: u, employeeName: profileOf(u).fullName }))
                )
            }))
            .filter(d => d.anomalies.length > 0)
            .reverse(); // most recent day first
    }

    // ──────────────────────────────────────────────────────────────────────────
    // APPROVAL WORKFLOW
    // ──────────────────────────────────────────────────────────────────────────

    /**
     * Member submits their timesheet for a period.
     * Creates a TimesheetApproval record in SUBMITTED state.
     * Returns 409 if already submitted for the same period.
     */
    static async submitTimesheet(
        companyId: string,
        userId: string,
        periodStartStr: string,
        periodEndStr: string
    ): Promise<ITimesheetApproval> {
        const periodStart = toStartOfDay(periodStartStr);
        const periodEnd   = toEndOfDay(periodEndStr);
        const companyObjId = new Types.ObjectId(companyId);
        const userObjId = new Types.ObjectId(userId);
        const fmt = (d: Date) => new Date(d).toISOString().slice(0, 10);

        // Any other period that shares days with this one and is still in play blocks the submit
        const clash = await TimesheetApproval.findOne({
            companyId: companyObjId,
            userId: userObjId,
            status: { $in: [TimesheetApprovalStatus.SUBMITTED, TimesheetApprovalStatus.APPROVED, TimesheetApprovalStatus.LOCKED] },
            periodStart: { $lte: periodEnd },
            periodEnd: { $gte: periodStart },
        }).lean();

        if (clash) {
            const same = fmt(clash.periodStart) === periodStartStr && fmt(clash.periodEnd) === periodEndStr;
            const label = same ? 'This period' : `Your timesheet for ${fmt(clash.periodStart)} to ${fmt(clash.periodEnd)}`;
            if (clash.status === TimesheetApprovalStatus.LOCKED) throw AppError.conflict(`${label} is locked and can't be changed.`);
            if (clash.status === TimesheetApprovalStatus.APPROVED) throw AppError.conflict(`${label} is already approved.`);
            throw AppError.conflict(`${label} is already waiting for approval.`);
        }

        const approval = await TimesheetApproval.findOneAndUpdate(
            { companyId: companyObjId, userId: userObjId, periodStart, periodEnd },
            {
                $set: { status: TimesheetApprovalStatus.SUBMITTED, submittedAt: new Date() },
                // A resubmit after a rejection starts a fresh review
                $unset: { rejectionReason: 1, reviewedBy: 1, reviewedAt: 1 },
                $setOnInsert: { companyId: companyObjId, userId: userObjId, periodStart, periodEnd },
            },
            { upsert: true, returnDocument: 'after' }
        );

        return approval!;
    }

    /**
     * Admin approves, rejects, or locks a TimesheetApproval.
     * Verifies the approval belongs to the admin's company.
     */
    static async reviewTimesheet(
        companyId: string,
        adminId: string,
        timesheetId: string,
        action: 'APPROVE' | 'REJECT' | 'LOCK',
        reason?: string
    ): Promise<ITimesheetApproval> {
        const approval = await TimesheetApproval.findOne({
            _id:       new Types.ObjectId(timesheetId),
            companyId: new Types.ObjectId(companyId)
        });

        if (!approval) {
            throw AppError.notFound('Timesheet not found.');
        }

        if (approval.status === TimesheetApprovalStatus.LOCKED) {
            throw AppError.conflict('This timesheet is locked and can no longer be changed.');
        }
        if ((action === 'APPROVE' || action === 'REJECT') && approval.status !== TimesheetApprovalStatus.SUBMITTED) {
            throw AppError.conflict(`Only timesheets waiting for approval can be ${action === 'APPROVE' ? 'approved' : 'rejected'}.`);
        }
        if (action === 'LOCK' && approval.status !== TimesheetApprovalStatus.APPROVED) {
            throw AppError.conflict('Approve the timesheet before locking it.');
        }

        if (action === 'REJECT' && (!reason || !reason.trim())) {
            throw AppError.badRequest('Please give a reason for rejecting.');
        }

        const now = new Date();
        approval.reviewedBy  = new Types.ObjectId(adminId);
        approval.reviewedAt  = now;

        if (action === 'APPROVE') {
            approval.status = TimesheetApprovalStatus.APPROVED;
            approval.rejectionReason = undefined;
        } else if (action === 'REJECT') {
            approval.status          = TimesheetApprovalStatus.REJECTED;
            approval.rejectionReason = reason!.trim();
        } else {
            approval.status = TimesheetApprovalStatus.LOCKED;
        }

        await approval.save();
        return approval;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // CORRECTIONS
    // ──────────────────────────────────────────────────────────────────────────

    /**
     * Admin fixes an employee's check-in / check-out for one day.
     * The change goes through the attendance adjustment flow (recalculates worked time, late
     * and overtime minutes, writes the audit log) and is approved straight away. A timesheet
     * correction record keeps the before/after for the timesheet history.
     */
    static async correctDay(
        companyId: string,
        adminId: string,
        data: { userId: string; date: string; checkIn?: string | null; checkOut?: string | null; reason: string },
        req?: Request
    ) {
        await TimesheetService.enforceEmployeeBelongsToCompany(companyId, data.userId);
        const companyObjId = new Types.ObjectId(companyId);
        const userObjId = new Types.ObjectId(data.userId);

        const locked = await TimesheetApproval.exists({
            companyId: companyObjId,
            userId: userObjId,
            status: TimesheetApprovalStatus.LOCKED,
            periodStart: { $lte: toEndOfDay(data.date) },
            periodEnd: { $gte: toStartOfDay(data.date) },
        });
        if (locked) throw AppError.conflict('This day is in a locked timesheet and can no longer be changed.');

        const ctx = await TimesheetService.resolveRange(companyId, toStartOfDay(data.date), toEndOfDay(data.date));
        const [y, m, d] = data.date.split('-').map(Number);
        const at = (hhmm: string) => {
            const [h, min] = hhmm.split(':').map(Number);
            return DashboardDateRangeService.getUtcDateForTimezone(y, m, d, h, min, 0, 0, ctx.timezone);
        };

        let attendance: any = await Attendance.findOne({ companyId: companyObjId, employeeId: userObjId, date: data.date });

        const checkIn = data.checkIn ? at(data.checkIn) : attendance?.actual?.firstCheckIn ?? null;
        let checkOut = data.checkOut ? at(data.checkOut) : attendance?.actual?.lastCheckOut ?? null;
        if (!checkIn) throw AppError.badRequest('Add a check-in time — this day has none yet.');
        // Check-out earlier than check-in means it was after midnight (night shift)
        if (checkOut && checkOut.getTime() <= checkIn.getTime()) {
            if (!data.checkOut) throw AppError.badRequest('Check-in must be before the existing check-out.');
            checkOut = new Date(checkOut.getTime() + 24 * 3600_000);
        }
        if (checkOut && checkOut.getTime() - checkIn.getTime() > 24 * 3600_000) {
            throw AppError.badRequest('A work day can be at most 24 hours long.');
        }
        if (checkIn.getTime() > Date.now() || (checkOut && checkOut.getTime() > Date.now())) {
            throw AppError.badRequest("Times can't be in the future.");
        }

        if (!attendance) {
            const shift = await AttendanceCalculationService.resolveShiftSchedule(companyId, data.userId, new Date(`${data.date}T12:00:00Z`));
            attendance = await Attendance.create({
                companyId: companyObjId,
                employeeId: userObjId,
                date: data.date,
                status: AttendanceStatus.ABSENT,
                shiftId: shift.shiftId || null,
                scheduled: {
                    startTime: shift.scheduledStartTime || null,
                    endTime: shift.scheduledEndTime || null,
                    workingMinutes: shift.scheduledWorkingMinutes || 480,
                    shiftName: shift.shiftName || 'General Shift',
                    shiftCode: shift.shiftCode || 'GEN',
                    gracePeriodMinutes: shift.gracePeriodMinutes || 0,
                    earlyCheckoutGraceMinutes: shift.earlyCheckoutGraceMinutes || 0,
                },
                actual: { firstCheckIn: null, lastCheckOut: null, workedMinutes: 0 },
                metrics: { lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0 },
            });
        }

        const pending = await AttendanceAdjustment.exists({ attendanceId: attendance._id, status: AdjustmentStatus.PENDING });
        if (pending) {
            throw AppError.conflict('The employee already asked to correct this day. Review that request in Attendance first.');
        }

        const before = {
            checkIn: attendance.actual?.firstCheckIn ? new Date(attendance.actual.firstCheckIn).toISOString() : null,
            checkOut: attendance.actual?.lastCheckOut ? new Date(attendance.actual.lastCheckOut).toISOString() : null,
        };
        const after = { checkIn: checkIn.toISOString(), checkOut: checkOut ? checkOut.toISOString() : null };

        const adjustment = await AttendanceAdjustment.create({
            companyId: companyObjId,
            employeeId: userObjId,
            attendanceId: attendance._id,
            date: data.date,
            oldValues: {
                status: attendance.status,
                firstCheckIn: attendance.actual?.firstCheckIn || null,
                lastCheckOut: attendance.actual?.lastCheckOut || null,
                workedMinutes: attendance.actual?.workedMinutes || 0,
            },
            requestedValues: {
                status: attendance.status === AttendanceStatus.ABSENT ? AttendanceStatus.PRESENT : attendance.status,
                firstCheckIn: checkIn,
                lastCheckOut: checkOut,
                workedMinutes: checkOut
                    ? AttendanceCalculationService.calculateWorkedMinutes(checkIn, checkOut, await BreakService.minutesBetween(attendance._id, checkIn, checkOut))
                    : 0,
            },
            reason: data.reason.trim(),
            requestedBy: new Types.ObjectId(adminId),
            status: AdjustmentStatus.PENDING,
        });
        await AttendanceAdjustmentService.approveAdjustment(companyId, adjustment._id.toString(), adminId);

        const correction = await TimesheetCorrection.create({
            companyId: companyObjId,
            userId: userObjId,
            attendanceId: attendance._id,
            fieldChanged: 'checkInOut',
            originalValue: before,
            newValue: after,
            changedBy: new Types.ObjectId(adminId),
            reason: data.reason.trim(),
        });

        AuditLogService.log({
            action: AuditAction.OTHER,
            actorId: adminId,
            targetUserId: data.userId,
            companyId,
            description: `Timesheet corrected for ${data.date}. Reason: ${data.reason.trim()}`,
            metadata: { correctionId: correction._id.toString(), date: data.date, before, after },
            req,
        });

        return { date: data.date, ...after };
    }

    /** Admin review queue: timesheets by status, newest first, with the employee's name. */
    static async listApprovals(
        companyId: string,
        params: { status?: TimesheetApprovalStatus; page: number; pageSize: number }
    ) {
        const match: Record<string, unknown> = { companyId: new Types.ObjectId(companyId) };
        if (params.status) match.status = params.status;
        const [docs, total] = await Promise.all([
            TimesheetApproval.find(match)
                .sort({ submittedAt: -1, updatedAt: -1 })
                .skip((params.page - 1) * params.pageSize)
                .limit(params.pageSize)
                .lean(),
            TimesheetApproval.countDocuments(match),
        ]);
        const profileOf = await TimesheetService.loadProfiles([...new Set(docs.map((d) => d.userId.toString()))]);
        const reviewerOf = await TimesheetService.loadProfiles(
            [...new Set(docs.filter((d) => d.reviewedBy).map((d) => d.reviewedBy!.toString()))]
        );
        const counts = await TimesheetApproval.aggregate([
            { $match: { companyId: new Types.ObjectId(companyId) } },
            { $group: { _id: '$status', n: { $sum: 1 } } },
        ]);

        return {
            approvals: docs.map((d) => ({
                id: d._id.toString(),
                userId: d.userId.toString(),
                ...profileOf(d.userId.toString()),
                status: d.status,
                periodStart: new Date(d.periodStart).toISOString().slice(0, 10),
                periodEnd: new Date(d.periodEnd).toISOString().slice(0, 10),
                submittedAt: d.submittedAt ? new Date(d.submittedAt).toISOString() : null,
                reviewedAt: d.reviewedAt ? new Date(d.reviewedAt).toISOString() : null,
                reviewedBy: d.reviewedBy ? reviewerOf(d.reviewedBy.toString()).fullName : null,
                rejectionReason: d.rejectionReason ?? null,
            })),
            counts: Object.fromEntries(counts.map((c: any) => [c._id, c.n])),
            pagination: { page: params.page, pageSize: params.pageSize, total, totalPages: Math.max(1, Math.ceil(total / params.pageSize)) },
        };
    }

    // ──────────────────────────────────────────────────────────────────────────
    // UTILITY
    // ──────────────────────────────────────────────────────────────────────────

    private static emptyResponse(ctx: RangeContext, page: number, pageSize: number): TimesheetResponse {
        return {
            startDate: ctx.startStr,
            endDate: ctx.endStr,
            timezone: ctx.timezone,
            users: [],
            grandTotalProductionHours: 0,
            grandTotalBreakHours: 0,
            grandTotalIdleHours: 0,
            grandTotalMeetingHours: 0,
            grandTotalOvertimeHours: 0,
            grandTotalWorkHours: 0,
            grandProductivityScore: 0,
            pagination: { page, pageSize, total: 0, totalPages: 1 }
        };
    }
}
