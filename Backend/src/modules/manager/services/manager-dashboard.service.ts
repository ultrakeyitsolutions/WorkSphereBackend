import { ManagerAccessScope } from './team-access.service';
import { User } from '../../users/user.model';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import { LeaveRequest } from '../../attendance/leave.model';
import { LeaveStatus } from '../../attendance/attendance.types';
import { EscalationCase } from '../../escalation/models/EscalationCase';
import { EscalationCaseStatus } from '../../escalation/constants/escalation.constants';
import { TimeTracking, TrackingState } from '../../task-tracking/time-tracking.model';
import { PresenceService } from '../../../sockets/presence.service';
import {
    ManagerAnalyticsContext,
    ManagerAnalyticsQuery,
    ClassifiedTask,
    buildManagerAnalyticsContext,
    loadScopedTasks,
    aggregateTasks,
    aggregatePreviousPeriod,
    classifyWorkload,
    groupBy,
    changePct,
    pct,
    pct0,
    round1,
    addDaysYmd,
    dueDayOf,
    inRange,
} from './manager-analytics.context';
import { buildTimeBuckets, pickInterval } from '../../dashboard/utils/dashboard-metrics';

export type DashboardFilterDto = ManagerAnalyticsQuery;

export const OPEN_ESCALATION_STATUSES = [
    EscalationCaseStatus.PENDING,
    EscalationCaseStatus.ACKNOWLEDGED,
    EscalationCaseStatus.UNDER_REVIEW,
    EscalationCaseStatus.AWAITING_EMPLOYEE,
];

/** Attendance statuses that mean the employee worked that day. */
const WORKED_STATUSES = new Set<string>([
    AttendanceStatus.PRESENT,
    AttendanceStatus.HALF_DAY,
    AttendanceStatus.CHECKED_IN,
    AttendanceStatus.CHECKED_OUT,
]);

const PROJECT_RISK_WINDOW_DAYS = 14;

export type ProjectHealth = 'completed' | 'delayed' | 'at_risk' | 'on_track' | 'on_hold';

export interface ProjectHealthRow {
    projectId: string;
    name: string;
    status: string;
    priority: string;
    endDate: string | null;
    totalTasks: number;
    openTasks: number;
    completedTasks: number;
    overdueTasks: number;
    blockedTasks: number;
    progress: number;
    health: ProjectHealth;
    daysToDeadline: number | null;
}

/**
 * Classifies a project's delivery health.
 *   delayed  : open and its end date has passed
 *   at_risk  : open and (has overdue/blocked tasks, or ends within 14 days with < 75% done)
 *   on_track : open with none of the above
 */
