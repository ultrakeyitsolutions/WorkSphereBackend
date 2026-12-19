import { Types } from 'mongoose';
import { Task } from '../../tasks/task.model';
import { Project } from '../../companyadmin/projects/project.model';
import { LeaveRequest } from '../../attendance/leave.model';
import { LeaveStatus } from '../../attendance/attendance.types';
import { TimesheetApproval } from '../../timesheet/timesheet-approval.model';
import { TimesheetApprovalStatus } from '../../timesheet/timesheet.types';
import { Release } from '../../releases/release.model';
import { ReleaseStatus } from '../../releases/release.types';
import { ProjectHealthService } from '../services/project-health.service';
import { DashboardDateRangeService } from '../services/dashboard-date-range.service';
import {
    ResolvedDateRange,
    CompanyAttentionData,
    AttentionTaskItem,
    AttentionProjectItem,
    AttentionLeaveItem,
    AttentionTimesheetItem,
    AttentionTrendBucket,
} from '../dashboard.types';
import {
    and,
    buildTaskContext,
    buildTimeBuckets,
    daysOverdue,
    inBucket,
    isTaskCancelled,
    liveProjectMatch,
    MS_PER_DAY,
    pct0,
    pickInterval,
    TaskFilter,
    taskCompletedAt,
    taskDueAt,
} from '../utils/dashboard-metrics';

/**
 * "Needs attention" feed. Counts are live snapshots (right now):
 *   overdueTasks       = open tasks past due
 *   upcomingDeadlines  = open tasks due in the next 3 days
 *   atRiskProjects     = active projects evaluated at_risk or delayed
 *   tasksInReview / blockedTasks = open tasks in a review / blocked status
 *   overdueMilestones  = unreleased releases past their target date
 *   pendingLeaves / pendingTimesheets = awaiting approval
 *   summary.totalAttention = sum of overdue + upcoming + at-risk + pending leaves + pending timesheets
 *
 * Trend buckets (period, company timezone):
 *   overdue   = tasks that were overdue at the end of the bucket (or now, for the current bucket)
 *   deadlines = tasks due inside the bucket
 *   pending   = leave requests + timesheets submitted inside the bucket
 *   percentageChange = last bucket total vs first bucket total
 */
const UPCOMING_WINDOW_DAYS = 3;

