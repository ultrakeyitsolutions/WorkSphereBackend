/**
 * Which calendar days a shift works.
 *
 * One function decides this for the whole backend (attendance, leave, overview, performance, calendars).
 * The frontend has a line-for-line copy in app/shared/utils/workSchedule.ts; keep the two in step.
 *
 * Days are ISO weekdays: 1 = Monday ... 7 = Sunday. Dates are calendar keys "YYYY-MM-DD".
 *
 * Order of evaluation for a date:
 *   1. Rotation
 *        DAY_CYCLE       → N days on, M days off, counted from the anchor date (weekdays are ignored).
 *        ALTERNATE_WEEKS → week k after the anchor's week uses weekPatterns[k % patterns.length].
 *        NONE            → the shift's workingDays.
 *   2. Week-off rules (not applied to DAY_CYCLE): "the 2nd and 4th Saturday are OFF",
 *      "the last Friday is WORKING", ... An occurrence is counted inside the calendar month:
 *      the 2nd Saturday is the second Saturday of that month, whatever week it falls in.
 *      `weeks` holds 1-5, and -1 for "the last one in the month".
 *      When several rules match the same day, the last one wins.
 */

export type WeekOffRuleType = 'OFF' | 'WORKING';

export interface WeekOffRule {
    weekday: number; // 1-7
    weeks: number[]; // 1-5, -1 = last
    type: WeekOffRuleType;
}

export type RotationType = 'NONE' | 'ALTERNATE_WEEKS' | 'DAY_CYCLE';

export interface ShiftRotation {
    type: RotationType;
    anchorDate?: string | null; // "YYYY-MM-DD": first day of week 1 / first "on" day of the cycle
    weekPatterns?: number[][]; // ALTERNATE_WEEKS: workingDays for week 1, week 2, ...
    onDays?: number; // DAY_CYCLE
    offDays?: number; // DAY_CYCLE
}

export interface WorkSchedulePattern {
    workingDays?: number[] | null;
    weekOffRules?: WeekOffRule[] | null;
    rotation?: ShiftRotation | null;
}

export const DEFAULT_WORKING_DAYS = [1, 2, 3, 4, 5];
const DAY_MS = 86_400_000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const toUtcMs = (key: string): number => {
    const [y, m, d] = key.slice(0, 10).split('-').map(Number);
    return Date.UTC(y, (m || 1) - 1, d || 1);
};

/** ISO weekday (1 = Mon ... 7 = Sun) of a calendar key. */
export const isoWeekdayOf = (key: string): number => {
    const day = new Date(toUtcMs(key)).getUTCDay();
    return day === 0 ? 7 : day;
};

const daysBetween = (fromKey: string, toKey: string): number => Math.round((toUtcMs(toKey) - toUtcMs(fromKey)) / DAY_MS);

const mod = (n: number, m: number): number => ((n % m) + m) % m;

/** Which occurrence of its weekday the date is inside its month (1-5), and whether it is the last one. */
export const weekdayOccurrence = (key: string): { nth: number; isLast: boolean } => {
    const [y, m, d] = key.slice(0, 10).split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { nth: Math.ceil(d / 7), isLast: d + 7 > daysInMonth };
};

const cleanDays = (days?: number[] | null): number[] =>
    Array.isArray(days) ? Array.from(new Set(days.map(Number).filter((n) => n >= 1 && n <= 7))).sort((a, b) => a - b) : [];

/** The weekly working days that apply to `key` before week-off rules (rotation-aware). null = DAY_CYCLE decides alone. */
const baseWorkingDays = (p: WorkSchedulePattern, key: string): number[] | null => {
    const r = p.rotation;
    if (r && r.type === 'ALTERNATE_WEEKS' && r.anchorDate && DATE_KEY.test(r.anchorDate)) {
        const patterns = (r.weekPatterns || []).map(cleanDays);
        if (patterns.length > 0) {
            // Weeks start on Monday; week 0 is the week containing the anchor date.
            const anchorMonday = daysBetween('1970-01-05', r.anchorDate) - (isoWeekdayOf(r.anchorDate) - 1);
            const dateMonday = daysBetween('1970-01-05', key) - (isoWeekdayOf(key) - 1);
            const week = Math.floor((dateMonday - anchorMonday) / 7);
            return patterns[mod(week, patterns.length)];
        }
    }
    if (r && r.type === 'DAY_CYCLE') return null;
    const days = cleanDays(p.workingDays);
    return days.length ? days : DEFAULT_WORKING_DAYS;
};

