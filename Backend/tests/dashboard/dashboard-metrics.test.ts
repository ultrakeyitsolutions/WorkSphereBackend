import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';
import { DashboardDateRangeService } from '../../src/modules/dashboard/services/dashboard-date-range.service';
import { ProjectHealthService } from '../../src/modules/dashboard/services/project-health.service';
import * as metrics from '../../src/modules/dashboard/utils/dashboard-metrics';
import {
    buildTimeBuckets,
    classifyStatusName,
    classifyWorkload,
    distributePercentages,
    isTaskCompleted,
    isTaskOpen,
    pct,
    pickInterval,
    taskCompletedAt,
    taskDueAt,
    daysOverdue,
    TaskStatusSets,
} from '../../src/modules/dashboard/utils/dashboard-metrics';
import { CompanyOverviewAnalytics } from '../../src/modules/dashboard/analytics/company-overview.analytics';
import { DeliveryTrendsAnalytics } from '../../src/modules/dashboard/analytics/delivery-trends.analytics';
import { Project } from '../../src/modules/companyadmin/projects/project.model';
import { Task } from '../../src/modules/tasks/task.model';
import { Attendance } from '../../src/modules/attendance/attendance.model';
import { CompanyMember } from '../../src/modules/companyadmin/invitations/company-member.model';

const id = () => new Types.ObjectId();

const makeSets = () => {
    const completed = id();
    const cancelled = id();
    const inProgress = id();
    const review = id();
    const sets: TaskStatusSets = {
        completedIds: [completed],
        cancelledIds: [cancelled],
        closedIds: [completed, cancelled],
        inProgressIds: [inProgress],
        reviewIds: [review],
        blockedIds: [],
        nameById: new Map(),
    };
    return { sets, completed, cancelled, inProgress, review };
};

/** Chainable query stub: every builder method returns itself; awaiting resolves `value`. */
const chain = (value: unknown) => {
    const q: any = {};
    for (const m of ['select', 'sort', 'limit', 'populate', 'lean', 'skip']) q[m] = () => q;
    q.then = (res: any, rej: any) => Promise.resolve(value).then(res, rej);
    return q;
};

describe('Dashboard metric definitions', () => {
    it('classifies status names', () => {
        expect(classifyStatusName('Completed').isCompleted).toBe(true);
        expect(classifyStatusName('Done').isCompleted).toBe(true);
        expect(classifyStatusName('Closed').isCompleted).toBe(true);
        expect(classifyStatusName('Cancelled').isCancelled).toBe(true);
        expect(classifyStatusName('Cancelled').isCompleted).toBe(false);
        expect(classifyStatusName('Archive').isCancelled).toBe(true);
        expect(classifyStatusName('In Progress').isInProgress).toBe(true);
        expect(classifyStatusName('New').isCompleted).toBe(false);
        expect(classifyStatusName('Incomplete').isCompleted).toBe(false);
    });

    it('treats a task as completed by status even without completedDate, and dates it by updatedAt', () => {
        const { sets, completed } = makeSets();
        const updatedAt = new Date('2026-05-02T10:00:00Z');
        const t = { statusId: completed, completedDate: null, updatedAt };
        expect(isTaskCompleted(t, sets)).toBe(true);
        expect(isTaskOpen(t, sets)).toBe(false);
        expect(taskCompletedAt(t, sets)?.toISOString()).toBe(updatedAt.toISOString());
    });

    it('never counts a cancelled task as completed or open', () => {
        const { sets, cancelled } = makeSets();
        const t = { statusId: cancelled, completedDate: new Date() };
        expect(isTaskCompleted(t, sets)).toBe(false);
        expect(isTaskOpen(t, sets)).toBe(false);
    });

    it('uses deliveryDate when dueDate is missing', () => {
        const d = new Date('2026-05-05T00:00:00Z');
        expect(taskDueAt({ dueDate: null, deliveryDate: d })?.toISOString()).toBe(d.toISOString());
        expect(taskDueAt({})).toBeNull();
    });

    it('computes percentages safely', () => {
        expect(pct(1, 3)).toBe(33.3);
        expect(pct(5, 0)).toBeNull();
        expect(distributePercentages([1, 1, 1])).toEqual([34, 33, 33]);
        expect(distributePercentages([0, 0])).toEqual([0, 0]);
        expect(distributePercentages([2, 3, 5, 7]).reduce((a, b) => a + b, 0)).toBe(100);
    });

    it('classifies workload with no gaps', () => {
        expect(classifyWorkload(0, 0)).toBe('under_capacity');
        expect(classifyWorkload(2, 0)).toBe('under_capacity');
        expect(classifyWorkload(3, 0)).toBe('balanced');
        // previously fell through to "under_capacity"
        expect(classifyWorkload(5, 2)).toBe('balanced');
        expect(classifyWorkload(10, 3)).toBe('balanced');
        expect(classifyWorkload(11, 0)).toBe('overloaded');
        expect(classifyWorkload(4, 4)).toBe('overloaded');
    });

    it('computes days overdue', () => {
        const now = new Date('2026-05-10T12:00:00Z');
        expect(daysOverdue(new Date('2026-05-08T12:00:00Z'), now)).toBe(2);
        expect(daysOverdue(new Date('2026-05-10T11:00:00Z'), now)).toBe(1);
        expect(daysOverdue(new Date('2026-05-11T00:00:00Z'), now)).toBe(0);
        expect(daysOverdue(null, now)).toBe(0);
    });
});