export class AttentionAnalytics {
    public static async getAttentionItems(
        companyId: Types.ObjectId,
        limit = 10,
        dateRange?: ResolvedDateRange,
        requestedInterval?: 'day' | 'week' | 'month',
        now = new Date()
    ): Promise<CompanyAttentionData> {
        const cappedLimit = Math.min(Math.max(limit, 1), 30);
        const range = dateRange || DashboardDateRangeService.resolve({ period: 'last_7_days' });
        const interval = pickInterval(range.days.length, requestedInterval);
        const timeBuckets = buildTimeBuckets(range, interval);
        const upcomingEnd = new Date(now.getTime() + UPCOMING_WINDOW_DAYS * MS_PER_DAY);

        const ctx = await buildTaskContext(companyId);
        const S = ctx.statuses;

        const openMatch = and(ctx.taskBase, TaskFilter.open(S));
        const overdueMatch = and(openMatch, TaskFilter.dueBefore(now));
        const upcomingMatch = and(openMatch, {
            $or: [
                { dueDate: { $gte: now, $lte: upcomingEnd } },
                { dueDate: null, deliveryDate: { $gte: now, $lte: upcomingEnd } },
            ],
        });
        const reviewMatch = and(openMatch, { statusId: { $in: S.reviewIds } });
        const blockedMatch = and(openMatch, { statusId: { $in: S.blockedIds } });
        const milestoneMatch = {
            companyId,
            projectId: { $in: ctx.projectIds },
            status: { $nin: [ReleaseStatus.RELEASED, ReleaseStatus.CANCELLED] },
            targetDate: { $lt: now },
        };

        const populateTask = <T>(q: T) =>
            (q as any)
                .populate('projectId', 'name')
                .populate('assignedToId', 'name')
                .populate('statusId', 'name')
                .lean();

        const [
            overdueCount, upcomingCount, reviewCount, blockedCount, overdueMilestoneCount,
            overdueDocs, upcomingDocs, reviewDocs, blockedDocs, milestoneDocs,
            projects,
            pendingLeaveCount, pendingLeaveDocs, pendingTimesheetCount, pendingTimesheetDocs,
            trendTasks, trendLeaves, trendTimesheets,
        ] = await Promise.all([
            Task.countDocuments(overdueMatch),
            Task.countDocuments(upcomingMatch),
            Task.countDocuments(reviewMatch),
            Task.countDocuments(blockedMatch),
            Release.countDocuments(milestoneMatch),

            populateTask(Task.find(overdueMatch).sort({ dueDate: 1, deliveryDate: 1 }).limit(cappedLimit)),
            populateTask(Task.find(upcomingMatch).sort({ dueDate: 1, deliveryDate: 1 }).limit(cappedLimit)),
            populateTask(Task.find(reviewMatch).sort({ updatedAt: -1 }).limit(cappedLimit)),
            populateTask(Task.find(blockedMatch).sort({ updatedAt: -1 }).limit(cappedLimit)),
            Release.find(milestoneMatch).sort({ targetDate: 1 }).limit(cappedLimit).populate('projectId', 'name').lean(),

            Project.find(liveProjectMatch(companyId)).select('_id name status endDate').lean(),

            LeaveRequest.countDocuments({ companyId, status: LeaveStatus.PENDING }),
            LeaveRequest.find({ companyId, status: LeaveStatus.PENDING })
                .sort({ startDate: 1 })
                .limit(cappedLimit)
                .populate('employeeId', 'name')
                .lean(),
            TimesheetApproval.countDocuments({ companyId, status: TimesheetApprovalStatus.SUBMITTED }),
            TimesheetApproval.find({ companyId, status: TimesheetApprovalStatus.SUBMITTED })
                .sort({ periodEnd: 1 })
                .limit(cappedLimit)
                .populate('userId', 'name')
                .lean(),

            // Tasks that could have been overdue or due at any point in the range
            Task.find(
                and(ctx.taskBase, TaskFilter.notCancelled(S), TaskFilter.dueBefore(new Date(range.endDate.getTime() + 1)), {
                    $or: [
                        TaskFilter.open(S),
                        { completedDate: { $gte: range.startDate } },
                        { completedDate: null, updatedAt: { $gte: range.startDate } },
                    ],
                })
            )
                .select('_id dueDate deliveryDate completedDate statusId updatedAt createdAt')
                .lean(),
            LeaveRequest.find({ companyId, appliedAt: { $gte: range.startDate, $lte: range.endDate } }).select('appliedAt').lean(),
            TimesheetApproval.find({ companyId, submittedAt: { $gte: range.startDate, $lte: range.endDate } })
                .select('submittedAt')
                .lean(),
        ]);

        const toTaskItem = (t: any, fallbackStatus: string): AttentionTaskItem => {
            const due = taskDueAt(t);
            const late = daysOverdue(due, now);
            return {
                id: String(t._id),
                title: t.title,
                taskNumber: t.taskNumber,
                projectId: String(t.projectId?._id || t.projectId || ''),
                projectName: t.projectId?.name || 'Project',
                assignedTo: t.assignedToId ? { id: String(t.assignedToId._id), name: t.assignedToId.name } : null,
                dueDate: due ? due.toISOString() : null,
                ...(late > 0 ? { daysOverdue: late } : {}),
                priority: t.priority || 'MEDIUM',
                status: t.statusId?.name || fallbackStatus,
            };
        };

        // ── At-risk projects (same rules as the project health widget) ───────
        const projectStats = projects.length
            ? await Task.aggregate([
                  { $match: { ...ctx.taskBase, statusId: { $nin: S.cancelledIds } } },
                  {
                      $project: {
                          projectId: 1,
                          isCompleted: {
                              $or: [
                                  { $eq: [{ $type: '$completedDate' }, 'date'] },
                                  { $in: [{ $ifNull: ['$statusId', null] }, S.completedIds] },
                              ],
                          },
                          due: { $ifNull: ['$dueDate', '$deliveryDate'] },
                      },
                  },
                  {
                      $group: {
                          _id: '$projectId',
                          total: { $sum: 1 },
                          completed: { $sum: { $cond: ['$isCompleted', 1, 0] } },
                          overdue: {
                              $sum: {
                                  $cond: [
                                      { $and: [{ $not: ['$isCompleted'] }, { $eq: [{ $type: '$due' }, 'date'] }, { $lt: ['$due', now] }] },
                                      1,
                                      0,
                                  ],
                              },
                          },
                      },
                  },
              ])
            : [];
        const statsMap = new Map<string, { total: number; completed: number; overdue: number }>();
        projectStats.forEach((s) => statsMap.set(String(s._id), s));

        const atRisk: AttentionProjectItem[] = [];
        for (const p of projects) {
            if (p.status === 'Completed') continue;
            const st = statsMap.get(String(p._id)) || { total: 0, completed: 0, overdue: 0 };
            const progress = pct0(st.completed, st.total);
            const health = ProjectHealthService.evaluate(
                {
                    projectId: String(p._id),
                    projectName: p.name,
                    endDate: p.endDate || null,
                    totalTasks: st.total,
                    completedTasks: st.completed,
                    overdueTasks: st.overdue,
                    progressPercentage: progress,
                },
                now
            );
            if (health.status === 'delayed' || health.status === 'at_risk') {
                atRisk.push({
                    id: String(p._id),
                    name: p.name,
                    healthStatus: health.status,
                    progressPercentage: progress,
                    endDate: p.endDate ? new Date(p.endDate).toISOString() : null,
                    reasons: health.reasons,
                });
            }
        }
        // Delayed first, then earliest deadline; projects without an end date last.
        atRisk.sort((a, b) => {
            if (a.healthStatus !== b.healthStatus) return a.healthStatus === 'delayed' ? -1 : 1;
            const ta = a.endDate ? Date.parse(a.endDate) : Infinity;
            const tb = b.endDate ? Date.parse(b.endDate) : Infinity;
            return ta - tb;
        });

        // ── Trend buckets ────────────────────────────────────────────────────
        const trends: AttentionTrendBucket[] = timeBuckets.map((b) => {
            const snapshotAt = Math.min(b.endMs, now.getTime());
            const overdue = trendTasks.filter((t: any) => {
                if (isTaskCancelled(t, S)) return false;
                const due = taskDueAt(t);
                if (!due || due.getTime() >= snapshotAt) return false;
                if (t.createdAt && new Date(t.createdAt).getTime() > snapshotAt) return false;
                const done = taskCompletedAt(t, S);
                return !done || done.getTime() > snapshotAt;
            }).length;
            const deadlines = trendTasks.filter((t: any) => inBucket(taskDueAt(t), b)).length;
            const pending =
                trendLeaves.filter((l: any) => inBucket(l.appliedAt ? new Date(l.appliedAt) : null, b)).length +
                trendTimesheets.filter((x: any) => inBucket(x.submittedAt ? new Date(x.submittedAt) : null, b)).length;
            return {
                date: b.date,
                label: b.label,
                periodStart: b.periodStart,
                periodEnd: b.periodEnd,
                overdue,
                deadlines,
                pending,
                total: overdue + deadlines + pending,
            };
        });

        const first = trends[0]?.total ?? 0;
        const last = trends[trends.length - 1]?.total ?? 0;
        const change = DashboardDateRangeService.calculatePercentageChange(last, first);

        const pendingLeaves: AttentionLeaveItem[] = pendingLeaveDocs.map((l: any) => ({
            id: String(l._id),
            employeeId: String(l.employeeId?._id || l.employeeId),
            employeeName: l.employeeId?.name || 'Employee',
            leaveType: l.leaveType,
            startDate: l.startDate,
            endDate: l.endDate,
            totalDays: l.totalDays,
            reason: l.reason,
            appliedAt: l.appliedAt ? new Date(l.appliedAt).toISOString() : new Date(l.createdAt || now).toISOString(),
        }));

        const pendingTimesheets: AttentionTimesheetItem[] = pendingTimesheetDocs.map((t: any) => ({
            id: String(t._id),
            userId: String(t.userId?._id || t.userId),
            userName: t.userId?.name || 'Employee',
            periodStart: new Date(t.periodStart).toISOString(),
            periodEnd: new Date(t.periodEnd).toISOString(),
            submittedAt: t.submittedAt ? new Date(t.submittedAt).toISOString() : undefined,
        }));

        const overdueMilestones = milestoneDocs.map((m: any) => {
            const target = new Date(m.targetDate);
            return {
                id: String(m._id),
                name: m.name,
                version: m.version,
                projectId: String(m.projectId?._id || m.projectId || ''),
                projectName: m.projectId?.name || 'Project',
                targetDate: target.toISOString(),
                daysOverdue: daysOverdue(target, now),
                status: m.status,
            };
        });

        return {
            meta: {
                generatedAt: now.toISOString(),
                timezone: range.timezone,
                period: range.period,
                startDate: range.startDateStr,
                endDate: range.endDateStr,
                interval,
            },
            counts: {
                overdueTasks: overdueCount,
                upcomingDeadlines: upcomingCount,
                atRiskProjects: atRisk.length,
                pendingLeaves: pendingLeaveCount,
                pendingTimesheets: pendingTimesheetCount,
                tasksInReview: reviewCount,
                blockedTasks: blockedCount,
                overdueMilestones: overdueMilestoneCount,
            },
            summary: {
                totalAttention: overdueCount + upcomingCount + atRisk.length + pendingLeaveCount + pendingTimesheetCount,
                percentageChange: change.percentageChange,
            },
            trends,
            overdueTasks: overdueDocs.map((t: any) => toTaskItem(t, 'Open')),
            upcomingDeadlines: upcomingDocs.map((t: any) => toTaskItem(t, 'Open')),
            tasksInReview: reviewDocs.map((t: any) => toTaskItem(t, 'In Review')),
            blockedTasks: blockedDocs.map((t: any) => toTaskItem(t, 'Blocked')),
            overdueMilestones,
            atRiskProjects: atRisk.slice(0, cappedLimit),
            pendingLeaves,
            pendingTimesheets,
        };
    }
}
