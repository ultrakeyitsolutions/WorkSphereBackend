import { Types } from 'mongoose';
import {
    ILiveOverviewSummary,
    IEmployeePresenceRecord,
    IProjectLiveMetrics,
    IAttendanceSnapshotRecord,
    AlertStatus,
} from '../live-monitoring.types';
import { EmployeePresenceService } from './employee-presence.service';
import { MonitoringActivity } from '../models/monitoring-activity.model';
import { MonitoringAlert } from '../models/monitoring-alert.model';
import { Project } from '../../projects/project.model';
import { ProjectStatus } from '../../projects/project.types';
import { Task } from '../../../tasks/task.model';
import { Attendance } from '../../../attendance/attendance.model';
import { DEFAULT_BREAK_LIMIT_MINUTES } from '../../../attendance/breaks/break.rules';
import CompanyMember from '../../invitations/company-member.model';
import LeaveRequest from '../../../attendance/leave.model';
import { LeaveStatus } from '../../../attendance/attendance.types';
import { buildTaskContext, liveProjectMatch } from '../../../dashboard/utils/dashboard-metrics';
import { ProjectHealthService } from '../../../dashboard/services/project-health.service';
import AttendanceEvent from '../../../attendance/attendance-event.model';
import { AttendanceEventType } from '../../../attendance/attendance.types';
import { sumBreakMinutes, encodeCursor, decodeCursor } from '../../detailed-monitoring/detailed-monitoring.utils';
import { LiveSignal } from './live-signal.service';
import { MonitoringAlertService } from './monitoring-alert.service';

/** A break longer than this shows up under "Needs attention". */
export const LONG_BREAK_MINUTES = DEFAULT_BREAK_LIMIT_MINUTES;

/** On a break longer than the company allows for that kind of break. */
const isLongBreak = (e: IEmployeePresenceRecord, nowMs: number) => {
    const limit = e.breakLimitMinutes === undefined ? LONG_BREAK_MINUTES : e.breakLimitMinutes;
    return e.workStatus === 'ON_BREAK' && !!e.breakStartedAt && limit !== null && nowMs - new Date(e.breakStartedAt).getTime() >= limit * 60_000;
};

/** Most useful order for "who is doing what right now". */
const STATUS_ORDER: Record<string, number> = { WORKING: 0, IN_MEETING: 1, ON_BREAK: 2, IDLE: 3, CHECKED_OUT: 4, ON_LEAVE: 5, OFFLINE: 6, NOT_RECORDED: 7 };

/** Activity feed categories → event type prefixes. */
const ACTIVITY_CATEGORIES: Record<string, RegExp> = {
    task: /^task\./,
    attendance: /^(attendance|break)\./,
    meeting: /^meeting\./,
    project: /^project\./,
    presence: /^(presence|employee)\./,
    alert: /^alert\./,
};

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const activityDto = (act: any) => ({
    id: String(act._id),
    eventId: act.eventId,
    sequence: act.sequence,
    eventType: act.eventType,
    actor: {
        userId: act.actorId ? String(act.actorId) : undefined,
        displayName: act.actorName || 'System',
        avatar: act.actorAvatar || undefined,
    },
    employee: act.employeeId ? { userId: String(act.employeeId), displayName: act.employeeName || undefined } : undefined,
    project: act.projectId ? { id: String(act.projectId), name: act.projectName || undefined } : undefined,
    task: act.taskId ? { id: String(act.taskId), title: act.taskTitle || undefined } : undefined,
    summary: act.summary,
    occurredAt: new Date(act.occurredAt).toISOString(),
    metadata: act.metadata || {},
});

export class LiveMonitoringService {
    // 5-second in-memory snapshot cache per company to eliminate repeated DB hammering and duplicate React mount effects
    private static overviewCache = new Map<string, { data: ILiveOverviewSummary; cachedAt: number }>();
    private static inFlightOverview = new Map<string, Promise<ILiveOverviewSummary>>();
    private static readonly CACHE_TTL_MS = 5000;