describe('Date ranges and buckets', () => {
    it('resolves periods that previously fell back to "today"', () => {
        expect(DashboardDateRangeService.resolve({ period: 'last_3_months' } as any).days).toHaveLength(90);
        expect(DashboardDateRangeService.resolve({ period: 'last_90_days' } as any).days).toHaveLength(90);
        const week = DashboardDateRangeService.resolve({ period: 'this_week' } as any);
        expect(week.days.length).toBeGreaterThanOrEqual(1);
        expect(week.days.length).toBeLessThanOrEqual(7);
        const year = DashboardDateRangeService.resolve({ period: 'this_year' } as any);
        expect(year.startDateStr.endsWith('-01-01')).toBe(true);
        const lastYear = DashboardDateRangeService.resolve({ period: 'last_year' } as any);
        expect(lastYear.days.length).toBeGreaterThanOrEqual(365);
    });

    it('builds day buckets at local midnight of the company timezone', () => {
        const range = DashboardDateRangeService.resolve(
            { period: 'custom', startDate: '2026-09-01', endDate: '2026-09-03', timezone: 'Asia/Kolkata' } as any
        );
        const buckets = buildTimeBuckets(range, 'day');
        expect(buckets.map((b) => b.date)).toEqual(['2026-09-01', '2026-09-02', '2026-09-03']);
        // IST midnight = 18:30 UTC the previous day
        expect(buckets[0].periodStart).toBe('2026-08-31T18:30:00.000Z');
        expect(buckets[2].periodEnd).toBe('2026-09-03T18:29:59.999Z');
    });

    it('builds week and month buckets clipped to the range', () => {
        const range = DashboardDateRangeService.resolve(
            { period: 'custom', startDate: '2026-01-20', endDate: '2026-03-05', timezone: 'UTC' } as any
        );
        const weeks = buildTimeBuckets(range, 'week');
        expect(weeks[0].periodStart).toBe('2026-01-20T00:00:00.000Z');
        expect(weeks[weeks.length - 1].periodEnd).toBe('2026-03-05T23:59:59.999Z');
        const months = buildTimeBuckets(range, 'month');
        expect(months.map((m) => m.date)).toEqual(['2026-01', '2026-02', '2026-03']);
        expect(months[0].periodStart).toBe('2026-01-20T00:00:00.000Z');
        expect(pickInterval(7)).toBe('day');
        expect(pickInterval(30)).toBe('week');
        expect(pickInterval(180)).toBe('month');
    });
});

describe('Project health', () => {
    it('never reports a completed project as delayed', () => {
        const health = ProjectHealthService.evaluate(
            {
                projectId: 'p',
                projectName: 'Done project',
                endDate: new Date('2020-01-01'),
                totalTasks: 10,
                completedTasks: 5,
                overdueTasks: 9,
                progressPercentage: 50,
                isCompleted: true,
            },
            new Date()
        );
        expect(health.status).toBe('on_track');
    });

    it('does not mark a project without an end date as delayed', () => {
        const health = ProjectHealthService.evaluate(
            { projectId: 'p', projectName: 'Open', endDate: null, totalTasks: 4, completedTasks: 1, overdueTasks: 0, progressPercentage: 25 },
            new Date()
        );
        expect(health.status).toBe('on_track');
    });
});

