import { Types } from 'mongoose';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { Task } from '../../tasks/task.model';
import { Attendance } from '../../attendance/attendance.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { ResolvedDateRange, CompanyDashboardOverviewData } from '../dashboard.types';
import { DashboardDateRangeService } from '../services/dashboard-date-range.service';
import {
    and,
    buildTaskContext,
    classifyWorkload,
    distributePercentages,
    fetchTrackedSessions,
    pct,
    pct0,
    round1,
    round2,
    secondsToHours,
    TaskFilter,
} from '../utils/dashboard-metrics';

/**
 * Company overview KPI cards.
 *
 * Projects (live = not deleted / archived; cancelled counted separately and excluded from rates)
 *   total            = live projects that are not cancelled
 *   active / onHold / completed = by project status
 *   delayed          = Active or OnHold project whose endDate has passed
 *   periodDue        = projects whose endDate falls inside the period
 *   periodCompleted  = of periodDue, how many are Completed
 *   periodDeliveryRate = periodCompleted / periodDue × 100 (null if nothing due)
 *   lifetimeDeliveryRate = completed / total × 100
 *   deliveryRate     = periodDeliveryRate when projects are due in the period, else lifetime
 *
 * Tasks (snapshot "right now")
 *   completed / open / cancelled / overdue / inProgress — see utils/dashboard-metrics.ts
 *   pending          = open − inProgress
 *   overduePercentage = overdue / open × 100
 *   completionRate   = completed / (total − cancelled) × 100
 *
 * Period metrics
 *   completedTasks   = tasks completed inside the period
 *   relevantTasks    = completedTasks + tasks due by period end that were still not done at period end
 *   completionRate   = completedTasks / relevantTasks × 100 (null if 0)
 *   trackedHours     = task time-tracking started in the period (incl. running timers)
 *   attendanceHours  = attendance worked minutes for check-ins in the period / 60
 *
 * Comparisons use a previous period of identical length immediately before.
 * overdueTasks comparison = overdue now vs. overdue at the end of the previous period.
 */