    /**
     * Highly optimized parallelized dashboard overview snapshot aggregation
     */
    public static async getDashboardOverview(
        companyId: string,
        forceRefresh = false
    ): Promise<ILiveOverviewSummary> {
        const nowMs = Date.now();
        if (!forceRefresh) {
            const cached = this.overviewCache.get(companyId);
            if (cached && nowMs - cached.cachedAt < this.CACHE_TTL_MS) {
                return cached.data;
            }
        }

        // Return existing in-flight promise if another request for this company is already executing
        const existingPromise = this.inFlightOverview.get(companyId);
        if (existingPromise) {
            return existingPromise;
        }

        const taskPromise = (async () => {
            try {
                return await this.fetchDashboardOverviewInternal(companyId);
            } finally {
                this.inFlightOverview.delete(companyId);
            }
        })();

        this.inFlightOverview.set(companyId, taskPromise);
        return await taskPromise;
    }

    /**
     * Overview counters, built from the same per-employee records as the roster
     * (EmployeePresenceService) so cards and lists always agree.
     *
     *   employees.*            counts of presenceStatus / workStatus
     *   attendance.checkedIn   employees with a check-in today (still in or already out)
     *   attendance.currentlyCheckedIn / checkedOut
     *   attendance.lateArrivals late minutes recorded at check-in
     *   attendance.halfDay     attendance status HALF_DAY
     *   attendance.onApprovedLeave approved leave today and not checked in
     *   attendance.notCheckedIn total − checkedIn − onApprovedLeave
     *   attendance.attendanceRate checkedIn ÷ (total − onApprovedLeave) × 100
     *   projects.*             open tasks in ACTIVE projects, split so the parts add up:
     *                          overdue (past due) · blocked (blocked/on-hold status, not overdue)
     *                          · inProgress (every other open task) · completed
     */
    private static async fetchDashboardOverviewInternal(companyId: string): Promise<ILiveOverviewSummary> {
        const nowMs = Date.now();
        const companyObjId = new Types.ObjectId(companyId);

        // Keep alerts current without a cron: re-check at most every few minutes, in the background.
        MonitoringAlertService.evaluateInBackground(companyId);

        const [records, projectStats, alertGroups, recentAlerts, recentActivities] = await Promise.all([
            EmployeePresenceService.resolveCompanyEmployeesPresence(companyId),
            this.computeProjectTaskStats(companyObjId),
            MonitoringAlert.aggregate([
                { $match: { companyId: companyObjId, status: { $in: [AlertStatus.ACTIVE, AlertStatus.ACKNOWLEDGED] } } },
                { $group: { _id: { status: '$status', severity: '$severity' }, n: { $sum: 1 } } },
            ]),
            MonitoringAlert.find({ companyId: companyObjId, status: AlertStatus.ACTIVE })
                .sort({ createdAt: -1 })
                .limit(5)
                .select('alertType severity title summary resourceType resourceId status createdAt metadata companyId')
                .lean(),
            MonitoringActivity.find({ companyId: companyObjId })
                .sort({ occurredAt: -1, _id: -1 })
                .limit(10)
                .select('eventId sequence eventType actorId actorName actorAvatar employeeId projectId taskId summary occurredAt')
                .lean(),
        ]);
        let activeAlertsCount = 0, seenAlertsCount = 0, criticalCount = 0, warningCount = 0, infoCount = 0;
        for (const g of alertGroups as any[]) {
            if (g._id.status === AlertStatus.ACTIVE) {
                activeAlertsCount += g.n;
                if (['CRITICAL', 'HIGH'].includes(g._id.severity)) criticalCount += g.n;
                else if (['WARNING', 'MEDIUM'].includes(g._id.severity)) warningCount += g.n;
                else infoCount += g.n;
            } else seenAlertsCount += g.n;
        }

        const count = (fn: (r: IEmployeePresenceRecord) => boolean) => records.reduce((n, r) => n + (fn(r) ? 1 : 0), 0);
        const total = records.length;
        const online = count((r) => r.presenceStatus === 'ONLINE');
        const working = count((r) => r.workStatus === 'WORKING');
        const onBreak = count((r) => r.workStatus === 'ON_BREAK');
        const inMeeting = count((r) => r.workStatus === 'IN_MEETING');
        const onLeave = count((r) => r.workStatus === 'ON_LEAVE');
        const checkedIn = count((r) => !!r.checkInTime);
        const currentlyCheckedIn = count((r) => !!r.isCheckedIn);
        const late = count((r) => !!r.checkInTime && !!r.isLate);
        const halfDay = count((r) => r.attendanceStatus === 'HALF_DAY');
        const expected = Math.max(0, total - onLeave);
        const longBreaks = count((r) => isLongBreak(r, nowMs));
        const idle = count((r) => r.workStatus === 'IDLE');
        const checkedOut = count((r) => r.workStatus === 'CHECKED_OUT');
        const notCheckedIn = Math.max(0, total - checkedIn - onLeave);

        const summary: ILiveOverviewSummary = {
            companyId,
            snapshotTimestamp: new Date().toISOString(),
            employees: {
                totalActive: total,
                online,
                offline: total - online,
                working,
                onBreak,
                inMeeting,
                onLeave,
            },
            presence: {
                totalEmployees: total,
                onlineEmployees: online,
                offlineEmployees: total - online,
                workingEmployees: working,
                onBreakEmployees: onBreak,
                inMeetingEmployees: inMeeting,
                onLeaveEmployees: onLeave,
            },
            attendance: {
                checkedIn,
                notCheckedIn,
                lateArrivals: late,
                halfDay,
                currentlyOnBreak: onBreak,
                onApprovedLeave: onLeave,
                attendanceRate: expected > 0 ? Math.round((checkedIn / expected) * 1000) / 10 : 0,
                currentlyCheckedIn,
                checkedOut: checkedIn - currentlyCheckedIn,
            },
            projects: projectStats,
            alerts: {
                activeCount: activeAlertsCount,
                acknowledgedCount: seenAlertsCount,
                criticalCount,
                warningCount,
                infoCount,
                recent: recentAlerts.map((a) => MonitoringAlertService.toDto(a)),
            },
            // Plain counts for the "Needs attention" list (each one links to a filtered view).
            attention: {
                notCheckedIn,
                late,
                longBreaks,
                longBreakMinutes: LONG_BREAK_MINUTES,
                idle,
                checkedOut,
                openAlerts: activeAlertsCount,
                overdueTasks: projectStats.overdueTasks,
                atRiskProjects: projectStats.atRiskProjectsCount,
            },
            recentActivity: recentActivities.map(activityDto),
        };

        this.overviewCache.set(companyId, { data: summary, cachedAt: nowMs });
        return summary;
    }