/** Is `key` a scheduled working day for this pattern? (Holidays are handled elsewhere.) */
export const isScheduledWorkingDay = (pattern: WorkSchedulePattern | null | undefined, key: string): boolean => {
    const p = pattern || {};
    const r = p.rotation;

    if (r && r.type === 'DAY_CYCLE') {
        const on = Math.max(0, Math.floor(Number(r.onDays) || 0));
        const off = Math.max(0, Math.floor(Number(r.offDays) || 0));
        if (on > 0 && r.anchorDate && DATE_KEY.test(r.anchorDate)) {
            return mod(daysBetween(r.anchorDate, key), on + off) < on;
        }
        // Incomplete cycle → fall back to the plain weekly pattern
    }

    const base = baseWorkingDays(r && r.type === 'DAY_CYCLE' ? { ...p, rotation: null } : p, key) || DEFAULT_WORKING_DAYS;
    const weekday = isoWeekdayOf(key);
    let working = base.includes(weekday);

    const rules = Array.isArray(p.weekOffRules) ? p.weekOffRules : [];
    if (rules.length) {
        const { nth, isLast } = weekdayOccurrence(key);
        for (const rule of rules) {
            if (Number(rule.weekday) !== weekday) continue;
            const weeks = (rule.weeks || []).map(Number);
            if (weeks.includes(nth) || (isLast && weeks.includes(-1))) working = rule.type === 'WORKING';
        }
    }
    return working;
};

/** Validation shared by the API validator: returns an error message, or null when the pattern is usable. */
export const validateSchedulePattern = (p: WorkSchedulePattern): string | null => {
    for (const rule of p.weekOffRules || []) {
        if (!(rule.weekday >= 1 && rule.weekday <= 7)) return 'Each week-off rule needs a weekday between Monday and Sunday.';
        const weeks = rule.weeks || [];
        if (!weeks.length) return 'Each week-off rule needs at least one week (1st-5th or last).';
        if (weeks.some((w) => !(w === -1 || (w >= 1 && w <= 5)))) return 'Weeks must be 1st to 5th, or "last".';
    }
    const r = p.rotation;
    if (r && r.type !== 'NONE') {
        if (!r.anchorDate || !DATE_KEY.test(r.anchorDate)) return 'A rotation needs a start date.';
        if (r.type === 'ALTERNATE_WEEKS') {
            const patterns = r.weekPatterns || [];
            if (patterns.length < 2 || patterns.length > 8) return 'An alternating-week rotation needs 2 to 8 weeks.';
            if (patterns.some((w) => cleanDays(w).length === 0)) return 'Each week of the rotation needs at least one working day.';
        }
        if (r.type === 'DAY_CYCLE') {
            const on = Number(r.onDays);
            const off = Number(r.offDays);
            if (!Number.isInteger(on) || on < 1 || on > 31) return 'Days on must be between 1 and 31.';
            if (!Number.isInteger(off) || off < 0 || off > 31) return 'Days off must be between 0 and 31.';
        }
    }
    return null;
};

/** Normalised copy for storage: drops empty rules, dedupes weeks, clears unused rotation fields. */
export const normaliseSchedulePattern = (p: WorkSchedulePattern): { weekOffRules: WeekOffRule[]; rotation: ShiftRotation } => {
    const weekOffRules = (p.weekOffRules || [])
        .map((r) => ({
            weekday: Number(r.weekday),
            weeks: Array.from(new Set((r.weeks || []).map(Number))).sort((a, b) => (a === -1 ? 9 : a) - (b === -1 ? 9 : b)),
            type: (r.type === 'WORKING' ? 'WORKING' : 'OFF') as WeekOffRuleType,
        }))
        .filter((r) => r.weeks.length > 0);
    const r = p.rotation;
    let rotation: ShiftRotation = { type: 'NONE' };
    if (r?.type === 'ALTERNATE_WEEKS') {
        rotation = { type: 'ALTERNATE_WEEKS', anchorDate: r.anchorDate, weekPatterns: (r.weekPatterns || []).map(cleanDays) };
    } else if (r?.type === 'DAY_CYCLE') {
        rotation = { type: 'DAY_CYCLE', anchorDate: r.anchorDate, onDays: Number(r.onDays), offDays: Number(r.offDays) };
    }
    return { weekOffRules, rotation };
};
