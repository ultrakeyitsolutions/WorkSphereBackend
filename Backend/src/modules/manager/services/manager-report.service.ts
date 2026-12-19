import { AppError } from '../../../utils/AppError';
import { ManagerAccessScope } from './team-access.service';
import { Team } from '../../teams/team.model';
import { User } from '../../users/user.model';
import { Project } from '../../companyadmin/projects/project.model';
import { TaskActivity } from '../../task-activities/task-activity.model';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import { EscalationCase } from '../../escalation/models/EscalationCase';
import { EscalationCaseStatus } from '../../escalation/constants/escalation.constants';
import { MANAGER_PERMISSIONS } from '../constants/manager.constants';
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
    uniqueIds,
    inRange,
    pct,
    pct0,
    round1,
    addDaysYmd,
} from './manager-analytics.context';
import { ManagerDashboardService, OPEN_ESCALATION_STATUSES, buildProjectHealth } from './manager-dashboard.service';

export type DashboardFilterDto = ManagerAnalyticsQuery;

// ── Report catalogue ──────────────────────────────────────────────────────────

export const REPORT_TYPES = {
    TEAM_PERFORMANCE: { aliases: ['team_performance', 'team-performance'], permission: MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW },
    EMPLOYEE_PERFORMANCE: { aliases: ['employee_performance', 'employee-performance'], permission: MANAGER_PERMISSIONS.REPORTS_EMPLOYEE_VIEW },
    PROJECT_PERFORMANCE: { aliases: ['project_performance', 'project-performance'], permission: MANAGER_PERMISSIONS.PROJECTS_VIEW },
    TASK_MANAGEMENT: { aliases: ['tasks', 'task_management'], permission: MANAGER_PERMISSIONS.TASKS_VIEW },
    ATTENDANCE_TIMESHEET: { aliases: ['attendance_timesheet', 'attendance-timesheet', 'attendance'], permission: MANAGER_PERMISSIONS.REPORTS_ATTENDANCE_VIEW },
    WORKLOAD_DISTRIBUTION: { aliases: ['workload', 'workload_distribution'], permission: MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW },
    ESCALATION_COMPLIANCE: { aliases: ['escalations', 'escalation_compliance'], permission: MANAGER_PERMISSIONS.ESCALATIONS_VIEW },
    TEAM_ACTIVITY: { aliases: ['activity', 'team_activity'], permission: MANAGER_PERMISSIONS.TEAMS_VIEW },
    DEADLINE_DELIVERY: { aliases: ['deadlines', 'deadline_delivery'], permission: MANAGER_PERMISSIONS.TASKS_VIEW },
    MANAGEMENT_SUMMARY: { aliases: ['summary', 'management_summary', 'executive_summary'], permission: MANAGER_PERMISSIONS.DASHBOARD_VIEW },
} as const;

export type ReportTypeKey = keyof typeof REPORT_TYPES;

/** Accepts canonical (TEAM_PERFORMANCE) and UI (team_performance / tasks / summary) names. */
export const normalizeReportType = (raw: string | undefined | null): ReportTypeKey | null => {
    const value = String(raw || '').trim();
    if (!value) return null;
    const upper = value.toUpperCase().replace(/-/g, '_');
    if (upper in REPORT_TYPES) return upper as ReportTypeKey;
    const lower = value.toLowerCase();
    for (const [key, def] of Object.entries(REPORT_TYPES)) {
        if ((def.aliases as readonly string[]).includes(lower)) return key as ReportTypeKey;
    }
    return null;
};

// ── CSV helpers ───────────────────────────────────────────────────────────────

/** Escapes a CSV cell and neutralises spreadsheet formula injection. */
export const csvCell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    let s = value instanceof Date ? value.toISOString() : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?%?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const csvRow = (cells: unknown[]) => cells.map(csvCell).join(',');
const pctText = (v: number | null | undefined) => (v === null || v === undefined ? 'N/A' : `${v}%`);

const ESCALATION_OPEN = new Set<string>(OPEN_ESCALATION_STATUSES);

export class ManagerReportService {
    private static formatReportResponse(
        reportType: ReportTypeKey,
        data: any,
        ctx: ManagerAnalyticsContext,
        dataScope: Record<string, unknown>
    ) {
        return {
            success: true,
            data,
            meta: {
                reportType,
                reportingPeriod: ctx.reportingPeriod,
                filtersApplied: ctx.filtersApplied,
                dataScope,
                generatedAt: new Date().toISOString(),
            },
        };
    }

    private static async loadEmployees(ctx: ManagerAnalyticsContext) {
        return User.find({ _id: { $in: ctx.employeeIds } }).select('name email avatar').sort({ name: 1 }).lean();
    }

    private static employeeTaskStats(list: ClassifiedTask[], ctx: ManagerAnalyticsContext) {
        const { startDate, endDate } = ctx.range;
        const done = list.filter((t) => t.isCompleted && inRange(t.completedAt, startDate, endDate));
        const onTime = done.filter((t) => t.onTime === true).length;
        const late = done.filter((t) => t.onTime === false).length;
        const open = list.filter((t) => t.isOpen).length;
        const overdue = list.filter((t) => t.isOverdue).length;
        const completed = list.filter((t) => t.isCompleted).length;
        return {
            totalTasksAssigned: list.length,
            openTasks: open,
            completedTasks: completed,
            pendingTasks: open,
            overdueTasks: overdue,
            blockedTasks: list.filter((t) => t.state === 'blocked').length,
            reopenedTasks: list.filter((t) => t.task.isReopen).length,
            completedInPeriod: done.length,
            completedOnTime: onTime,
            completedLate: late,
            taskCompletionPercentage: pct0(completed, list.length),
            onTimeDeliveryPercentage: pct(onTime, onTime + late),
        };
    }