describe('Company overview calculations', () => {
    const companyId = id();
    beforeEach(() => vi.restoreAllMocks());

    it('derives rates from consistent numerators and denominators', async () => {
        const { sets } = makeSets();
        vi.spyOn(metrics, 'buildTaskContext').mockResolvedValue({
            companyId,
            statuses: sets,
            projectIds: [],
            taskBase: { companyId },
        });
        vi.spyOn(metrics, 'fetchTrackedSessions')
            .mockResolvedValueOnce([{ userId: id(), startedAt: new Date(), seconds: 72000 }]) // 20h
            .mockResolvedValueOnce([{ userId: id(), startedAt: new Date(), seconds: 36000 }]); // 10h

        vi.spyOn(Project, 'aggregate').mockResolvedValue([
            {
                total: 10, active: 5, completed: 4, onHold: 1, delayed: 2,
                periodDue: 3, periodDueCompleted: 2, finishedInPeriod: 2, finishedInPrevPeriod: 1,
            },
        ] as any);
        vi.spyOn(Task, 'aggregate')
            .mockResolvedValueOnce([{ total: 50, completed: 30, cancelled: 5, open: 15, inProgress: 6, overdue: 3 }] as any)
            .mockResolvedValueOnce([{ _id: null, count: 50 }] as any) // status distribution
            .mockResolvedValueOnce([] as any); // per-assignee open
        // Order matches the Promise.all in getOverview
        vi.spyOn(Task, 'countDocuments')
            .mockResolvedValueOnce(12 as any) // period completed
            .mockResolvedValueOnce(8 as any) // prev completed
            .mockResolvedValueOnce(20 as any) // period created
            .mockResolvedValueOnce(10 as any) // prev created
            .mockResolvedValueOnce(14 as any) // period due
            .mockResolvedValueOnce(4 as any) // outstanding at period end
            .mockResolvedValueOnce(6 as any) // overdue at prev end
            .mockResolvedValueOnce(2 as any); // unassigned open
        vi.spyOn(Attendance, 'aggregate').mockResolvedValue([{ totalMinutes: 1200 }] as any);
        vi.spyOn(CompanyMember, 'find').mockReturnValue(chain([]) as any);

        const range = DashboardDateRangeService.resolve({ period: 'last_7_days' });
        const r = await CompanyOverviewAnalytics.getOverview(companyId, range);

        expect(r.projects.periodDeliveryRate).toBe(66.7); // 2 of 3 due projects completed
        expect(r.projects.deliveryRate).toBe(66.7);
        expect(r.projects.lifetimeDeliveryRate).toBe(40); // 4 / 10
        expect(r.tasks.open).toBe(15);
        expect(r.tasks.pending).toBe(9); // 15 open − 6 in progress
        expect(r.tasks.overduePercentage).toBe(20); // 3 / 15
        expect(r.tasks.completionRate).toBe(66.7); // 30 / (50 − 5)
        expect(r.periodMetrics.relevantTasks).toBe(16); // 12 done + 4 outstanding
        expect(r.periodMetrics.completionRate).toBe(75); // 12 / 16
        expect(r.periodMetrics.trackedHours).toBe(20);
        expect(r.periodMetrics.attendanceHours).toBe(20);
        expect(r.comparisons.completedTasks.percentageChange).toBe(50); // 12 vs 8
        expect(r.comparisons.trackedHours.percentageChange).toBe(100); // 20h vs 10h
        expect(r.comparisons.overdueTasks?.percentageChange).toBe(-50); // 3 vs 6
        expect(r.tasks.statusDistribution?.[0].percentage).toBe(100);
    });
});

describe('Delivery trends', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('keeps completion rate between 0 and 100 and counts status-completed tasks', async () => {
        const companyId = id();
        const { sets, completed } = makeSets();
        vi.spyOn(metrics, 'buildTaskContext').mockResolvedValue({ companyId, statuses: sets, projectIds: [], taskBase: { companyId } });
        vi.spyOn(metrics, 'fetchTrackedSessions').mockResolvedValue([]);

        const range = DashboardDateRangeService.resolve(
            { period: 'custom', startDate: '2026-09-01', endDate: '2026-09-03', timezone: 'UTC' } as any
        );
        const planned = [
            { _id: 't1', dueDate: new Date('2026-09-01T10:00:00Z'), completedDate: new Date('2026-08-30T10:00:00Z') },
            { _id: 't2', dueDate: new Date('2026-09-02T10:00:00Z'), statusId: completed, updatedAt: new Date('2026-09-02T12:00:00Z') },
            { _id: 't3', dueDate: new Date('2026-09-02T11:00:00Z') },
        ];
        const done = [
            { _id: 't2', statusId: completed, updatedAt: new Date('2026-09-02T12:00:00Z') },
            { _id: 't4', completedDate: new Date('2026-09-03T09:00:00Z') },
        ];
        vi.spyOn(Task, 'find').mockReturnValueOnce(chain(planned) as any).mockReturnValueOnce(chain(done) as any);
        vi.spyOn(Project, 'find').mockReturnValue(chain([]) as any);

        const r = await DeliveryTrendsAnalytics.getTrends(companyId, range, 'day');

        expect(r.buckets).toHaveLength(3);
        expect(r.buckets[0]).toMatchObject({ plannedTasks: 1, plannedCompleted: 1, completedTasks: 0, completionRate: 100 });
        expect(r.buckets[1]).toMatchObject({ plannedTasks: 2, plannedCompleted: 1, completedTasks: 1, completionRate: 50 });
        // Day 3: one task finished but nothing was due → rate is null, not 100%
        expect(r.buckets[2]).toMatchObject({ plannedTasks: 0, completedTasks: 1, completionRate: null });
        expect(r.summary.overallCompletionRate).toBe(66.7); // 2 of 3 due tasks done
    });
});
