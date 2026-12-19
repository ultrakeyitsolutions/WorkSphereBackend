import { DashboardDateRangeService as TZ } from '../../dashboard/services/dashboard-date-range.service';
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { AppError } from '../../../utils/AppError';
import { DateRangeQuery, PerformancePeriod, PerformanceRangePreset } from '../performance.types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Longest custom range accepted, in days (inclusive) */
export const MAX_CUSTOM_RANGE_DAYS = 366;

const isRealDate = (s: string) => {
    if (!DATE_RE.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const daysBetweenInclusive = (a: string, b: string) => {
    const [y1, m1, d1] = a.split('-').map(Number);
    const [y2, m2, d2] = b.split('-').map(Number);
    return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000) + 1;
};

export class DateRangeUtil {
    /**
     * Resolves the review period as whole calendar days in the viewer's timezone.
     *
     *  - Timezone: query.timezone → company timezone → Asia/Kolkata (invalid names are ignored).
     *  - Weeks start on Monday.
     *  - `custom` requires from/to as YYYY-MM-DD; both days are included.
     *  - `effectiveTo` = min(end of period, now): nothing after "now" is measured.
     */
    public static resolvePeriod(
        query: DateRangeQuery,
        companyTimezone?: string | null,
        now: Date = new Date()
    ): PerformancePeriod {
        const timezone = TZ.resolveTimezone(query.timezone, companyTimezone);
        const range: PerformanceRangePreset = query.range || 'this_month';
        const today = TZ.formatDateInTimezone(now, timezone);
        const add = (d: string, n: number) => TimezoneUtils.addDaysToDateString(d, n);
        const thisMonday = add(today, -(TimezoneUtils.getDayOfWeekFromDateString(today) - 1));

        let fromDate: string;
        let toDate: string;

        switch (range) {
            case 'today':
                fromDate = toDate = today;
                break;
            case 'yesterday':
                fromDate = toDate = add(today, -1);
                break;
            case 'this_week':
                fromDate = thisMonday;
                toDate = today;
                break;
            case 'last_week':
                fromDate = add(thisMonday, -7);
                toDate = add(thisMonday, -1);
                break;
            case 'this_month':
                fromDate = `${today.slice(0, 7)}-01`;
                toDate = today;
                break;
            case 'last_month': {
                const firstOfThisMonth = `${today.slice(0, 7)}-01`;
                toDate = add(firstOfThisMonth, -1);
                fromDate = `${toDate.slice(0, 7)}-01`;
                break;
            }
            case 'custom': {
                const from = (query.from || '').slice(0, 10);
                const to = (query.to || '').slice(0, 10);
                if (!isRealDate(from) || !isRealDate(to)) {
                    throw new AppError('Custom range requires valid "from" and "to" dates (YYYY-MM-DD)', 422);
                }
                if (from > to) {
                    throw new AppError('"from" must be on or before "to"', 422);
                }
                if (daysBetweenInclusive(from, to) > MAX_CUSTOM_RANGE_DAYS) {
                    throw new AppError(`Custom range cannot exceed ${MAX_CUSTOM_RANGE_DAYS} days`, 422);
                }
                fromDate = from;
                toDate = to;
                break;
            }
            default:
                throw new AppError(`Unsupported range "${range}"`, 422);
        }

        const [fy, fm, fd] = fromDate.split('-').map(Number);
        const [ty, tm, td] = toDate.split('-').map(Number);
        const from = TZ.getUtcDateForTimezone(fy, fm, fd, 0, 0, 0, 0, timezone);
        const to = TZ.getUtcDateForTimezone(ty, tm, td, 23, 59, 59, 999, timezone);
        const effectiveTo = new Date(Math.max(from.getTime(), Math.min(to.getTime(), now.getTime())));

        return { range, from, to, effectiveTo, fromDate, toDate, todayDate: today, timezone };
    }

    /** Calendar dates of the period that are not in the future (empty for a future period). */
    public static elapsedDates(period: PerformancePeriod): string[] {
        const last = period.toDate < period.todayDate ? period.toDate : period.todayDate;
        if (last < period.fromDate) return [];
        return TimezoneUtils.getDateRangeArray(period.fromDate, last);
    }

    /** All calendar dates of the period. */
    public static allDates(period: PerformancePeriod): string[] {
        return TimezoneUtils.getDateRangeArray(period.fromDate, period.toDate);
    }

    /** YYYY-MM-DD of an instant in the period timezone. */
    public static dateKey(d: Date, period: PerformancePeriod): string {
        return TZ.formatDateInTimezone(d, period.timezone);
    }

    /** Start of the next calendar day after `date` in the period timezone. */
    public static startOfNextDay(date: string, period: PerformancePeriod): Date {
        const [y, m, d] = TimezoneUtils.addDaysToDateString(date, 1).split('-').map(Number);
        return TZ.getUtcDateForTimezone(y, m, d, 0, 0, 0, 0, period.timezone);
    }

    public static toPeriodDto(period: PerformancePeriod) {
        return {
            range: period.range,
            from: period.from.toISOString(),
            to: period.to.toISOString(),
            fromDate: period.fromDate,
            toDate: period.toDate,
            timezone: period.timezone,
        };
    }
}