    /**
     * Report 1: Team Performance — per team delivery, backlog and on-time rate.
     */
    public static async getTeamPerformanceReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const [teams, tasks] = await Promise.all([
            Team.find({ _id: { $in: ctx.teamIds }, companyId: ctx.companyId, isArchived: false })
                .populate('leadId', 'name email')
                .lean(),
            loadScopedTasks(ctx),
        ]);

        const summaryAgg = aggregateTasks(tasks, ctx);
        const accessibleEmployees = new Set(ctx.employeeIds.map(String));
        const accessibleProjects = new Set(ctx.projectIds.map(String));

        const breakdown = (teams as any[]).map((t) => {
            const members = uniqueIds([t.leadId?._id || t.leadId, ...(t.memberIds || [])])
                .map(String)
                .filter((id) => scope.isCompanyAdmin || accessibleEmployees.has(id));
            const memberSet = new Set(members);
            const projectSet = new Set(((t.projectIds || []) as any[]).map(String).filter((id) => accessibleProjects.has(id)));
            // A team owns tasks assigned to its members or living in its projects.
            const teamTasks = tasks.filter(
                (c) =>
                    (c.task.assignedToId && memberSet.has(String(c.task.assignedToId))) ||
                    (c.task.projectId && projectSet.has(String(c.task.projectId)))
            );
            const a = aggregateTasks(teamTasks, ctx);
            return {
                teamId: String(t._id),
                teamName: t.name,
                teamCode: t.code || null,
                lead: t.leadId ? { id: String(t.leadId._id || t.leadId), name: t.leadId.name || null } : null,
                membersCount: members.length,
                projectsCount: projectSet.size,
                totalTasks: a.total,
                openTasks: a.open,
                completedTasks: a.completed,
                overdueTasks: a.overdue,
                blockedTasks: a.blocked,
                completedInPeriod: a.completedInPeriod,
                onTimeRate: a.onTimeRate,
                completionPercentage: a.completionRate,
            };
        });

        const projects = await Project.find({ _id: { $in: ctx.projectIds }, companyId: ctx.companyId }).select('status').lean();
        const completedProjects = (projects as any[]).filter((p) => p.status === 'Completed').length;

        const summary = {
            totalTeams: teams.length,
            teamSize: ctx.employeeIds.length,
            totalTasksAssigned: summaryAgg.total,
            openTasks: summaryAgg.open,
            completedTasks: summaryAgg.completed,
            pendingTasks: summaryAgg.open,
            overdueTasks: summaryAgg.overdue,
            blockedTasks: summaryAgg.blocked,
            completedInPeriod: summaryAgg.completedInPeriod,
            taskCompletionPercentage: summaryAgg.completionRate,
            onTimeDeliveryPercentage: summaryAgg.onTimeRate,
            projectCompletionPercentage: pct0(completedProjects, projects.length),
        };