    /** Per-project task breakdown (mutually exclusive buckets) for ACTIVE, live projects. */
    private static async aggregateProjectTasks(companyObjId: Types.ObjectId, projectIds: Types.ObjectId[]) {
        if (!projectIds.length) return new Map<string, { total: number; completed: number; overdue: number; blocked: number; inProgress: number }>();
        const ctx = await buildTaskContext(companyObjId);
        const S = ctx.statuses;
        const now = new Date();
        const rows = await Task.aggregate([
            { $match: { companyId: companyObjId, isArchived: { $ne: true }, projectId: { $in: projectIds }, statusId: { $nin: S.cancelledIds } } },
            {
                $project: {
                    projectId: 1,
                    isCompleted: {
                        $or: [
                            { $eq: [{ $type: '$completedDate' }, 'date'] },
                            { $in: [{ $ifNull: ['$statusId', null] }, S.completedIds] },
                        ],
                    },
                    isBlocked: { $in: [{ $ifNull: ['$statusId', null] }, S.blockedIds] },
                    due: { $ifNull: ['$dueDate', '$deliveryDate'] },
                },
            },
            {
                $project: {
                    projectId: 1,
                    isCompleted: 1,
                    isOverdue: {
                        $and: [{ $not: ['$isCompleted'] }, { $eq: [{ $type: '$due' }, 'date'] }, { $lt: ['$due', now] }],
                    },
                    isBlocked: 1,
                },
            },
            {
                $group: {
                    _id: '$projectId',
                    total: { $sum: 1 },
                    completed: { $sum: { $cond: ['$isCompleted', 1, 0] } },
                    overdue: { $sum: { $cond: ['$isOverdue', 1, 0] } },
                    blocked: {
                        $sum: { $cond: [{ $and: [{ $not: ['$isCompleted'] }, { $not: ['$isOverdue'] }, '$isBlocked'] }, 1, 0] },
                    },
                },
            },
        ]);
        const map = new Map<string, { total: number; completed: number; overdue: number; blocked: number; inProgress: number }>();
        for (const r of rows) {
            map.set(String(r._id), {
                total: r.total,
                completed: r.completed,
                overdue: r.overdue,
                blocked: r.blocked,
                inProgress: Math.max(0, r.total - r.completed - r.overdue - r.blocked),
            });
        }
        return map;
    }

