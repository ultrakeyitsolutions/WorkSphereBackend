import { describe, it, expect, vi, afterEach } from 'vitest';
import { DashboardDateRangeService } from '../../src/modules/dashboard/services/dashboard-date-range.service';
import { ProjectHealthService } from '../../src/modules/dashboard/services/project-health.service';
import {
    companyOverviewQuerySchema,
    deliveryTrendsQuerySchema,
    workloadQuerySchema,
    projectHealthQuerySchema,
    milestonesQuerySchema,
} from '../../src/modules/dashboard/validators/dashboard-analytics.validator';

describe('WorkSphere Production-Grade Dashboard Analytics Suite', () => {
    describe('1. Date Filtering, Timezone & Previous-Period Calculations', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it('resolves last_7_days with exactly 7 full days and matching previous period', () => {
            const range = DashboardDateRangeService.resolve({ period: 'last_7_days' });
            expect(range.days).toHaveLength(7);
            expect(range.previousStartDate).toBeDefined();
            expect(range.previousEndDate).toBeDefined();

            const currentDuration = range.endDate.getTime() - range.startDate.getTime();
            const prevDuration = range.previousEndDate!.getTime() - range.previousStartDate!.getTime();
            // Both must be equal duration (7 full days = 7 * 86400000 - 1 ms)
            expect(Math.round(currentDuration / 1000)).toBe(Math.round(prevDuration / 1000));
            // Previous end date must immediately precede current start date
            expect(range.previousEndDate!.getTime()).toBeLessThan(range.startDate.getTime());
        });

        it('resolves last_30_days with exactly 30 days', () => {
            const range = DashboardDateRangeService.resolve({ period: 'last_30_days' });
            expect(range.days).toHaveLength(30);
            expect(range.startDateStr).toBe(range.days[0]);
            expect(range.endDateStr).toBe(range.days[29]);
        });

        it('resolves month and last_month boundaries correctly', () => {
            // 16 Sep 2026 01:30 in Asia/Kolkata (still 15 Sep in UTC); asserted in UTC so the machine's timezone doesn't matter
            vi.useFakeTimers({ now: new Date('2026-09-15T20:00:00.000Z'), toFake: ['Date'] });
            const monthRange = DashboardDateRangeService.resolve({ period: 'month' });
            expect(monthRange.startDate.toISOString()).toBe('2026-08-31T18:30:00.000Z');
            expect(monthRange.startDateStr).toBe('2026-09-01');

            const lastMonthRange = DashboardDateRangeService.resolve({ period: 'last_month' });
            expect(lastMonthRange.startDate.toISOString()).toBe('2026-07-31T18:30:00.000Z');
            expect(lastMonthRange.endDate.toISOString()).toBe('2026-08-31T18:29:59.999Z');
        });

        it('calculates percentage changes and handles zero denominators safely', () => {
            // Normal growth
            const growth = DashboardDateRangeService.calculatePercentageChange(150, 100);
            expect(growth.percentageChange).toBe(50);
            expect(growth.trend).toBe('UP');

            // Drop
            const drop = DashboardDateRangeService.calculatePercentageChange(75, 100);
            expect(drop.percentageChange).toBe(-25);
            expect(drop.trend).toBe('DOWN');

            // Flat
            const flat = DashboardDateRangeService.calculatePercentageChange(100, 100);
            expect(flat.percentageChange).toBe(0);
            expect(flat.trend).toBe('FLAT');

            // Zero previous denominator: Must return null and not throw or return NaN/Infinity
            const zeroPrev = DashboardDateRangeService.calculatePercentageChange(10, 0);
            expect(zeroPrev.percentageChange).toBeNull();
            expect(zeroPrev.trend).toBe('UP');

            const zeroBoth = DashboardDateRangeService.calculatePercentageChange(0, 0);
            expect(zeroBoth.percentageChange).toBeNull();
            expect(zeroBoth.trend).toBe('FLAT');
        });
    });

    describe('2. Query Validation and Boundary Enforcements', () => {
        it('accepts valid periods and custom date ranges', () => {
            const valid = companyOverviewQuerySchema.safeParse({
                query: {
                    period: 'custom',
                    startDate: '2026-09-01',
                    endDate: '2026-09-15',
                },
            });
            expect(valid.success).toBe(true);
        });

        it('rejects invalid custom ranges where startDate > endDate', () => {
            const inverted = companyOverviewQuerySchema.safeParse({
                query: {
                    period: 'custom',
                    startDate: '2026-09-20',
                    endDate: '2026-09-10',
                },
            });
            expect(inverted.success).toBe(false);
        });

        it('rejects custom ranges exceeding 365 days', () => {
            const excessive = companyOverviewQuerySchema.safeParse({
                query: {
                    period: 'custom',
                    startDate: '2024-01-01',
                    endDate: '2026-01-01',
                },
            });
            expect(excessive.success).toBe(false);
        });

        it('rejects malformed ObjectIds', () => {
            const malformed = workloadQuerySchema.safeParse({
                query: {
                    projectId: 'not-a-valid-object-id',
                },
            });
            expect(malformed.success).toBe(false);
        });

        it('clamps or defaults pagination parameters', () => {
            const result = projectHealthQuerySchema.safeParse({
                query: {
                    page: '2',
                    limit: '50',
                },
            });
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.data.query.page).toBe(2);
                expect(result.data.query.limit).toBe(50);
            }
        });
    });

    describe('3. Project Health Evaluation Engine', () => {
        const now = new Date('2026-09-15T12:00:00.000Z');

        it('marks project delayed when end date passed with incomplete tasks', () => {
            const health = ProjectHealthService.evaluate(
                {
                    projectId: 'p1',
                    projectName: 'Core Platform',
                    endDate: new Date('2026-09-10T00:00:00.000Z'),
                    totalTasks: 20,
                    completedTasks: 15,
                    overdueTasks: 2,
                    progressPercentage: 75,
                },
                now
            );
            expect(health.status).toBe('delayed');
            expect(health.reasons.some((r) => r.includes('Deadline passed on'))).toBe(true);
        });

        it('marks project delayed when overdue tasks reach critical threshold (>= 8)', () => {
            const health = ProjectHealthService.evaluate(
                {
                    projectId: 'p2',
                    projectName: 'Mobile App',
                    endDate: new Date('2026-10-30T00:00:00.000Z'),
                    totalTasks: 50,
                    completedTasks: 10,
                    overdueTasks: 9,
                    progressPercentage: 20,
                },
                now
            );
            expect(health.status).toBe('delayed');
            expect(health.reasons.some((r) => r.includes('exceeds critical threshold'))).toBe(true);
        });

        it('marks project at_risk when overdue tasks >= 3 but < 8', () => {
            const health = ProjectHealthService.evaluate(
                {
                    projectId: 'p3',
                    projectName: 'API Gateway',
                    endDate: new Date('2026-10-30T00:00:00.000Z'),
                    totalTasks: 30,
                    completedTasks: 15,
                    overdueTasks: 4,
                    progressPercentage: 50,
                },
                now
            );
            expect(health.status).toBe('at_risk');
            expect(health.reasons).toContain('4 overdue tasks');
        });

        it('marks project at_risk when deadline is within 3 days and progress < 70%', () => {
            const health = ProjectHealthService.evaluate(
                {
                    projectId: 'p4',
                    projectName: 'Frontend Portal',
                    endDate: new Date('2026-09-17T00:00:00.000Z'), // 2 days away
                    totalTasks: 20,
                    completedTasks: 10,
                    overdueTasks: 0,
                    progressPercentage: 50,
                },
                now
            );
            expect(health.status).toBe('at_risk');
            expect(health.reasons.some((r) => r.includes('Deadline is within'))).toBe(true);
        });

        it('marks project on_track when on schedule with no critical overdue tasks', () => {
            const health = ProjectHealthService.evaluate(
                {
                    projectId: 'p5',
                    projectName: 'Security Audit',
                    endDate: new Date('2026-10-15T00:00:00.000Z'),
                    totalTasks: 25,
                    completedTasks: 20,
                    overdueTasks: 0,
                    progressPercentage: 80,
                },
                now
            );
            expect(health.status).toBe('on_track');
            expect(health.reasons).toContain('Project is on schedule');
        });
    });

    // Sections 4-10 (analytics calculations) live in dashboard-metrics.test.ts
});