export const buildProjectHealth = (
    projects: any[],
    tasksByProject: Map<string, ClassifiedTask[]>,
    ctx: ManagerAnalyticsContext
): ProjectHealthRow[] => {
    const riskHorizon = addDaysYmd(ctx.todayYmd, PROJECT_RISK_WINDOW_DAYS);
    return projects.map((p) => {
        const tasks = tasksByProject.get(String(p._id)) || [];
        const completed = tasks.filter((t) => t.isCompleted).length;
        const overdue = tasks.filter((t) => t.isOverdue).length;
        const blocked = tasks.filter((t) => t.state === 'blocked').length;
        const progress = tasks.length ? pct0(completed, tasks.length) : Number(p.progress ?? 0) || 0;
        const endDay = dueDayOf(p.endDate, ctx.timezone);
        const daysToDeadline = endDay
            ? Math.round((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${ctx.todayYmd}T00:00:00Z`)) / 86_400_000)
            : null;

        let health: ProjectHealth;
        if (p.status === ProjectStatus.COMPLETED) health = 'completed';
        else if (p.status === ProjectStatus.ON_HOLD) health = 'on_hold';
        else if (endDay && endDay < ctx.todayYmd) health = 'delayed';
        else if (overdue > 0 || blocked > 0 || (endDay && endDay <= riskHorizon && progress < 75)) health = 'at_risk';
        else health = 'on_track';

        return {
            projectId: String(p._id),
            name: p.name,
            status: p.status,
            priority: p.priority,
            endDate: endDay,
            totalTasks: tasks.length,
            openTasks: tasks.filter((t) => t.isOpen).length,
            completedTasks: completed,
            overdueTasks: overdue,
            blockedTasks: blocked,
            progress,
            health,
            daysToDeadline,
        };
    });
};

const HEALTH_ORDER: Record<ProjectHealth, number> = { delayed: 0, at_risk: 1, on_hold: 2, on_track: 3, completed: 4 };

export class ManagerDashboardService {
    /**
     * Kept for backwards compatibility with callers that only need the period bounds.
     * Uses the same timezone-aware resolution as the dashboard itself.
     */
    public static async resolvePeriod(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        return ctx.reportingPeriod;
    }

    /**
     * Aggregated manager dashboard, strictly within the authorized (and filtered) scope.
     *
     *  Snapshot metrics (open, overdue, blocked, workload) describe the state *now*.
     *  Period metrics (created/completed/on-time, attendance) use the selected period
     *  in the company timezone and are compared with the previous equal period.
     */
    public static async getDashboardOverview(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const { companyId, employeeIds, projectIds, range, todayYmd } = ctx;

        const [tasks, projects, employees, attendanceRecords, leavesToday, breakUserIds, pendingLeaves, escalationCounts] =
            await Promise.all([
                loadScopedTasks(ctx),
                Project.find({ _id: { $in: projectIds }, companyId })
                    .select('name status priority startDate endDate actualEndDate progress')
                    .lean(),
                User.find({ _id: { $in: employeeIds } }).select('name email avatar').lean(),
                Attendance.find({
                    companyId,
                    employeeId: { $in: employeeIds },
                    date: { $gte: range.startDateStr, $lte: range.endDateStr },
                })
                    .select('status actual metrics punchStatus checkoutStatus employeeId date')
                    .lean(),
                LeaveRequest.find({
                    companyId,
                    employeeId: { $in: employeeIds },
                    status: LeaveStatus.APPROVED,
                    startDate: { $lte: todayYmd },
                    endDate: { $gte: todayYmd },
                } as any).distinct('employeeId'),
                TimeTracking.find({
                    companyId,
                    userId: { $in: employeeIds },
                    state: TrackingState.PAUSED,
                }).distinct('userId'),
                LeaveRequest.countDocuments({
                    companyId,
                    employeeId: { $in: employeeIds },
                    status: LeaveStatus.PENDING,
                } as any),
                EscalationCase.aggregate([
                    { $match: { companyId, employeeId: { $in: employeeIds }, status: { $in: OPEN_ESCALATION_STATUSES } } },
                    { $group: { _id: '$status', count: { $sum: 1 } } },
                ]),
            ]);

        const agg = aggregateTasks(tasks, ctx);
        const previous = aggregatePreviousPeriod(tasks, ctx);

        // ── Team / presence ────────────────────────────────────────────────────
        const onlineIds = employeeIds.filter((id) => PresenceService.isUserOnline(String(id)));
        const activeEmployees = onlineIds.length;
        const todayRecords = (attendanceRecords as any[]).filter((a) => a.date === todayYmd);
        const checkedInToday = new Set(
            todayRecords.filter((a) => a.actual?.firstCheckIn || WORKED_STATUSES.has(a.status)).map((a) => String(a.employeeId))
        );
        const onLeaveToday = new Set(leavesToday.map(String));
        const periodIncludesToday = range.startDateStr <= todayYmd && range.endDateStr >= todayYmd;

        // ── Projects ───────────────────────────────────────────────────────────
        const tasksByProject = groupBy(tasks, (t) => (t.task.projectId ? String(t.task.projectId) : null));
        const projectRows = buildProjectHealth(projects as any[], tasksByProject, ctx).sort(
            (a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || (a.daysToDeadline ?? 9999) - (b.daysToDeadline ?? 9999)
        );
        const openProjects = projectRows.filter((p) => p.health !== 'completed');
        const milestoneHorizon = addDaysYmd(todayYmd, PROJECT_RISK_WINDOW_DAYS);
        const completedProjectsInPeriod = (projects as any[]).filter((p) => {
            if (p.status !== ProjectStatus.COMPLETED) return false;
            const d = p.actualEndDate ? new Date(p.actualEndDate) : null;
            return inRange(d, range.startDate, range.endDate);
        }).length;

        // ── Attendance (selected period) ───────────────────────────────────────
        let presentDays = 0;
        let absentDays = 0;
        let leaveDays = 0;
        let halfDays = 0;
        let lateCheckIns = 0;
        let earlyCheckOuts = 0;
        let missingCheckOuts = 0;
        let totalWorkedMinutes = 0;
        const presentEmployeeSet = new Set<string>();
        const absentEmployeeSet = new Set<string>();

        for (const att of attendanceRecords as any[]) {
            const empId = String(att.employeeId);
            const worked = WORKED_STATUSES.has(att.status) || !!att.actual?.firstCheckIn;
            if (worked) {
                presentDays++;
                presentEmployeeSet.add(empId);
                if (att.status === AttendanceStatus.HALF_DAY || att.punchStatus === 'HALF_DAY') halfDays++;
                if ((att.metrics?.lateMinutes ?? 0) > 0 || att.punchStatus === 'LATE') lateCheckIns++;
                if ((att.metrics?.earlyLeaveMinutes ?? 0) > 0 || att.checkoutStatus === 'EARLY_OUT') earlyCheckOuts++;
                // Only past days can have a "missing" check-out; today people may still be working.
                if (att.actual?.firstCheckIn && !att.actual?.lastCheckOut && att.date < todayYmd) missingCheckOuts++;
                totalWorkedMinutes += att.actual?.workedMinutes || 0;
            } else if (att.status === AttendanceStatus.ABSENT) {
                absentDays++;
                absentEmployeeSet.add(empId);
            } else if (att.status === AttendanceStatus.LEAVE) {
                leaveDays++;
            }
        }
        const totalWorkingHours = round1(totalWorkedMinutes / 60);

        // ── Workload & performers ──────────────────────────────────────────────
        const tasksByEmployee = groupBy(tasks, (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null));
        const workloadDistribution = (employees as any[])
            .map((emp) => {
                const list = tasksByEmployee.get(String(emp._id)) || [];
                const open = list.filter((t) => t.isOpen).length;
                const overdue = list.filter((t) => t.isOverdue).length;
                const done = list.filter((t) => t.isCompleted && inRange(t.completedAt, range.startDate, range.endDate));
                const onTime = done.filter((t) => t.onTime === true).length;
                const late = done.filter((t) => t.onTime === false).length;
                return {
                    employeeId: String(emp._id),
                    name: emp.name,
                    email: emp.email,
                    avatar: emp.avatar || null,
                    taskCount: open,
                    openTasks: open,
                    overdueTasks: overdue,
                    completedInPeriod: done.length,
                    onTimeRate: pct(onTime, onTime + late),
                    isOnline: PresenceService.isUserOnline(String(emp._id)),
                    workloadStatus: classifyWorkload(open, overdue),
                };
            })
            .sort((a, b) => b.openTasks - a.openTasks || b.overdueTasks - a.overdueTasks);

        const topPerformers = [...workloadDistribution]
            .filter((w) => w.completedInPeriod > 0)
            .sort((a, b) => b.completedInPeriod - a.completedInPeriod || (b.onTimeRate ?? 0) - (a.onTimeRate ?? 0))
            .slice(0, 5);

        // ── Attention lists ────────────────────────────────────────────────────
        const nameById = new Map((employees as any[]).map((e) => [String(e._id), e.name as string]));
        const projectNameById = new Map((projects as any[]).map((p) => [String(p._id), p.name as string]));
        const toTaskRow = (c: ClassifiedTask) => ({
            taskId: String(c.task._id),
            title: c.task.title,
            taskNumber: c.task.taskNumber || null,
            priority: c.task.priority,
            dueDate: c.dueDay,
            daysOverdue: c.daysOverdue,
            state: c.state,
            assignee: c.task.assignedToId
                ? { id: String(c.task.assignedToId), name: nameById.get(String(c.task.assignedToId)) || 'Team member' }
                : null,
            project: c.task.projectId
                ? { id: String(c.task.projectId), name: projectNameById.get(String(c.task.projectId)) || 'Project' }
                : null,
        });
        const overdueTasksList = tasks
            .filter((t) => t.isOverdue)
            .sort((a, b) => b.daysOverdue - a.daysOverdue)
            .slice(0, 8)
            .map(toTaskRow);
        const blockedTasksList = tasks.filter((t) => t.state === 'blocked').slice(0, 8).map(toTaskRow);

        // ── Trend (created vs completed per bucket) ────────────────────────────
        const interval = pickInterval(range.days.length);
        const trend = buildTimeBuckets(range, interval).map((b) => {
            const start = new Date(b.startMs);
            const end = new Date(b.endMs);
            return {
                date: b.date,
                label: b.label,
                created: tasks.filter((t) => inRange(t.createdAt, start, end)).length,
                completed: tasks.filter((t) => t.isCompleted && inRange(t.completedAt, start, end)).length,
            };
        });

        // ── Management ─────────────────────────────────────────────────────────
        const escalationByStatus = new Map<string, number>(escalationCounts.map((e: any) => [String(e._id), e.count]));
        const unresolvedEscalations = Array.from(escalationByStatus.values()).reduce((s, n) => s + n, 0);
        const pendingEmployeeExplanations = escalationByStatus.get(EscalationCaseStatus.AWAITING_EMPLOYEE) || 0;

        const totalProjects = projectRows.length;
        const completedProjects = projectRows.filter((p) => p.health === 'completed').length;

        return {
            teamOverview: {
                totalAssignedTeams: ctx.teamIds.length,
                totalEmployees: employeeIds.length,
                activeEmployees,
                offlineEmployees: employeeIds.length - activeEmployees,
                employeesOnLeave: onLeaveToday.size,
                employeesCurrentlyOnBreak: breakUserIds.length,
                checkedInToday: checkedInToday.size,
                notCheckedInToday: Math.max(
                    0,
                    employeeIds.filter((id) => !checkedInToday.has(String(id)) && !onLeaveToday.has(String(id))).length
                ),
            },
            projectOverview: {
                totalAccessibleProjects: totalProjects,
                activeProjects: projectRows.filter((p) => p.status === ProjectStatus.ACTIVE).length,
                onHoldProjects: projectRows.filter((p) => p.health === 'on_hold').length,
                completedProjects,
                completedInPeriod: completedProjectsInPeriod,
                projectsAtRisk: projectRows.filter((p) => p.health === 'at_risk').length,
                delayedProjects: projectRows.filter((p) => p.health === 'delayed').length,
                onTrackProjects: projectRows.filter((p) => p.health === 'on_track').length,
                upcomingMilestones: openProjects.filter(
                    (p) => p.endDate && p.endDate >= todayYmd && p.endDate <= milestoneHorizon
                ).length,
                averageProjectProgress: openProjects.length
                    ? round1(openProjects.reduce((s, p) => s + p.progress, 0) / openProjects.length)
                    : 0,
                projects: projectRows.slice(0, 10),
            },
            taskOverview: {
                totalTasks: agg.total,
                openTasks: agg.open,
                pendingTasks: agg.notStarted,
                inProgressTasks: agg.inProgress,
                inReviewTasks: agg.inReview,
                completedTasks: agg.completed,
                overdueTasks: agg.overdue,
                blockedTasks: agg.blocked,
                reopenedTasks: agg.reopened,
                criticalOpenTasks: agg.critical,
                unassignedTasks: agg.unassigned,
                dueToday: agg.dueToday,
                completionRate: agg.completionRate,
            },
            deliveryOverview: {
                createdInPeriod: agg.createdInPeriod,
                completedInPeriod: agg.completedInPeriod,
                completedOnTime: agg.completedOnTime,
                completedLate: agg.completedLate,
                completedWithoutDueDate: agg.completedWithoutDueDate,
                onTimeRate: agg.onTimeRate,
                dueInPeriod: agg.dueInPeriod,
                dueInPeriodCompleted: agg.dueInPeriodCompleted,
                missedInPeriod: agg.missedInPeriod,
                averageCompletionHours: agg.averageCompletionHours,
                previousPeriod: previous,
                changes: previous
                    ? {
                          completedInPeriod: changePct(agg.completedInPeriod, previous.completedInPeriod),
                          createdInPeriod: changePct(agg.createdInPeriod, previous.createdInPeriod),
                          onTimeRatePoints:
                              agg.onTimeRate !== null && previous.onTimeRate !== null
                                  ? round1(agg.onTimeRate - previous.onTimeRate)
                                  : null,
                      }
                    : null,
                trendInterval: interval,
                trend,
            },
            attendanceOverview: {
                presentEmployees: presentEmployeeSet.size,
                absentEmployees: absentEmployeeSet.size,
                presentDays,
                absentDays,
                leaveDays,
                halfDays,
                lateCheckIns,
                earlyCheckOuts,
                missingCheckOuts,
                totalWorkingHours,
                averageHoursPerPresentDay: presentDays ? round1(totalWorkedMinutes / 60 / presentDays) : 0,
                attendanceRate: pct(presentDays, presentDays + absentDays),
                punctualityRate: pct(presentDays - lateCheckIns, presentDays),
                periodIncludesToday,
            },
            performanceOverview: {
                teamTaskCompletionRate: agg.completionRate,
                projectCompletionRate: pct0(completedProjects, totalProjects),
                onTimeTaskDelivery: agg.onTimeRate,
                averageTaskCompletionHours: agg.averageCompletionHours,
                workloadDistribution,
                workloadSummary: {
                    overloaded: workloadDistribution.filter((w) => w.workloadStatus === 'overloaded').length,
                    balanced: workloadDistribution.filter((w) => w.workloadStatus === 'balanced').length,
                    underCapacity: workloadDistribution.filter((w) => w.workloadStatus === 'under_capacity').length,
                },
                topPerformers,
            },
            managementOverview: {
                pendingApprovals: pendingLeaves,
                pendingEmployeeExplanations,
                unresolvedEscalations,
                upcomingDeadlines: agg.dueNext7Days,
                criticalTeamNotifications: agg.overdue + agg.blocked,
                overdueTasksList,
                blockedTasksList,
            },
            meta: {
                reportingPeriod: ctx.reportingPeriod,
                previousPeriod: previous ? { startDate: previous.startDate, endDate: previous.endDate } : null,
                filtersApplied: ctx.filtersApplied,
                dataScope: {
                    teamsCount: ctx.teamIds.length,
                    employeesCount: employeeIds.length,
                    projectsCount: projectIds.length,
                },
                definitions: {
                    overdue: 'Open task whose due day is before today (company timezone).',
                    onTime: 'Completed on or before its due day. Tasks without a due date are excluded from the rate.',
                    snapshot: 'Task counts, workload and project health reflect the current state; delivery and attendance use the selected period.',
                },
                generatedAt: new Date().toISOString(),
            },
        };
    }
}

export default ManagerDashboardService;