    private static async computeProjectTaskStats(companyObjId: Types.ObjectId): Promise<ILiveOverviewSummary['projects']> {
        const projects = await Project.find({ ...liveProjectMatch(companyObjId), status: ProjectStatus.ACTIVE })
            .select('_id name endDate')
            .lean();
        const ids = projects.map((p: any) => p._id as Types.ObjectId);
        const stats = await this.aggregateProjectTasks(companyObjId, ids);

        let inProgress = 0, completed = 0, blocked = 0, overdue = 0, atRisk = 0;
        const now = new Date();
        for (const p of projects as any[]) {
            const st = stats.get(String(p._id)) || { total: 0, completed: 0, overdue: 0, blocked: 0, inProgress: 0 };
            inProgress += st.inProgress;
            completed += st.completed;
            blocked += st.blocked;
            overdue += st.overdue;
            const health = ProjectHealthService.evaluate(
                {
                    projectId: String(p._id),
                    projectName: p.name,
                    endDate: p.endDate || null,
                    totalTasks: st.total,
                    completedTasks: st.completed,
                    overdueTasks: st.overdue,
                    progressPercentage: st.total > 0 ? (st.completed / st.total) * 100 : 0,
                },
                now
            );
            if (health.status !== 'on_track') atRisk++;
        }
        return {
            activeProjects: projects.length,
            tasksInProgress: inProgress,
            completedTasks: completed,
            blockedTasks: blocked,
            overdueTasks: overdue,
            atRiskProjectsCount: atRisk,
        };
    }

    /**
     * Invalidate overview cache for a company (called when major domain event occurs)
     */
    public static invalidateOverviewCache(companyId?: string): void {
        if (companyId) {
            this.overviewCache.delete(companyId);
        } else {
            this.overviewCache.clear();
        }
    }

