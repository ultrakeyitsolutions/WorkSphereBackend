import { Types } from 'mongoose';
import { Task } from '../../tasks/task.model';
import { ResolvedDateRange, MemberWorkTrendsData, MemberTrendBucket } from '../dashboard.types';
import {
    and,
    buildTaskContext,
    buildTimeBuckets,
    fetchTrackedSessions,
    inBucket,
    round2,
    secondsToHours,
    TaskFilter,
    taskCompletedAt,
} from '../utils/dashboard-metrics';

/**
 * Member work trends chart (self only), bucketed in the member's / company's timezone.
 *   tasksCompleted = their tasks completed in the bucket
 *   tasksAssigned  = their tasks created in the bucket
 *   trackedHours   = their tracking sessions started in the bucket (incl. running timer)
 * Interval: ≤14 days → day, otherwise week.
 */
export class MemberTrendsAnalytics {
    public static async getTrends(
        companyId: Types.ObjectId,
        userId: Types.ObjectId,
        dateRange: ResolvedDateRange,
        requestedInterval?: 'day' | 'week',
        now = new Date()
    ): Promise<MemberWorkTrendsData> {
        const interval: 'day' | 'week' = requestedInterval || (dateRange.days.length > 14 ? 'week' : 'day');
        const timeBuckets = buildTimeBuckets(dateRange, interval);
        const ctx = await buildTaskContext(companyId);
        const S = ctx.statuses;
        const mine = { ...ctx.taskBase, assignedToId: userId };

        const [completedDocs, createdDocs, sessions] = await Promise.all([
            Task.find(and(mine, TaskFilter.completedBetween(S, dateRange.startDate, dateRange.endDate)))
                .select('_id completedDate statusId updatedAt')
                .lean(),
            Task.find({ ...mine, createdAt: { $gte: dateRange.startDate, $lte: dateRange.endDate } })
                .select('_id createdAt')
                .lean(),
            fetchTrackedSessions(ctx, dateRange.startDate, dateRange.endDate, { userId }, now),
        ]);

        const buckets: (MemberTrendBucket & { periodStart: string; periodEnd: string })[] = timeBuckets.map((b) => ({
            date: b.date,
            label: b.label,
            periodStart: b.periodStart,
            periodEnd: b.periodEnd,
            tasksCompleted: completedDocs.filter((t) => inBucket(taskCompletedAt(t, S), b)).length,
            tasksAssigned: createdDocs.filter((t) => inBucket(t.createdAt ? new Date(t.createdAt) : null, b)).length,
            trackedHours: secondsToHours(sessions.filter((s) => inBucket(s.startedAt, b)).reduce((a, s) => a + s.seconds, 0)),
        }));

        return {
            meta: {
                period: dateRange.period,
                startDate: dateRange.startDateStr,
                endDate: dateRange.endDateStr,
                timezone: dateRange.timezone,
                generatedAt: now.toISOString(),
                scope: 'SELF',
                isCompanyWide: false,
                interval,
            },
            summary: {
                totalTasksCompleted: buckets.reduce((a, b) => a + b.tasksCompleted, 0),
                totalTrackedHours: round2(buckets.reduce((a, b) => a + b.trackedHours, 0)),
            },
            buckets,
        };
    }
}