export class CompanyOverviewAnalytics {
    public static async getOverview(
        companyId: Types.ObjectId,
        dateRange: ResolvedDateRange,
        filterProjectId?: Types.ObjectId,
        now = new Date()
    ): Promise<CompanyDashboardOverviewData> {
        const ctx = await buildTaskContext(companyId, filterProjectId);
        const S = ctx.statuses;
        const { startDate, endDate } = dateRange;
        const prevStart = dateRange.previousStartDate || startDate;
        const prevEnd = dateRange.previousEndDate || endDate;
        // A period that ends in the future is measured up to "now".
        const effectiveEnd = endDate > now ? now : endDate;

        const projectMatch: Record<string, unknown> = {
            companyId,
            deletedAt: null,
            isArchived: { $ne: true },
            status: { $ne: ProjectStatus.ARCHIVED },
        };
        if (filterProjectId) projectMatch._id = filterProjectId;

        const completionDateExpr = { $ifNull: ['$actualEndDate', '$updatedAt'] };
        const inRange = (expr: unknown, s: Date, e: Date) => ({ $and: [{ $gte: [expr, s] }, { $lte: [expr, e] }] });
        const hasEndDate = { $eq: [{ $type: '$endDate' }, 'date'] };

        const completedProjectInRange = (s: Date, e: Date) => ({
            $and: [{ $eq: ['$status', ProjectStatus.COMPLETED] }, inRange(completionDateExpr, s, e)],
        });

        const [
            projectAgg,
            taskSnapshotAgg,
            statusAgg,
            periodCompletedTasks,
            prevCompletedTasks,
            periodCreatedTasks,
            prevCreatedTasks,
            periodDueTasks,
            outstandingAtPeriodEnd,
            overdueAtPrevEnd,
            unassignedOpenTasks,
            perAssigneeOpen,
            periodSessions,
            prevSessions,
            periodAttendance,
            prevAttendance,
            activeMembersRaw,
        ] = await Promise.all([
            Project.aggregate([
                { $match: projectMatch },
                {
                    $group: {
                        _id: null,
                        total: { $sum: { $cond: [{ $ne: ['$status', ProjectStatus.CANCELLED] }, 1, 0] } },
                        active: { $sum: { $cond: [{ $eq: ['$status', ProjectStatus.ACTIVE] }, 1, 0] } },
                        completed: { $sum: { $cond: [{ $eq: ['$status', ProjectStatus.COMPLETED] }, 1, 0] } },
                        onHold: { $sum: { $cond: [{ $eq: ['$status', ProjectStatus.ON_HOLD] }, 1, 0] } },
                        delayed: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $in: ['$status', [ProjectStatus.ACTIVE, ProjectStatus.ON_HOLD]] },
                                            hasEndDate,
                                            { $lt: ['$endDate', now] },
                                        ],
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                        periodDue: {
                            $sum: {
                                $cond: [
                                    { $and: [{ $ne: ['$status', ProjectStatus.CANCELLED] }, hasEndDate, inRange('$endDate', startDate, endDate)] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        periodDueCompleted: {
                            $sum: {
                                $cond: [
                                    { $and: [{ $eq: ['$status', ProjectStatus.COMPLETED] }, hasEndDate, inRange('$endDate', startDate, endDate)] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        finishedInPeriod: { $sum: { $cond: [completedProjectInRange(startDate, endDate), 1, 0] } },
                        finishedInPrevPeriod: { $sum: { $cond: [completedProjectInRange(prevStart, prevEnd), 1, 0] } },
                    },
                },
            ]),

            // Task snapshot by category (status sets are resolved ObjectId arrays)
            Task.aggregate([
                { $match: ctx.taskBase },
                {
                    $project: {
                        isCancelled: { $in: [{ $ifNull: ['$statusId', null] }, S.cancelledIds] },
                        isCompletedStatus: { $in: [{ $ifNull: ['$statusId', null] }, S.completedIds] },
                        isInProgressStatus: { $in: [{ $ifNull: ['$statusId', null] }, S.inProgressIds] },
                        hasCompletedDate: { $eq: [{ $type: '$completedDate' }, 'date'] },
                        due: { $ifNull: ['$dueDate', '$deliveryDate'] },
                    },
                },
                {
                    $project: {
                        isCancelled: 1,
                        isInProgressStatus: 1,
                        isCompleted: { $and: [{ $not: ['$isCancelled'] }, { $or: ['$hasCompletedDate', '$isCompletedStatus'] }] },
                        due: 1,
                    },
                },
                {
                    $project: {
                        isCancelled: 1,
                        isCompleted: 1,
                        isOpen: { $and: [{ $not: ['$isCancelled'] }, { $not: ['$isCompleted'] }] },
                        isInProgressStatus: 1,
                        due: 1,
                    },
                },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        completed: { $sum: { $cond: ['$isCompleted', 1, 0] } },
                        cancelled: { $sum: { $cond: ['$isCancelled', 1, 0] } },
                        open: { $sum: { $cond: ['$isOpen', 1, 0] } },
                        inProgress: { $sum: { $cond: [{ $and: ['$isOpen', '$isInProgressStatus'] }, 1, 0] } },
                        overdue: {
                            $sum: {
                                $cond: [
                                    { $and: ['$isOpen', { $eq: [{ $type: '$due' }, 'date'] }, { $lt: ['$due', now] }] },
                                    1,
                                    0,
                                ],
                            },
                        },
                    },
                },
            ]),

            // Status distribution (names resolved in JS)
            Task.aggregate([
                { $match: ctx.taskBase },
                { $group: { _id: '$statusId', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
            ]),

            Task.countDocuments(and(ctx.taskBase, TaskFilter.completedBetween(S, startDate, endDate))),
            Task.countDocuments(and(ctx.taskBase, TaskFilter.completedBetween(S, prevStart, prevEnd))),
            Task.countDocuments({ ...ctx.taskBase, createdAt: { $gte: startDate, $lte: endDate } }),
            Task.countDocuments({ ...ctx.taskBase, createdAt: { $gte: prevStart, $lte: prevEnd } }),
            Task.countDocuments(and(ctx.taskBase, TaskFilter.notCancelled(S), TaskFilter.dueBetween(startDate, endDate))),

            // Work that was due by the period end and still not done at that moment
            Task.countDocuments(
                and(ctx.taskBase, TaskFilter.dueBefore(new Date(effectiveEnd.getTime() + 1)), TaskFilter.notDoneAt(S, effectiveEnd))
            ),
            // Overdue as of the end of the previous period
            Task.countDocuments(and(ctx.taskBase, TaskFilter.dueBefore(prevEnd), TaskFilter.notDoneAt(S, prevEnd))),

            Task.countDocuments(and(ctx.taskBase, TaskFilter.open(S), { assignedToId: null })),

            Task.aggregate([
                { $match: and(ctx.taskBase, TaskFilter.open(S), { assignedToId: { $ne: null } }) },
                {
                    $group: {
                        _id: '$assignedToId',
                        open: { $sum: 1 },
                        overdue: {
                            $sum: {
                                $cond: [
                                    {
                                        $let: {
                                            vars: { due: { $ifNull: ['$dueDate', '$deliveryDate'] } },
                                            in: { $and: [{ $eq: [{ $type: '$$due' }, 'date'] }, { $lt: ['$$due', now] }] },
                                        },
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                    },
                },
            ]),

            fetchTrackedSessions(ctx, startDate, endDate, {}, now),
            fetchTrackedSessions(ctx, prevStart, prevEnd, {}, now),

            Attendance.aggregate([
                { $match: { companyId, 'actual.firstCheckIn': { $gte: startDate, $lte: endDate } } },
                { $group: { _id: null, totalMinutes: { $sum: { $ifNull: ['$actual.workedMinutes', 0] } } } },
            ]),
            Attendance.aggregate([
                { $match: { companyId, 'actual.firstCheckIn': { $gte: prevStart, $lte: prevEnd } } },
                { $group: { _id: null, totalMinutes: { $sum: { $ifNull: ['$actual.workedMinutes', 0] } } } },
            ]),

            CompanyMember.find({
                companyId,
                status: 'ACTIVE',
                memberType: { $in: ['EMPLOYEE', 'MANAGER'] },
            })
                .populate<{ userId: { _id: Types.ObjectId; isActive: boolean; status: string } }>('userId', '_id isActive status')
                .lean(),
        ]);

        // ── Projects ─────────────────────────────────────────────────────────
        const proj = projectAgg[0] || {
            total: 0, active: 0, completed: 0, onHold: 0, delayed: 0,
            periodDue: 0, periodDueCompleted: 0, finishedInPeriod: 0, finishedInPrevPeriod: 0,
        };
        const lifetimeDeliveryRate = pct0(proj.completed, proj.total);
        const periodDeliveryRate = pct(proj.periodDueCompleted, proj.periodDue);
        const deliveryRate = periodDeliveryRate ?? lifetimeDeliveryRate;

        // ── Tasks ────────────────────────────────────────────────────────────
        const t = taskSnapshotAgg[0] || { total: 0, completed: 0, cancelled: 0, open: 0, inProgress: 0, overdue: 0 };
        const pending = Math.max(0, t.open - t.inProgress);

        const statusCounts = statusAgg.map((s) => s.count as number);
        const statusPercents = distributePercentages(statusCounts);
        const statusDistribution = statusAgg.map((s, i) => {
            const info = s._id ? S.nameById.get(String(s._id)) : undefined;
            return {
                status: info?.name || 'No status',
                count: s.count,
                percentage: statusPercents[i],
                color: info?.color || '#6B7280',
            };
        });

        const relevantTasks = periodCompletedTasks + outstandingAtPeriodEnd;
        const periodCompletionRate = pct(periodCompletedTasks, relevantTasks);

        // ── Hours ────────────────────────────────────────────────────────────
        const trackedHours = secondsToHours(periodSessions.reduce((a, s) => a + s.seconds, 0));
        const prevTrackedHours = secondsToHours(prevSessions.reduce((a, s) => a + s.seconds, 0));
        const attendanceHours = round2((periodAttendance[0]?.totalMinutes || 0) / 60);
        const prevAttendanceHours = round2((prevAttendance[0]?.totalMinutes || 0) / 60);

        // ── Workload summary (same thresholds as the workload endpoint) ──────
        const seen = new Set<string>();
        const memberIds: string[] = [];
        for (const m of activeMembersRaw) {
            if (!m.userId || !m.userId.isActive || m.userId.status === 'DEACTIVATED') continue;
            const id = String(m.userId._id);
            if (seen.has(id)) continue;
            seen.add(id);
            memberIds.push(id);
        }
        const loadMap = new Map<string, { open: number; overdue: number }>();
        perAssigneeOpen.forEach((r) => loadMap.set(String(r._id), { open: r.open, overdue: r.overdue }));
        let overloaded = 0;
        let balanced = 0;
        let underCapacity = 0;
        let memberOpenTotal = 0;
        for (const id of memberIds) {
            const l = loadMap.get(id) || { open: 0, overdue: 0 };
            memberOpenTotal += l.open;
            const c = classifyWorkload(l.open, l.overdue);
            if (c === 'overloaded') overloaded++;
            else if (c === 'balanced') balanced++;
            else underCapacity++;
        }

        const cmp = (current: number, previous: number) => ({
            current,
            previous,
            ...DashboardDateRangeService.calculatePercentageChange(current, previous),
        });

        return {
            meta: {
                period: dateRange.period,
                startDate: dateRange.startDateStr,
                endDate: dateRange.endDateStr,
                timezone: dateRange.timezone,
                generatedAt: now.toISOString(),
                scope: 'COMPANY',
                isCompanyWide: true,
            },
            projects: {
                active: proj.active,
                completed: proj.completed,
                total: proj.total,
                onHold: proj.onHold,
                delayed: proj.delayed,
                periodDue: proj.periodDue,
                periodCompleted: proj.periodDueCompleted,
                periodDeliveryRate,
                lifetimeDeliveryRate,
                deliveryRate,
            },
            tasks: {
                total: t.total,
                completed: t.completed,
                open: t.open,
                overdue: t.overdue,
                pending,
                inProgress: t.inProgress,
                cancelled: t.cancelled,
                overduePercentage: pct0(t.overdue, t.open),
                completionRate: pct0(t.completed, t.total - t.cancelled),
                statusDistribution,
            },
            workloadSummary: {
                totalMembers: memberIds.length,
                overloaded,
                balanced,
                underCapacity,
                unassignedTasks: unassignedOpenTasks,
                averageTasksPerMember: memberIds.length > 0 ? round1(memberOpenTotal / memberIds.length) : 0,
            },
            periodMetrics: {
                completedTasks: periodCompletedTasks,
                createdTasks: periodCreatedTasks,
                dueTasks: periodDueTasks,
                relevantTasks,
                completionRate: periodCompletionRate,
                trackedHours,
                attendanceHours,
            },
            comparisons: {
                completedTasks: cmp(periodCompletedTasks, prevCompletedTasks),
                createdTasks: cmp(periodCreatedTasks, prevCreatedTasks),
                trackedHours: cmp(trackedHours, prevTrackedHours),
                attendanceHours: cmp(attendanceHours, prevAttendanceHours),
                projectsCompleted: cmp(proj.finishedInPeriod, proj.finishedInPrevPeriod),
                overdueTasks: cmp(t.overdue, overdueAtPrevEnd),
            },
        };
    }
}