    /**
     * People list. Filters and counts run on the cached company snapshot (no extra
     * queries). `counts` are for the whole company (after search/designation filters,
     * before the status filter) so the status chips always add up.
     */
    public static async getLiveEmployees(
        companyId: string,
        params: {
            search?: string;
            teamId?: string;
            departmentId?: string;
            designation?: string;
            projectId?: string;
            presence?: 'ONLINE' | 'OFFLINE';
            workStatus?: string;
            attention?: string;
            taskStatus?: string;
            sortBy?: 'lastActivity' | 'name' | 'status' | 'recent' | 'checkIn' | 'worked';
            sortOrder?: 'asc' | 'desc';
            cursor?: string;
            limit?: number;
            page?: number;
            pageSize?: number;
        } = {}
    ): Promise<{
        employees: IEmployeePresenceRecord[];
        total: number;
        page: number;
        limit: number;
        counts: Record<string, number>;
        designations: string[];
        generatedAt: string;
    }> {
        const all = await EmployeePresenceService.resolveCompanyEmployeesPresence(companyId);
        const nowMs = Date.now();

        let scoped = all;
        if (params.search) {
            const q = params.search.trim().toLowerCase();
            if (q) {
                scoped = scoped.filter(
                    (e) =>
                        e.name.toLowerCase().includes(q) ||
                        (e.email || '').toLowerCase().includes(q) ||
                        (e.designation || '').toLowerCase().includes(q) ||
                        (e.currentTask?.title || '').toLowerCase().includes(q)
                );
            }
        }
        // `department` on a record is the department NAME (from the designation)
        const dept = params.departmentId || undefined;
        if (dept) scoped = scoped.filter((e) => e.department === dept);
        if (params.designation) scoped = scoped.filter((e) => e.designation === params.designation);
        if (params.projectId) scoped = scoped.filter((e) => e.currentTask?.projectId === params.projectId || e.currentProject?.id === params.projectId);
        if (params.presence) scoped = scoped.filter((e) => e.presenceStatus === params.presence);
        if (params.taskStatus) {
            scoped = scoped.filter((e) => e.currentTask?.taskStatus === params.taskStatus || e.currentTask?.status === params.taskStatus);
        }

        const counts: Record<string, number> = {
            ALL: scoped.length,
            WORKING: 0,
            IN_MEETING: 0,
            ON_BREAK: 0,
            IDLE: 0,
            CHECKED_OUT: 0,
            ON_LEAVE: 0,
            OFFLINE: 0,
            ONLINE: 0,
            LATE: 0,
            LONG_BREAK: 0,
        };
        for (const e of scoped) {
            const k = e.workStatus === 'NOT_RECORDED' ? 'OFFLINE' : e.workStatus;
            counts[k] = (counts[k] || 0) + 1;
            if (e.presenceStatus === 'ONLINE') counts.ONLINE++;
            if (e.checkInTime && e.isLate) counts.LATE++;
            if (isLongBreak(e, nowMs)) counts.LONG_BREAK++;
        }

        let list = scoped;
        if (params.workStatus) {
            list = list.filter((e) => (params.workStatus === 'OFFLINE' ? e.workStatus === 'OFFLINE' || e.workStatus === 'NOT_RECORDED' : e.workStatus === params.workStatus));
        }
        if (params.attention === 'LATE') list = list.filter((e) => !!e.checkInTime && !!e.isLate);
        else if (params.attention === 'LONG_BREAK') list = list.filter((e) => isLongBreak(e, nowMs));

        const order = params.sortOrder === 'asc' ? 1 : -1;
        const t = (v?: Date | string | null) => (v ? new Date(v).getTime() : 0);
        const byName = (a: IEmployeePresenceRecord, b: IEmployeePresenceRecord) => a.name.localeCompare(b.name);
        const sortBy = params.sortBy || 'status';
        list = [...list].sort((a, b) => {
            switch (sortBy) {
                case 'name':
                    return byName(a, b) * (params.sortOrder === 'desc' ? -1 : 1);
                case 'checkIn':
                    return (t(a.checkInTime) - t(b.checkInTime)) * -order || byName(a, b);
                case 'worked':
                    return ((a.workDurationMinutes || 0) - (b.workDurationMinutes || 0)) * order || byName(a, b);
                case 'lastActivity':
                case 'recent':
                    return (t(a.lastSeenAt) - t(b.lastSeenAt)) * order || byName(a, b);
                case 'status':
                default:
                    return (STATUS_ORDER[a.workStatus] ?? 9) - (STATUS_ORDER[b.workStatus] ?? 9) || byName(a, b);
            }
        });

        const total = list.length;
        const limit = Math.min(100, Math.max(1, params.pageSize || params.limit || 24));
        const page = Math.min(Math.max(1, params.page || 1), Math.max(1, Math.ceil(total / limit)));
        const designations = [...new Set(all.map((e) => e.designation).filter(Boolean) as string[])].sort((a, b) => a.localeCompare(b));

        return {
            employees: list.slice((page - 1) * limit, page * limit),
            total,
            page,
            limit,
            counts,
            designations,
            generatedAt: new Date().toISOString(),
        };
    }

    /**
     * Get single employee detailed live monitoring record
     */
    public static async getEmployeeLiveDetail(
        companyId: string,
        employeeId: string
    ): Promise<IEmployeePresenceRecord | null> {
        const all = await EmployeePresenceService.resolveCompanyEmployeesPresence(companyId);
        return all.find((e) => e.employeeId === employeeId) || null;
    }

    /**
     * Activity feed, newest first. The cursor is `occurredAt + id` (the sort keys), so
     * paging never skips or repeats rows even when several events share a timestamp.
     */
    public static async getActivityFeed(
        companyId: string,
        params: {
            cursor?: string;
            limit?: number;
            category?: string;
            eventType?: string;
            employeeId?: string;
            projectId?: string;
            from?: string;
            to?: string;
        } = {}
    ): Promise<{ items: any[]; nextCursor: string | null; hasMore: boolean }> {
        const companyObjId = new Types.ObjectId(companyId);
        const limit = Math.min(100, Math.max(1, params.limit || 30));

        const parts: Record<string, unknown>[] = [{ companyId: companyObjId }];
        const cat = params.category && ACTIVITY_CATEGORIES[params.category];
        if (cat) parts.push({ eventType: cat });
        else if (params.eventType && params.eventType !== 'ALL') parts.push({ eventType: params.eventType });
        if (params.employeeId && Types.ObjectId.isValid(params.employeeId)) {
            const id = new Types.ObjectId(params.employeeId);
            parts.push({ $or: [{ employeeId: id }, { actorId: id }] });
        }
        if (params.projectId && Types.ObjectId.isValid(params.projectId)) parts.push({ projectId: new Types.ObjectId(params.projectId) });
        const when: Record<string, Date> = {};
        if (params.from && !Number.isNaN(Date.parse(params.from))) when.$gte = new Date(params.from);
        if (params.to && !Number.isNaN(Date.parse(params.to))) when.$lte = new Date(params.to);
        if (Object.keys(when).length) parts.push({ occurredAt: when });
        const cursor = decodeCursor(params.cursor);
        if (cursor) {
            parts.push({ $or: [{ occurredAt: { $lt: cursor.at } }, { occurredAt: cursor.at, _id: { $lt: new Types.ObjectId(cursor.id) } }] });
        }

        const docs = await MonitoringActivity.find(parts.length === 1 ? parts[0] : { $and: parts })
            .sort({ occurredAt: -1, _id: -1 })
            .limit(limit + 1)
            .lean();
        const hasMore = docs.length > limit;
        const items = hasMore ? docs.slice(0, limit) : docs;
        const last: any = items[items.length - 1];
        return {
            items: items.map(activityDto),
            nextCursor: hasMore && last ? encodeCursor(new Date(last.occurredAt), String(last._id)) : null,
            hasMore,
        };
    }

