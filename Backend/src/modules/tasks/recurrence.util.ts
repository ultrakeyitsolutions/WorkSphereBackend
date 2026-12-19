/**
 * Pure date maths for recurring tasks. No database access, so it is easy to test.
 *
 * The rule's startDateTime is occurrence #0 (the first task, created together with the rule).
 * All maths is done in UTC so the time of day stays the same as the start time.
 */

export type RecurrencePatternValue = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface RecurrenceRuleLike {
    pattern: RecurrencePatternValue | string;
    repeatEvery?: number | null;
    startDateTime: Date;
    endDateTime?: Date | null;
    daysOfWeek?: number[] | null;
    dayOfMonth?: number | null;
    month?: number | null;
    maxOccurrences?: number | null;
    occurrenceCount?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Hard stop for the search loops (protects the API from bad data). */
const MAX_STEPS = 5000;

const daysInMonth = (year: number, monthIndex: number) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

/** Same time of day as `start`, on the given UTC calendar date (day clamped to the month length). */
const atDate = (start: Date, year: number, monthIndex: number, day: number) => {
    const d = Math.min(day, daysInMonth(year, monthIndex));
    return new Date(Date.UTC(
        year, monthIndex, d,
        start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds()
    ));
};

const interval = (rule: RecurrenceRuleLike) => Math.max(1, Math.floor(Number(rule.repeatEvery) || 1));

/**
 * Returns the first occurrence strictly after `after`, or null when the rule has ended
 * (end date passed or maximum number of occurrences reached).
 */
export function computeNextOccurrence(rule: RecurrenceRuleLike, after: Date): Date | null {
    const start = new Date(rule.startDateTime);
    if (isNaN(start.getTime())) return null;

    const max = rule.maxOccurrences && rule.maxOccurrences > 0 ? rule.maxOccurrences : null;
    if (max !== null && (rule.occurrenceCount ?? 0) >= max) return null;

    const every = interval(rule);
    let next: Date | null = null;

    switch (String(rule.pattern).toUpperCase()) {
        case 'DAILY': {
            const step = every * DAY_MS;
            const n = after < start ? 0 : Math.floor((after.getTime() - start.getTime()) / step) + 1;
            next = new Date(start.getTime() + n * step);
            break;
        }
        case 'WEEKLY': {
            const days = (rule.daysOfWeek || []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
            if (days.length === 0) {
                const step = every * 7 * DAY_MS;
                const n = after < start ? 0 : Math.floor((after.getTime() - start.getTime()) / step) + 1;
                next = new Date(start.getTime() + n * step);
                break;
            }
            // Specific weekdays: walk day by day; only weeks that are a multiple of `every`
            // after the start week count.
            const wanted = new Set(days);
            const startWeek = Math.floor((start.getTime() - start.getUTCDay() * DAY_MS) / (7 * DAY_MS));
            let cursor = new Date(Math.max(start.getTime(), after.getTime()));
            cursor = atDate(start, cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate());
            for (let i = 0; i < MAX_STEPS; i++) {
                const week = Math.floor((cursor.getTime() - cursor.getUTCDay() * DAY_MS) / (7 * DAY_MS));
                if (cursor > after && cursor >= start && wanted.has(cursor.getUTCDay()) && (week - startWeek) % every === 0) {
                    next = cursor;
                    break;
                }
                cursor = new Date(cursor.getTime() + DAY_MS);
            }
            break;
        }
        case 'MONTHLY': {
            const day = rule.dayOfMonth && rule.dayOfMonth >= 1 && rule.dayOfMonth <= 31 ? rule.dayOfMonth : start.getUTCDate();
            // Jump close to `after`, then step forward.
            const monthsBetween = (after.getUTCFullYear() - start.getUTCFullYear()) * 12 + (after.getUTCMonth() - start.getUTCMonth());
            let k = Math.max(0, Math.floor(monthsBetween / every) - 1);
            for (let i = 0; i < MAX_STEPS; i++, k++) {
                const total = start.getUTCMonth() + k * every;
                const candidate = atDate(start, start.getUTCFullYear() + Math.floor(total / 12), total % 12, day);
                if (candidate > after && candidate >= start) {
                    next = candidate;
                    break;
                }
            }
            break;
        }
        case 'YEARLY': {
            const monthIndex = rule.month && rule.month >= 1 && rule.month <= 12 ? rule.month - 1 : start.getUTCMonth();
            const day = rule.dayOfMonth && rule.dayOfMonth >= 1 && rule.dayOfMonth <= 31 ? rule.dayOfMonth : start.getUTCDate();
            let k = Math.max(0, Math.floor((after.getUTCFullYear() - start.getUTCFullYear()) / every) - 1);
            for (let i = 0; i < MAX_STEPS; i++, k++) {
                const candidate = atDate(start, start.getUTCFullYear() + k * every, monthIndex, day);
                if (candidate > after && candidate >= start) {
                    next = candidate;
                    break;
                }
            }
            break;
        }
        default:
            return null;
    }

    if (!next) return null;
    if (rule.endDateTime && next > new Date(rule.endDateTime)) return null;
    return next;
}
