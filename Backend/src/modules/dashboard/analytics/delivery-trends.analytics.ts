import { Types } from 'mongoose';
import { Task } from '../../tasks/task.model';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { ResolvedDateRange, CompanyDeliveryTrendsData, DeliveryTrendBucket } from '../dashboard.types';
import {
    and,
    buildTaskContext,
    buildTimeBuckets,
    fetchTrackedSessions,
    inBucket,
    isTaskCompleted,
    pct,
    pickInterval,
    secondsToHours,
    TaskFilter,
    taskCompletedAt,
    taskDueAt,
} from '../utils/dashboard-metrics';

/**
 * Delivery momentum chart.
 *
 * Per bucket (day / week / month in the company timezone):
 *   plannedTasks     = tasks whose due date falls in the bucket (cancelled excluded)
 *   plannedCompleted = of those, how many are completed (at any time)
 *   completedTasks   = tasks actually completed during the bucket (throughput)
 *   completionRate   = plannedCompleted / plannedTasks × 100, always 0–100; null when nothing was due
 *   trackedHours     = time-tracking sessions started in the bucket
 *   projectsPlanned / projectsCompleted = projects due / finished in the bucket
 *
 * Interval auto-selects: ≤14 days → day, ≤92 days → week, otherwise month.
 */
export class DeliveryTrendsAnalytics {
    public static async getTrends(
        companyId: Types.ObjectId,
        dateRange: ResolvedDateRange,
        requestedInterval?: 'hour' | 'day' | 'week' | 'month',
        filterProjectId?: Types.ObjectId,
        now = new Date()
    ): Promise<CompanyDeliveryTrendsData> {
        const interval = pickInterval(dateRange.days.length, requestedInterval);
        const timeBuckets = buildTimeBuckets(dateRange, interval);
        const ctx = await buildTaskContext(companyId, filterProjectId);
        const S = ctx.statuses;
        const { startDate, endDate } = dateRange;

        const projectMatch: Record<string, unknown> = {
            companyId,
            deletedAt: null,
            isArchived: { $ne: true },
            status: { $nin: [ProjectStatus.ARCHIVED, ProjectStatus.CANCELLED] },
        };
        if (filterProjectId) projectMatch._id = filterProjectId;

        const [plannedDocs, completedDocs, sessions, projectsDue, projectsDone] = await Promise.all([
            Task.find(and(ctx.taskBase, TaskFilter.notCancelled(S), TaskFilter.dueBetween(startDate, endDate)))
                .select('_id dueDate deliveryDate completedDate statusId updatedAt')
                .lean(),
            Task.find(and(ctx.taskBase, TaskFilter.completedBetween(S, startDate, endDate)))
                .select('_id completedDate statusId updatedAt')
                .lean(),
            fetchTrackedSessions(ctx, startDate, endDate, {}, now),
            Project.find({ ...projectMatch, endDate: { $gte: startDate, $lte: endDate } })
                .select('_id endDate')
                .lean(),
            Project.find({
                ...projectMatch,
                status: ProjectStatus.COMPLETED,
                $or: [
                    { actualEndDate: { $gte: startDate, $lte: endDate } },
                    { actualEndDate: null, updatedAt: { $gte: startDate, $lte: endDate } },
                ],
            })
                .select('_id actualEndDate updatedAt')
                .lean(),
        ]);

        const buckets: DeliveryTrendBucket[] = timeBuckets.map((b) => {
            const planned = plannedDocs.filter((t) => inBucket(taskDueAt(t), b));
            const plannedCompleted = planned.filter((t) => isTaskCompleted(t, S)).length;
            const completedTasks = completedDocs.filter((t) => inBucket(taskCompletedAt(t, S), b)).length;
            const seconds = sessions.filter((s) => inBucket(s.startedAt, b)).reduce((a, s) => a + s.seconds, 0);

            return {
                date: b.date,
                label: b.label,
                periodStart: b.periodStart,
                periodEnd: b.periodEnd,
                plannedTasks: planned.length,
                plannedCompleted,
                completedTasks,
                completionRate: pct(plannedCompleted, planned.length),
                trackedHours: secondsToHours(seconds),
                projectsPlanned: projectsDue.filter((p) => inBucket(p.endDate ? new Date(p.endDate) : null, b)).length,
                projectsCompleted: projectsDone.filter((p) => {
                    const d = p.actualEndDate || (p as { updatedAt?: Date }).updatedAt;
                    return inBucket(d ? new Date(d) : null, b);
                }).length,
            };
        });

        const totalPlanned = buckets.reduce((a, b) => a + b.plannedTasks, 0);
        const totalPlannedCompleted = buckets.reduce((a, b) => a + (b.plannedCompleted || 0), 0);
        const totalCompleted = buckets.reduce((a, b) => a + b.completedTasks, 0);

        return {
            meta: {
                period: dateRange.period,
                startDate: dateRange.startDateStr,
                endDate: dateRange.endDateStr,
                timezone: dateRange.timezone,
                generatedAt: now.toISOString(),
                scope: 'COMPANY',
                isCompanyWide: true,
                interval,
            },
            summary: {
                totalPlanned,
                totalPlannedCompleted,
                totalCompleted,
                overallCompletionRate: pct(totalPlannedCompleted, totalPlanned),
            },
            buckets,
        };
    }
}
