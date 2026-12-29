/**
 * The history behind the report charts. Built only from records the report already loaded for its
 * reader, so a chart never shows more than the report's own numbers.
 */
import { buildTimeBuckets, pickInterval } from '../../dashboard/utils/dashboard-metrics';
import { type ClassifiedTask, type ManagerAnalyticsContext, inRange } from './manager-analytics.context';

/** Up to a month is drawn day by day. */
const DAILY_LIMIT = 31;

interface Bucket { date: string; label: string; start: Date; end: Date; days: string[] }

function bucketsOf(ctx: ManagerAnalyticsContext): Bucket[] {
    const { range } = ctx;
    const interval = range.days.length <= DAILY_LIMIT ? 'day' : pickInterval(range.days.length);
    const at = (day: string, index: number) => (interval === 'day' ? index : interval === 'week' ? Math.floor(index / 7) : day.slice(0, 7));
    const days = new Map<string | number, string[]>();
    range.days.forEach((day, i) => days.set(at(day, i), [...(days.get(at(day, i)) ?? []), day]));
    const groups = [...days.values()];
    return buildTimeBuckets(range, interval)
        .map((b, i) => ({ date: groups[i][0], label: b.label, start: new Date(b.startMs), end: new Date(b.endMs), days: groups[i] }))
        // Days still to come are not zeros.
        .filter((b) => b.date <= ctx.todayYmd);
}

/** Tasks created and completed, and of the completed ones how many were on time or late. */
export function taskTrend(tasks: ClassifiedTask[], ctx: ManagerAnalyticsContext) {
    return bucketsOf(ctx).map(({ date, label, start, end }) => {
        const done = tasks.filter((t) => t.isCompleted && inRange(t.completedAt, start, end));
        return {
            date,
            label,
            created: tasks.filter((t) => inRange(t.createdAt, start, end)).length,
            completed: done.length,
            onTime: done.filter((t) => t.onTime === true).length,
            late: done.filter((t) => t.onTime === false).length,
        };
    });
}

const WORKED = ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'];

/** Person-days present, absent and on leave: the same rules as the attendance report's totals. */
export function attendanceTrend(records: any[], ctx: ManagerAnalyticsContext) {
    return bucketsOf(ctx).map(({ date, label, days }) => {
        const list = records.filter((r) => days.includes(r.date));
        const worked = (r: any) => WORKED.includes(r.status) || !!r.actual?.firstCheckIn;
        return {
            date,
            label,
            present: list.filter(worked).length,
            absent: list.filter((r) => !worked(r) && r.status === 'ABSENT').length,
            leave: list.filter((r) => !worked(r) && r.status === 'LEAVE').length,
        };
    });
}

/** Counts per calendar day (company time zone), added up per bucket. */
export function countTrend(byDay: Map<string, number>, ctx: ManagerAnalyticsContext) {
    return bucketsOf(ctx).map(({ date, label, days }) => ({ date, label, count: days.reduce((sum, day) => sum + (byDay.get(day) ?? 0), 0) }));
}