    /**
     * Get live projects metrics and risk assessments
     */
    public static async getLiveProjects(
        companyId: string,
        params: {
            status?: string;
            riskOnly?: boolean;
            search?: string;
            cursor?: string;
            limit?: number;
            page?: number;
            pageSize?: number;
        } = {}
    ): Promise<{ projects: IProjectLiveMetrics[]; total: number; page: number; limit: number; counts: { all: number; atRisk: number; onTrack: number } }> {
        const companyObjId = new Types.ObjectId(companyId);
        const filter: Record<string, unknown> = { ...liveProjectMatch(companyObjId) };
        if (params.status) filter.status = params.status;
        if (params.search) filter.name = { $regex: escapeRegex(params.search.trim().slice(0, 100)), $options: 'i' };

        const projects = await Project.find(filter).select('name code status priority startDate endDate').sort({ updatedAt: -1 }).lean();
        const stats = await this.aggregateProjectTasks(companyObjId, projects.map((p: any) => p._id));
        const now = new Date();

        const projectMetrics: IProjectLiveMetrics[] = (projects as any[]).map((proj) => {
            const st = stats.get(String(proj._id)) || { total: 0, completed: 0, overdue: 0, blocked: 0, inProgress: 0 };
            const isCompleted = proj.status === ProjectStatus.COMPLETED;
            const completionPercentage = isCompleted ? 100 : st.total > 0 ? Math.round((st.completed / st.total) * 100) : 0;
            const health = ProjectHealthService.evaluate(
                {
                    projectId: String(proj._id),
                    projectName: proj.name,
                    endDate: proj.endDate || null,
                    totalTasks: st.total,
                    completedTasks: st.completed,
                    overdueTasks: st.overdue,
                    progressPercentage: completionPercentage,
                    isCompleted,
                },
                now
            );
            const isAtRisk = health.status !== 'on_track';
            return {
                id: String(proj._id),
                projectId: String(proj._id),
                name: proj.name,
                code: proj.code || null,
                status: proj.status,
                priority: proj.priority || 'MEDIUM',
                startDate: proj.startDate ? new Date(proj.startDate).toISOString() : null,
                endDate: proj.endDate ? new Date(proj.endDate).toISOString() : null,
                totalTasks: st.total,
                completedTasks: st.completed,
                inProgressTasks: st.inProgress,
                blockedTasks: st.blocked,
                overdueTasks: st.overdue,
                completionPercentage,
                isAtRisk,
                riskReasons: isAtRisk ? health.reasons : [],
                taskMetrics: {
                    total: st.total,
                    completed: st.completed,
                    inProgress: st.inProgress,
                    blocked: st.blocked,
                    overdue: st.overdue,
                },
            };
        });

        const atRiskCount = projectMetrics.filter((p) => p.isAtRisk).length;
        const counts = { all: projectMetrics.length, atRisk: atRiskCount, onTrack: projectMetrics.length - atRiskCount };
        const filtered = params.riskOnly ? projectMetrics.filter((p) => p.isAtRisk) : projectMetrics;
        // At-risk first, then the most overdue work, so problems are at the top.
        filtered.sort((a, b) => Number(b.isAtRisk) - Number(a.isAtRisk) || b.overdueTasks - a.overdueTasks || a.name.localeCompare(b.name));
        const total = filtered.length;
        const page = Math.max(1, params.page || 1);
        const limit = Math.min(100, Math.max(1, params.pageSize || params.limit || 20));
        const skip = (page - 1) * limit;
        return { projects: filtered.slice(skip, skip + limit), total, page, limit, counts };
    }