        return this.formatReportResponse('TEAM_PERFORMANCE', { summary, breakdown }, ctx, {
            teamsCount: teams.length,
            membersCount: ctx.employeeIds.length,
        });
    }

    /**
     * Report 2: Individual Employee Performance — delivery + attendance per person.
     */
    public static async getEmployeePerformanceReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const [employees, tasks, attendance] = await Promise.all([
            this.loadEmployees(ctx),
            loadScopedTasks(ctx, { assignedToId: { $in: ctx.employeeIds } }),
            Attendance.find({
                companyId: ctx.companyId,
                employeeId: { $in: ctx.employeeIds },
                date: { $gte: ctx.range.startDateStr, $lte: ctx.range.endDateStr },
            })
                .select('employeeId status actual metrics punchStatus')
                .lean(),
        ]);

        const tasksByEmp = groupBy(tasks, (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null));
        const attByEmp = groupBy(attendance as any[], (a) => String(a.employeeId));

        const records = (employees as any[]).map((emp) => {
            const id = String(emp._id);
            const stats = this.employeeTaskStats(tasksByEmp.get(id) || [], ctx);
            let presentDays = 0;
            let lateDays = 0;
            let workedMinutes = 0;
            for (const a of attByEmp.get(id) || []) {
                const worked = ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'].includes(a.status) || !!a.actual?.firstCheckIn;
                if (!worked) continue;
                presentDays++;
                if ((a.metrics?.lateMinutes ?? 0) > 0 || a.punchStatus === 'LATE') lateDays++;
                workedMinutes += a.actual?.workedMinutes || 0;
            }
            return {
                employeeId: id,
                name: emp.name,
                email: emp.email,
                ...stats,
                workloadStatus: classifyWorkload(stats.openTasks, stats.overdueTasks),
                attendance: {
                    evaluatedDays: (attByEmp.get(id) || []).length,
                    presentDays,
                    lateDays,
                    totalWorkingHours: round1(workedMinutes / 60),
                },
            };
        });

        records.sort((a, b) => b.completedInPeriod - a.completedInPeriod || a.overdueTasks - b.overdueTasks);

        return this.formatReportResponse('EMPLOYEE_PERFORMANCE', { records }, ctx, { employeesEvaluated: employees.length });
    }

    /**
     * Report 3: Project Performance — progress and delivery health per project.
     */
    public static async getProjectPerformanceReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const [projects, tasks] = await Promise.all([
            Project.find({ _id: { $in: ctx.projectIds }, companyId: ctx.companyId })
                .populate('createdById', 'name email')
                .lean(),
            loadScopedTasks(ctx, { projectId: { $in: ctx.projectIds } }),
        ]);

        const tasksByProject = groupBy(tasks, (t) => (t.task.projectId ? String(t.task.projectId) : null));
        const health = buildProjectHealth(projects as any[], tasksByProject, ctx);
        const healthById = new Map(health.map((h) => [h.projectId, h]));

        const records = (projects as any[]).map((p) => {
            const h = healthById.get(String(p._id))!;
            const a = aggregateTasks(tasksByProject.get(String(p._id)) || [], ctx);
            return {
                projectId: String(p._id),
                name: p.name,
                status: p.status,
                priority: p.priority,
                owner: p.createdById ? { id: String(p.createdById._id), name: p.createdById.name } : null,
                plannedStartDate: p.startDate || null,
                plannedEndDate: h.endDate,
                actualEndDate: p.actualEndDate || null,
                health: h.health,
                isDelayed: h.health === 'delayed',
                daysToDeadline: h.daysToDeadline,
                totalTasks: a.total,
                completedTasks: a.completed,
                pendingTasks: a.open,
                overdueTasks: a.overdue,
                blockersCount: a.blocked,
                completedInPeriod: a.completedInPeriod,
                onTimeRate: a.onTimeRate,
                progressPercentage: h.progress,
            };
        });

        const order: Record<string, number> = { delayed: 0, at_risk: 1, on_hold: 2, on_track: 3, completed: 4 };
        records.sort((a, b) => order[a.health] - order[b.health]);

        const summary = {
            totalProjects: records.length,
            delayed: records.filter((r) => r.health === 'delayed').length,
            atRisk: records.filter((r) => r.health === 'at_risk').length,
            onTrack: records.filter((r) => r.health === 'on_track').length,
            onHold: records.filter((r) => r.health === 'on_hold').length,
            completed: records.filter((r) => r.health === 'completed').length,
        };

        return this.formatReportResponse('PROJECT_PERFORMANCE', { summary, records }, ctx, { projectsCount: projects.length });
    }

    /**
     * Report 4: Task Management — status, priority, project and assignee breakdown.
     */
    public static async getTaskManagementReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const tasks = await loadScopedTasks(ctx);
        const a = aggregateTasks(tasks, ctx);
        const previous = aggregatePreviousPeriod(tasks, ctx);

        const [projects, users] = await Promise.all([
            Project.find({ _id: { $in: uniqueIds(tasks.map((t) => t.task.projectId)) } }).select('name').lean(),
            User.find({ _id: { $in: uniqueIds(tasks.map((t) => t.task.assignedToId)) } }).select('name').lean(),
        ]);
        const projectName = new Map((projects as any[]).map((p) => [String(p._id), p.name]));
        const userName = new Map((users as any[]).map((u) => [String(u._id), u.name]));

        const distribution = (key: (t: ClassifiedTask) => string | null, label: (id: string) => string) =>
            Array.from(groupBy(tasks, key).entries())
                .map(([id, list]) => {
                    const g = aggregateTasks(list, ctx);
                    return {
                        id,
                        name: label(id),
                        count: g.total,
                        open: g.open,
                        completed: g.completed,
                        overdue: g.overdue,
                        completedInPeriod: g.completedInPeriod,
                    };
                })
                .sort((x, y) => y.open - x.open || y.count - x.count);

        const byStatus = (['not_started', 'in_progress', 'in_review', 'blocked', 'completed'] as const).map((state) => ({
            state,
            count: tasks.filter((t) => t.state === state).length,
        }));
        const byPriority = ['URGENT', 'HIGH', 'MEDIUM', 'LOW'].map((priority) => ({
            priority,
            open: tasks.filter((t) => t.isOpen && String(t.task.priority || 'MEDIUM').toUpperCase() === priority).length,
            overdue: tasks.filter((t) => t.isOverdue && String(t.task.priority || 'MEDIUM').toUpperCase() === priority).length,
        }));

        const metrics = {
            totalTasks: a.total,
            openTasks: a.open,
            completedTasks: a.completed,
            inProgressTasks: a.inProgress,
            inReviewTasks: a.inReview,
            pendingTasks: a.notStarted,
            overdueTasks: a.overdue,
            blockedTasks: a.blocked,
            reopenedTasks: a.reopened,
            criticalOpenTasks: a.critical,
            unassignedTasks: a.unassigned,
            dueToday: a.dueToday,
            dueNext7Days: a.dueNext7Days,
            completionRate: a.completionRate,
            createdInPeriod: a.createdInPeriod,
            completedInPeriod: a.completedInPeriod,
            onTimeRate: a.onTimeRate,
            averageCompletionHours: a.averageCompletionHours,
            estimatedOpenHours: a.estimatedOpenHours,
        };

        return this.formatReportResponse(
            'TASK_MANAGEMENT',
            {
                metrics,
                previousPeriod: previous,
                byStatus,
                byPriority,
                byProject: distribution(
                    (t) => (t.task.projectId ? String(t.task.projectId) : null),
                    (id) => projectName.get(id) || 'Project'
                ).map(({ id, ...rest }) => ({ projectId: id, ...rest })),
                byEmployee: distribution(
                    (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null),
                    (id) => userName.get(id) || 'Employee'
                ).map(({ id, ...rest }) => ({ employeeId: id, ...rest })),
            },
            ctx,
            { totalEvaluated: a.total }
        );
    }

    /**
     * Report 5: Attendance & Timesheet — per employee for the selected period.
     */
    public static async getAttendanceTimesheetReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const [employees, attendance] = await Promise.all([
            this.loadEmployees(ctx),
            Attendance.find({
                companyId: ctx.companyId,
                employeeId: { $in: ctx.employeeIds },
                date: { $gte: ctx.range.startDateStr, $lte: ctx.range.endDateStr },
            })
                .select('employeeId date status actual metrics punchStatus checkoutStatus')
                .lean(),
        ]);
        const attByEmp = groupBy(attendance as any[], (a) => String(a.employeeId));

        const records = (employees as any[]).map((emp) => {
            const list = attByEmp.get(String(emp._id)) || [];
            let presentDays = 0;
            let absentDays = 0;
            let leaveDays = 0;
            let halfDays = 0;
            let lateCheckIns = 0;
            let lateMinutes = 0;
            let earlyCheckOuts = 0;
            let missingCheckOuts = 0;
            let workedMinutes = 0;
            let overtimeMinutes = 0;

            for (const a of list) {
                const worked = ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'].includes(a.status) || !!a.actual?.firstCheckIn;
                if (worked) {
                    presentDays++;
                    if (a.status === AttendanceStatus.HALF_DAY || a.punchStatus === 'HALF_DAY') halfDays++;
                    if ((a.metrics?.lateMinutes ?? 0) > 0 || a.punchStatus === 'LATE') lateCheckIns++;
                    lateMinutes += a.metrics?.lateMinutes || 0;
                    if ((a.metrics?.earlyLeaveMinutes ?? 0) > 0 || a.checkoutStatus === 'EARLY_OUT') earlyCheckOuts++;
                    if (a.actual?.firstCheckIn && !a.actual?.lastCheckOut && a.date < ctx.todayYmd) missingCheckOuts++;
                    workedMinutes += a.actual?.workedMinutes || 0;
                    overtimeMinutes += a.metrics?.overtimeMinutes || 0;
                } else if (a.status === AttendanceStatus.ABSENT) absentDays++;
                else if (a.status === AttendanceStatus.LEAVE) leaveDays++;
            }

            return {
                employeeId: String(emp._id),
                name: emp.name,
                email: emp.email,
                presentDays,
                absentDays,
                leaveDays,
                halfDays,
                lateCheckIns,
                lateMinutes,
                earlyCheckOuts,
                missingCheckOuts,
                totalWorkingHours: round1(workedMinutes / 60),
                overtimeHours: round1(overtimeMinutes / 60),
                averageHoursPerDay: presentDays ? round1(workedMinutes / 60 / presentDays) : 0,
                attendanceRate: pct(presentDays, presentDays + absentDays),
                evaluatedDays: list.length,
            };
        });

        const summary = {
            employees: records.length,
            presentDays: records.reduce((s, r) => s + r.presentDays, 0),
            absentDays: records.reduce((s, r) => s + r.absentDays, 0),
            leaveDays: records.reduce((s, r) => s + r.leaveDays, 0),
            lateCheckIns: records.reduce((s, r) => s + r.lateCheckIns, 0),
            missingCheckOuts: records.reduce((s, r) => s + r.missingCheckOuts, 0),
            totalWorkingHours: round1(records.reduce((s, r) => s + r.totalWorkingHours, 0)),
        };

        return this.formatReportResponse('ATTENDANCE_TIMESHEET', { summary, records }, ctx, { employeesEvaluated: employees.length });
    }

    /**
     * Report 6: Workload Distribution — current open work per employee.
     */
    public static async getWorkloadDistributionReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const [employees, tasks] = await Promise.all([
            this.loadEmployees(ctx),
            loadScopedTasks(ctx, { assignedToId: { $in: ctx.employeeIds } }),
        ]);
        const tasksByEmp = groupBy(tasks, (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null));
        const weekEnd = addDaysYmd(ctx.todayYmd, 7);

        const records = (employees as any[])
            .map((emp) => {
                const list = (tasksByEmp.get(String(emp._id)) || []).filter((t) => t.isOpen);
                const overdue = list.filter((t) => t.isOverdue).length;
                const estimated = list.reduce(
                    (s, t) => s + (t.task.estimatedTime?.hours || 0) + (t.task.estimatedTime?.minutes || 0) / 60,
                    0
                );
                return {
                    employeeId: String(emp._id),
                    name: emp.name,
                    email: emp.email,
                    activeTasks: list.length,
                    overdueTasks: overdue,
                    blockedTasks: list.filter((t) => t.state === 'blocked').length,
                    criticalTasks: list.filter((t) => t.isCritical || String(t.task.priority).toUpperCase() === 'HIGH').length,
                    dueThisWeek: list.filter((t) => t.dueDay && t.dueDay >= ctx.todayYmd && t.dueDay <= weekEnd).length,
                    estimatedOpenHours: round1(estimated),
                    workloadStatus: classifyWorkload(list.length, overdue),
                };
            })
            .sort((a, b) => b.activeTasks - a.activeTasks);

        const totalOpen = records.reduce((s, r) => s + r.activeTasks, 0);
        const summary = {
            employees: records.length,
            totalOpenTasks: totalOpen,
            averageOpenTasks: records.length ? round1(totalOpen / records.length) : 0,
            overloaded: records.filter((r) => r.workloadStatus === 'overloaded').length,
            balanced: records.filter((r) => r.workloadStatus === 'balanced').length,
            underCapacity: records.filter((r) => r.workloadStatus === 'under_capacity').length,
        };

        return this.formatReportResponse('WORKLOAD_DISTRIBUTION', { summary, records }, ctx, { employeesCount: employees.length });
    }

    /**
     * Report 7: Escalation & Compliance — open cases plus cases raised in the period.
     */
    public static async getEscalationReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const { startDate, endDate } = ctx.range;

        const escalations = await EscalationCase.find({
            companyId: ctx.companyId,
            employeeId: { $in: ctx.employeeIds },
            $or: [{ status: { $in: OPEN_ESCALATION_STATUSES } }, { createdAt: { $gte: startDate, $lte: endDate } }],
        })
            .populate('employeeId', 'name email avatar')
            .populate('assignedManager', 'name email')
            .sort({ createdAt: -1 })
            .limit(1000)
            .lean();

        let open = 0;
        let acknowledged = 0;
        let awaitingEmployee = 0;
        let resolved = 0;
        let dismissed = 0;
        let overdue = 0;
        let raisedInPeriod = 0;
        const byCategory = new Map<string, number>();

        for (const e of escalations as any[]) {
            const st = String(e.status || '').toLowerCase();
            if (st === EscalationCaseStatus.PENDING || st === EscalationCaseStatus.UNDER_REVIEW) open++;
            else if (st === EscalationCaseStatus.ACKNOWLEDGED) acknowledged++;
            else if (st === EscalationCaseStatus.AWAITING_EMPLOYEE) awaitingEmployee++;
            else if (st === EscalationCaseStatus.RESOLVED) resolved++;
            else if (st === EscalationCaseStatus.DISMISSED) dismissed++;
            if (ESCALATION_OPEN.has(st) && e.dueAt && new Date(e.dueAt) < ctx.now) overdue++;
            if (inRange(e.createdAt ? new Date(e.createdAt) : null, startDate, endDate)) raisedInPeriod++;
            const cat = e.category || 'GENERAL';
            byCategory.set(cat, (byCategory.get(cat) || 0) + 1);
        }

        const summary = {
            totalCases: escalations.length,
            raisedInPeriod,
            openCases: open + acknowledged + awaitingEmployee,
            pendingReview: open,
            acknowledgedCases: acknowledged,
            awaitingEmployeeCases: awaitingEmployee,
            resolvedCases: resolved,
            dismissedCases: dismissed,
            overdueCases: overdue,
            resolutionRate: pct(resolved + dismissed, escalations.length),
            categoryBreakdown: Array.from(byCategory.entries())
                .map(([category, count]) => ({ category, count }))
                .sort((a, b) => b.count - a.count),
        };

        const records = (escalations as any[]).map((e) => ({
            id: String(e._id),
            employee: e.employeeId ? { id: String(e.employeeId._id), name: e.employeeId.name, email: e.employeeId.email } : null,
            category: e.category,
            escalationLevel: e.escalationLevel,
            status: e.status,
            occurrenceCount: e.occurrenceCount,
            assignedManager: e.assignedManager ? { id: String(e.assignedManager._id), name: e.assignedManager.name } : null,
            dueAt: e.dueAt || null,
            isOverdue: ESCALATION_OPEN.has(String(e.status)) && !!e.dueAt && new Date(e.dueAt) < ctx.now,
            hasExplanation: !!e.employeeExplanation?.text,
            createdAt: e.createdAt,
            resolvedAt: e.resolvedAt || null,
        }));

        return this.formatReportResponse('ESCALATION_COMPLIANCE', { summary, records }, ctx, { totalCases: escalations.length });
    }

    /**
     * Report 8: Team Activity — activity log within the period (latest 200).
     */
    public static async getTeamActivityReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const scopeClause = ctx.filtersApplied.employeeId
            ? { userId: ctx.employeeIds[0] }
            : ctx.filtersApplied.projectId
                ? { projectId: ctx.projectIds[0] }
                : { $or: [{ projectId: { $in: ctx.projectIds } }, { userId: { $in: ctx.employeeIds } }] };

        const filter = {
            companyId: ctx.companyId,
            createdAt: { $gte: ctx.range.startDate, $lte: ctx.range.endDate },
            ...scopeClause,
        };

        const [activities, total, byType] = await Promise.all([
            TaskActivity.find(filter)
                .populate('userId', 'name email avatar')
                .populate('taskId', 'title taskNumber')
                .populate('projectId', 'name')
                .sort({ createdAt: -1 })
                .limit(200)
                .lean(),
            TaskActivity.countDocuments(filter),
            TaskActivity.aggregate([{ $match: filter }, { $group: { _id: '$type', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
        ]);

        const records = (activities as any[]).map((a) => ({
            id: String(a._id),
            type: a.type,
            content: a.content,
            user: a.userId ? { id: String(a.userId._id), name: a.userId.name, avatar: a.userId.avatar } : null,
            task: a.taskId ? { id: String(a.taskId._id), title: a.taskId.title, number: a.taskId.taskNumber } : null,
            project: a.projectId ? { id: String(a.projectId._id), name: a.projectId.name } : null,
            createdAt: a.createdAt,
        }));

        const activeUsers = new Set(records.map((r) => r.user?.id).filter(Boolean)).size;

        return this.formatReportResponse(
            'TEAM_ACTIVITY',
            {
                summary: {
                    totalActivities: total,
                    shown: records.length,
                    activeUsers,
                    byType: byType.map((t: any) => ({ type: t._id, count: t.count })),
                },
                records,
            },
            ctx,
            { count: total }
        );
    }

    /**
     * Report 9: Deadline & Delivery — missed, upcoming and delivered-in-period tasks.
     */
    public static async getDeadlineDeliveryReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const tasks = await loadScopedTasks(ctx);
        const agg = aggregateTasks(tasks, ctx);
        const weekEnd = addDaysYmd(ctx.todayYmd, 7);

        const [projects, users] = await Promise.all([
            Project.find({ _id: { $in: uniqueIds(tasks.map((t) => t.task.projectId)) } }).select('name').lean(),
            User.find({ _id: { $in: uniqueIds(tasks.map((t) => t.task.assignedToId)) } }).select('name email').lean(),
        ]);
        const projectName = new Map((projects as any[]).map((p) => [String(p._id), p.name]));
        const userName = new Map((users as any[]).map((u) => [String(u._id), u.name]));

        const row = (c: ClassifiedTask) => ({
            taskId: String(c.task._id),
            title: c.task.title,
            taskNumber: c.task.taskNumber || null,
            project: c.task.projectId ? { id: String(c.task.projectId), name: projectName.get(String(c.task.projectId)) || 'Project' } : null,
            assignedTo: c.task.assignedToId
                ? { id: String(c.task.assignedToId), name: userName.get(String(c.task.assignedToId)) || 'Employee' }
                : null,
            dueDate: c.dueDay,
            priority: c.task.priority,
            state: c.state,
        });

        const missedDeadlines = tasks
            .filter((t) => t.isOverdue)
            .sort((a, b) => b.daysOverdue - a.daysOverdue)
            .map((c) => ({ ...row(c), delayDays: c.daysOverdue }));

        const upcomingDeadlines = tasks
            .filter((t) => t.isOpen && t.dueDay && t.dueDay >= ctx.todayYmd && t.dueDay <= weekEnd)
            .sort((a, b) => String(a.dueDay).localeCompare(String(b.dueDay)))
            .map((c) => ({
                ...row(c),
                daysRemaining: Math.round(
                    (Date.parse(`${c.dueDay}T00:00:00Z`) - Date.parse(`${ctx.todayYmd}T00:00:00Z`)) / 86_400_000
                ),
            }));

        const deliveredInPeriod = tasks
            .filter((t) => t.isCompleted && inRange(t.completedAt, ctx.range.startDate, ctx.range.endDate))
            .sort((a, b) => (b.completedAt?.getTime() || 0) - (a.completedAt?.getTime() || 0))
            .map((c) => ({
                ...row(c),
                completedOn: c.completedDay,
                deliveryStatus: c.onTime === null ? 'no_due_date' : c.onTime ? 'on_time' : 'late',
            }));

        return this.formatReportResponse(
            'DEADLINE_DELIVERY',
            {
                summary: {
                    totalEvaluated: tasks.length,
                    missedDeadlinesCount: missedDeadlines.length,
                    upcomingDeadlinesCount: upcomingDeadlines.length,
                    dueTodayCount: agg.dueToday,
                    deliveredInPeriod: agg.completedInPeriod,
                    deliveredOnTime: agg.completedOnTime,
                    deliveredLate: agg.completedLate,
                    onTimeRate: agg.onTimeRate,
                    missedInPeriod: agg.missedInPeriod,
                },
                missedDeadlines,
                upcomingDeadlines,
                deliveredInPeriod,
            },
            ctx,
            { tasksCount: tasks.length }
        );
    }

    /**
     * Report 10: Management Summary — executive roll-up with recommended actions.
     */
    public static async getManagementSummaryReport(scope: ManagerAccessScope, query: DashboardFilterDto) {
        const ctx = await buildManagerAnalyticsContext(scope, query);
        const overview = await ManagerDashboardService.getDashboardOverview(scope, query);
        const { taskOverview: t, deliveryOverview: d, projectOverview: p, attendanceOverview: a, performanceOverview: perf, managementOverview: m } =
            overview;

        const recommendations: { severity: 'high' | 'medium' | 'low'; message: string }[] = [];
        if (t.overdueTasks > 0) {
            recommendations.push({
                severity: 'high',
                message: `${t.overdueTasks} open task(s) are past their due date. Re-prioritise or reassign them.`,
            });
        }
        if (p.delayedProjects > 0) {
            recommendations.push({
                severity: 'high',
                message: `${p.delayedProjects} project(s) passed their end date without completion. Agree new dates with stakeholders.`,
            });
        }
        if (t.blockedTasks > 0) {
            recommendations.push({ severity: 'medium', message: `${t.blockedTasks} task(s) are blocked or on hold. Clear the blockers.` });
        }
        if (perf.workloadSummary.overloaded > 0) {
            const under = perf.workloadSummary.underCapacity;
            recommendations.push({
                severity: 'medium',
                message: `${perf.workloadSummary.overloaded} employee(s) are overloaded${under ? `; ${under} have spare capacity for rebalancing` : ''}.`,
            });
        }
        if (d.onTimeRate !== null && d.onTimeRate < 80) {
            recommendations.push({
                severity: 'medium',
                message: `On-time delivery is ${d.onTimeRate}% for this period (target 80%). Review estimates and due dates.`,
            });
        }
        if (m.unresolvedEscalations > 0) {
            recommendations.push({
                severity: 'medium',
                message: `${m.unresolvedEscalations} escalation(s) are unresolved (${m.pendingEmployeeExplanations} awaiting employee explanation).`,
            });
        }
        if (m.pendingApprovals > 0) {
            recommendations.push({ severity: 'low', message: `${m.pendingApprovals} leave request(s) are awaiting approval.` });
        }
        if (t.unassignedTasks > 0) {
            recommendations.push({ severity: 'low', message: `${t.unassignedTasks} open task(s) have no assignee.` });
        }
        if (recommendations.length === 0) {
            recommendations.push({ severity: 'low', message: 'Delivery, workload and attendance are within healthy targets.' });
        }

        return this.formatReportResponse(
            'MANAGEMENT_SUMMARY',
            {
                executiveSummary: {
                    teams: overview.teamOverview.totalAssignedTeams,
                    employees: overview.teamOverview.totalEmployees,
                    projects: p.totalAccessibleProjects,
                    openTasks: t.openTasks,
                    overdueTasks: t.overdueTasks,
                    blockedTasks: t.blockedTasks,
                    completionRate: t.completionRate,
                    completedInPeriod: d.completedInPeriod,
                    onTimeRate: d.onTimeRate,
                    delayedProjects: p.delayedProjects,
                    projectsAtRisk: p.projectsAtRisk,
                    attendanceRate: a.attendanceRate,
                    totalWorkingHours: a.totalWorkingHours,
                },
                deliveryOverview: {
                    createdInPeriod: d.createdInPeriod,
                    completedInPeriod: d.completedInPeriod,
                    completedOnTime: d.completedOnTime,
                    completedLate: d.completedLate,
                    onTimeRate: d.onTimeRate,
                    previousPeriod: d.previousPeriod,
                    changes: d.changes,
                },
                deadlinesOverview: {
                    overdueTasks: t.overdueTasks,
                    dueToday: t.dueToday,
                    upcomingDeadlines: m.upcomingDeadlines,
                },
                escalationsOverview: {
                    unresolvedEscalations: m.unresolvedEscalations,
                    pendingEmployeeExplanations: m.pendingEmployeeExplanations,
                },
                recommendedActions: recommendations.map((r) => r.message),
                recommendations,
            },
            ctx,
            { scopeType: 'AUTHORIZED_MANAGEMENT_WORKSPACE' }
        );
    }

    /** Runs a report by type name (canonical or UI alias). */
    public static async runReport(scope: ManagerAccessScope, type: ReportTypeKey, query: DashboardFilterDto) {
        switch (type) {
            case 'TEAM_PERFORMANCE': return this.getTeamPerformanceReport(scope, query);
            case 'EMPLOYEE_PERFORMANCE': return this.getEmployeePerformanceReport(scope, query);
            case 'PROJECT_PERFORMANCE': return this.getProjectPerformanceReport(scope, query);
            case 'TASK_MANAGEMENT': return this.getTaskManagementReport(scope, query);
            case 'ATTENDANCE_TIMESHEET': return this.getAttendanceTimesheetReport(scope, query);
            case 'WORKLOAD_DISTRIBUTION': return this.getWorkloadDistributionReport(scope, query);
            case 'ESCALATION_COMPLIANCE': return this.getEscalationReport(scope, query);
            case 'TEAM_ACTIVITY': return this.getTeamActivityReport(scope, query);
            case 'DEADLINE_DELIVERY': return this.getDeadlineDeliveryReport(scope, query);
            case 'MANAGEMENT_SUMMARY': return this.getManagementSummaryReport(scope, query);
        }
    }

    /**
     * Export any authorized report as CSV (UTF-8 with BOM so Excel opens it correctly).
     * The caller must hold the report's own view permission in addition to export.
     */
    public static async exportReport(
        scope: ManagerAccessScope,
        reportType: string,
        query: DashboardFilterDto
    ): Promise<{ filename: string; contentType: string; content: string }> {
        const type = normalizeReportType(reportType);
        if (!type) throw AppError.badRequest(`Unsupported export report type: ${reportType}`);

        const required = REPORT_TYPES[type].permission;
        if (!scope.isCompanyAdmin && !scope.isSuperAdmin && !scope.permissions.includes(required)) {
            throw AppError.forbidden(`Forbidden: Missing required manager permission: ${required}`);
        }

        const report: any = await this.runReport(scope, type, query);
        const data = report.data;
        const period = report.meta.reportingPeriod;
        const lines: string[] = [
            csvRow(['Report', type.replace(/_/g, ' ')]),
            csvRow(['Period', `${period.startDate} to ${period.endDate} (${period.period}, ${period.timezone})`]),
            csvRow(['Generated', report.meta.generatedAt]),
            '',
        ];

        const table = (headers: string[], rows: unknown[][]) => {
            lines.push(csvRow(headers));
            rows.forEach((r) => lines.push(csvRow(r)));
            lines.push('');
        };
        const keyValues = (title: string, obj: Record<string, unknown>) => {
            lines.push(csvRow([title]));
            for (const [k, v] of Object.entries(obj || {})) {
                if (v !== null && typeof v === 'object') continue;
                lines.push(csvRow([k, v ?? 'N/A']));
            }
            lines.push('');
        };

        switch (type) {
            case 'TEAM_PERFORMANCE':
                keyValues('Summary', data.summary);
                table(
                    ['Team', 'Code', 'Lead', 'Members', 'Projects', 'Total Tasks', 'Open', 'Completed', 'Overdue', 'Blocked', 'Completed In Period', 'On-Time %', 'Completion %'],
                    data.breakdown.map((b: any) => [b.teamName, b.teamCode, b.lead?.name, b.membersCount, b.projectsCount, b.totalTasks, b.openTasks, b.completedTasks, b.overdueTasks, b.blockedTasks, b.completedInPeriod, pctText(b.onTimeRate), pctText(b.completionPercentage)])
                );
                break;
            case 'EMPLOYEE_PERFORMANCE':
                table(
                    ['Employee', 'Email', 'Total Tasks', 'Open', 'Completed', 'Overdue', 'Blocked', 'Reopened', 'Completed In Period', 'On Time', 'Late', 'On-Time %', 'Completion %', 'Workload', 'Present Days', 'Late Days', 'Working Hours'],
                    data.records.map((r: any) => [r.name, r.email, r.totalTasksAssigned, r.openTasks, r.completedTasks, r.overdueTasks, r.blockedTasks, r.reopenedTasks, r.completedInPeriod, r.completedOnTime, r.completedLate, pctText(r.onTimeDeliveryPercentage), pctText(r.taskCompletionPercentage), r.workloadStatus, r.attendance.presentDays, r.attendance.lateDays, r.attendance.totalWorkingHours])
                );
                break;
            case 'PROJECT_PERFORMANCE':
                keyValues('Summary', data.summary);
                table(
                    ['Project', 'Status', 'Health', 'Priority', 'Owner', 'Planned End', 'Days To Deadline', 'Total Tasks', 'Completed', 'Open', 'Overdue', 'Blocked', 'Completed In Period', 'On-Time %', 'Progress %'],
                    data.records.map((r: any) => [r.name, r.status, r.health, r.priority, r.owner?.name, r.plannedEndDate, r.daysToDeadline, r.totalTasks, r.completedTasks, r.pendingTasks, r.overdueTasks, r.blockersCount, r.completedInPeriod, pctText(r.onTimeRate), pctText(r.progressPercentage)])
                );
                break;
            case 'TASK_MANAGEMENT':
                keyValues('Metrics', data.metrics);
                table(['Status', 'Tasks'], data.byStatus.map((s: any) => [s.state, s.count]));
                table(['Priority', 'Open', 'Overdue'], data.byPriority.map((p: any) => [p.priority, p.open, p.overdue]));
                table(['Project', 'Total', 'Open', 'Completed', 'Overdue', 'Completed In Period'], data.byProject.map((p: any) => [p.name, p.count, p.open, p.completed, p.overdue, p.completedInPeriod]));
                table(['Employee', 'Total', 'Open', 'Completed', 'Overdue', 'Completed In Period'], data.byEmployee.map((e: any) => [e.name, e.count, e.open, e.completed, e.overdue, e.completedInPeriod]));
                break;
            case 'ATTENDANCE_TIMESHEET':
                keyValues('Summary', data.summary);
                table(
                    ['Employee', 'Email', 'Present Days', 'Absent Days', 'Leave Days', 'Half Days', 'Late Check-Ins', 'Late Minutes', 'Early Check-Outs', 'Missing Check-Outs', 'Working Hours', 'Overtime Hours', 'Avg Hours/Day', 'Attendance %'],
                    data.records.map((r: any) => [r.name, r.email, r.presentDays, r.absentDays, r.leaveDays, r.halfDays, r.lateCheckIns, r.lateMinutes, r.earlyCheckOuts, r.missingCheckOuts, r.totalWorkingHours, r.overtimeHours, r.averageHoursPerDay, pctText(r.attendanceRate)])
                );
                break;
            case 'WORKLOAD_DISTRIBUTION':
                keyValues('Summary', data.summary);
                table(
                    ['Employee', 'Email', 'Open Tasks', 'Overdue', 'Blocked', 'High/Critical', 'Due This Week', 'Estimated Open Hours', 'Workload'],
                    data.records.map((r: any) => [r.name, r.email, r.activeTasks, r.overdueTasks, r.blockedTasks, r.criticalTasks, r.dueThisWeek, r.estimatedOpenHours, r.workloadStatus])
                );
                break;
            case 'ESCALATION_COMPLIANCE':
                keyValues('Summary', data.summary);
                table(
                    ['Employee', 'Email', 'Category', 'Level', 'Status', 'Occurrences', 'Assigned Manager', 'Due', 'Overdue', 'Has Explanation', 'Raised', 'Resolved'],
                    data.records.map((r: any) => [r.employee?.name, r.employee?.email, r.category, r.escalationLevel, r.status, r.occurrenceCount, r.assignedManager?.name, r.dueAt, r.isOverdue, r.hasExplanation, r.createdAt, r.resolvedAt])
                );
                break;
            case 'TEAM_ACTIVITY':
                keyValues('Summary', { totalActivities: data.summary.totalActivities, shown: data.summary.shown, activeUsers: data.summary.activeUsers });
                table(
                    ['When', 'User', 'Type', 'Task', 'Project', 'Details'],
                    data.records.map((r: any) => [r.createdAt, r.user?.name, r.type, r.task ? `${r.task.number || ''} ${r.task.title || ''}`.trim() : '', r.project?.name, r.content])
                );
                break;
            case 'DEADLINE_DELIVERY':
                keyValues('Summary', data.summary);
                lines.push(csvRow(['Missed deadlines']));
                table(['Task #', 'Title', 'Project', 'Assignee', 'Due', 'Days Overdue', 'Priority', 'State'], data.missedDeadlines.map((r: any) => [r.taskNumber, r.title, r.project?.name, r.assignedTo?.name, r.dueDate, r.delayDays, r.priority, r.state]));
                lines.push(csvRow(['Upcoming deadlines (next 7 days)']));
                table(['Task #', 'Title', 'Project', 'Assignee', 'Due', 'Days Remaining', 'Priority', 'State'], data.upcomingDeadlines.map((r: any) => [r.taskNumber, r.title, r.project?.name, r.assignedTo?.name, r.dueDate, r.daysRemaining, r.priority, r.state]));
                lines.push(csvRow(['Delivered in period']));
                table(['Task #', 'Title', 'Project', 'Assignee', 'Due', 'Completed On', 'Delivery'], data.deliveredInPeriod.map((r: any) => [r.taskNumber, r.title, r.project?.name, r.assignedTo?.name, r.dueDate, r.completedOn, r.deliveryStatus]));
                break;
            case 'MANAGEMENT_SUMMARY':
                keyValues('Executive summary', data.executiveSummary);
                keyValues('Delivery', data.deliveryOverview);
                keyValues('Deadlines', data.deadlinesOverview);
                keyValues('Escalations', data.escalationsOverview);
                table(['Severity', 'Recommended action'], data.recommendations.map((r: any) => [r.severity, r.message]));
                break;
        }

        const dateStr = period.endDate || new Date().toISOString().slice(0, 10);
        return {
            filename: `${type.toLowerCase()}_report_${dateStr}.csv`,
            contentType: 'text/csv; charset=utf-8',
            content: '﻿' + lines.join('\r\n'),
        };
    }
}

export default ManagerReportService;