    /**
     * Get live attendance snapshot for company
     */
    /**
     * Attendance roster for a day (default: today in the company timezone).
     * Today is read from the live roster; past dates from stored attendance.
     *   status: PRESENT / HALF_DAY / LATE (checked in late) / ON_LEAVE / ABSENT (shift ended, no check-in)
     *           / NOT_CHECKED_IN (today, not checked in yet) / HOLIDAY / WEEK_OFF
     */
    public static async getAttendanceSnapshot(
        companyId: string,
        params: {
            date?: string;
            teamId?: string;
            departmentId?: string;
            status?: string;
            cursor?: string;
            limit?: number;
            page?: number;
            pageSize?: number;
        } = {}
    ): Promise<{ records: IAttendanceSnapshotRecord[]; total: number; page: number; limit: number; date: string; today: string; isToday: boolean; counts: Record<string, number> }> {
        const { today } = await EmployeePresenceService.resolveCompanyToday(companyId);
        // Only real past days or today (a future date has nothing to show yet).
        const targetDate = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) && params.date <= today ? params.date : today;

        let records: IAttendanceSnapshotRecord[];
        if (targetDate === today) {
            const live = await EmployeePresenceService.resolveCompanyEmployeesPresence(companyId);
            records = live.map((e) => ({
                employeeId: e.employeeId,
                name: e.name,
                employeeName: e.name,
                email: e.email,
                avatar: e.avatar ?? null,
                department: e.department ?? null,
                designation: e.designation ?? null,
                date: targetDate,
                status: e.checkInTime && e.isLate && e.attendanceStatus === 'PRESENT' ? 'LATE' : (e.attendanceStatus || 'NOT_CHECKED_IN'),
                checkInTime: e.checkInTime ?? null,
                checkOutTime: e.checkOutTime ?? null,
                firstCheckIn: e.checkInTime ?? null,
                lastCheckOut: e.checkOutTime ?? null,
                workDurationMinutes: e.workDurationMinutes || 0,
                workedMinutes: e.workDurationMinutes || 0,
                isLate: !!e.checkInTime && !!e.isLate,
                lateDurationMinutes: e.lateMinutes || 0,
                breakDurationMinutes: e.breakMinutesToday || 0,
                isOnBreak: !!e.attendance?.isOnBreak,
            }));
        } else {
            records = await this.historicalAttendance(companyId, targetDate);
        }

        if (params.departmentId) records = records.filter((r) => r.department === params.departmentId);

        // Counts per status for the filter chips (PRESENT includes LATE and HALF_DAY: they came in).
        const counts: Record<string, number> = { ALL: records.length, PRESENT: 0, LATE: 0, HALF_DAY: 0, NOT_CHECKED_IN: 0, ABSENT: 0, ON_LEAVE: 0, OFF: 0 };
        for (const r of records) {
            if (r.checkInTime) counts.PRESENT++;
            if (r.status === 'LATE') counts.LATE++;
            else if (r.status === 'HALF_DAY') counts.HALF_DAY++;
            else if (r.status === 'NOT_CHECKED_IN') counts.NOT_CHECKED_IN++;
            else if (r.status === 'ABSENT') counts.ABSENT++;
            else if (r.status === 'ON_LEAVE') counts.ON_LEAVE++;
            else if (r.status === 'HOLIDAY' || r.status === 'WEEK_OFF') counts.OFF++;
        }

        let filtered = records;
        const st = params.status && params.status !== 'ALL' ? params.status : null;
        if (st === 'PRESENT') filtered = filtered.filter((r) => !!r.checkInTime);
        else if (st === 'OFF') filtered = filtered.filter((r) => r.status === 'HOLIDAY' || r.status === 'WEEK_OFF');
        else if (st) filtered = filtered.filter((r) => r.status === st);
        // Late first, then by check-in time, then not-in-yet
        const t = (v?: Date | string | null) => (v ? new Date(v).getTime() : Number.MAX_SAFE_INTEGER);
        filtered = [...filtered].sort((a, b) => t(a.checkInTime) - t(b.checkInTime) || String(a.name).localeCompare(String(b.name)));

        const total = filtered.length;
        const limit = Math.min(100, Math.max(1, params.pageSize || params.limit || 30));
        const page = Math.min(Math.max(1, params.page || 1), Math.max(1, Math.ceil(total / limit)));
        const skip = (page - 1) * limit;
        return { records: filtered.slice(skip, skip + limit), total, page, limit, date: targetDate, today, isToday: targetDate === today, counts };
    }

    private static async historicalAttendance(companyId: string, date: string): Promise<IAttendanceSnapshotRecord[]> {
        const companyObjId = new Types.ObjectId(companyId);
        const members = await CompanyMember.find({ companyId: companyObjId, status: 'ACTIVE' })
            .select('userId designationId')
            .populate<{ userId: any }>('userId', 'name email avatar')
            .populate<{ designationId: any }>('designationId', 'name department')
            .lean();
        const userIds = (members as any[]).filter((m) => m.userId?._id).map((m) => m.userId._id);

        const [attendances, leaves] = await Promise.all([
            Attendance.find({ companyId: companyObjId, employeeId: { $in: userIds }, date }).select('employeeId status actual metrics').lean(),
            LeaveRequest.find({
                companyId: companyObjId as any,
                employeeId: { $in: userIds },
                status: LeaveStatus.APPROVED,
                startDate: { $lte: date },
                endDate: { $gte: date },
            })
                .select('employeeId')
                .lean(),
        ]);
        const attMap = new Map((attendances as any[]).map((a) => [a.employeeId.toString(), a]));
        const attIds = (attendances as any[]).map((a) => a._id);
        const breakEvents = attIds.length
            ? await AttendanceEvent.find({
                  attendanceId: { $in: attIds },
                  type: { $in: [AttendanceEventType.BREAK_START, AttendanceEventType.BREAK_END] },
              })
                  .select('attendanceId type timestamp')
                  .lean()
            : [];
        const breaksByAtt = new Map<string, any[]>();
        for (const ev of breakEvents as any[]) {
            const k = String(ev.attendanceId);
            if (!breaksByAtt.has(k)) breaksByAtt.set(k, []);
            breaksByAtt.get(k)!.push(ev);
        }
        const leaveSet = new Set((leaves as any[]).map((l) => l.employeeId.toString()));

        const seen = new Set<string>();
        const out: IAttendanceSnapshotRecord[] = [];
        for (const m of members as any[]) {
            const u = m.userId;
            if (!u?._id) continue;
            const id = u._id.toString();
            if (seen.has(id)) continue;
            seen.add(id);
            const a = attMap.get(id);
            const checkIn = a?.actual?.firstCheckIn ? new Date(a.actual.firstCheckIn) : null;
            const checkOut = a?.actual?.lastCheckOut ? new Date(a.actual.lastCheckOut) : null;
            const lateMinutes = a?.metrics?.lateMinutes || 0;
            let status: string;
            if (!checkIn && leaveSet.has(id)) status = 'ON_LEAVE';
            else if (checkIn) status = a.status === 'HALF_DAY' ? 'HALF_DAY' : lateMinutes > 0 ? 'LATE' : 'PRESENT';
            else status = a?.status && a.status !== 'PENDING' ? a.status : 'ABSENT';
            out.push({
                employeeId: id,
                name: u.name || 'Unknown',
                employeeName: u.name || 'Unknown',
                email: u.email,
                avatar: u.avatar || null,
                department: m.designationId?.department || null,
                designation: m.designationId?.name || null,
                date,
                status,
                checkInTime: checkIn ? checkIn.toISOString() : null,
                checkOutTime: checkOut ? checkOut.toISOString() : null,
                firstCheckIn: checkIn ? checkIn.toISOString() : null,
                lastCheckOut: checkOut ? checkOut.toISOString() : null,
                workDurationMinutes: a?.actual?.workedMinutes || 0,
                workedMinutes: a?.actual?.workedMinutes || 0,
                isLate: !!checkIn && lateMinutes > 0,
                lateDurationMinutes: lateMinutes,
                breakDurationMinutes: a ? sumBreakMinutes(breaksByAtt.get(String(a._id)) || [], checkOut).minutes : 0,
                isOnBreak: false,
            });
        }
        return out;
    }
}
LiveSignal.onInvalidate((companyId) => LiveMonitoringService.invalidateOverviewCache(companyId));

export default LiveMonitoringService;
