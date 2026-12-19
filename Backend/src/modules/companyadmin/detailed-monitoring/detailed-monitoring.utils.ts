/**
 * Pure helpers for Detailed Monitoring (no database access, easy to test).
 */
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { DetailedDateRangePreset, IResolvedRange } from './detailed-monitoring.types';

export const MS_PER_MIN = 60_000;
export const MAX_RANGE_DAYS = 366;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const dayDiff = (a: string, b: string) => {
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
};

const isValidYmd = (s?: string): s is string => {
    if (!s || !YMD.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/** First instant of a calendar day in the company timezone. */
export const startOfDay = (date: string, tz: string) => TimezoneUtils.constructDateTimeInTimezone(date, '00:00', tz);

/** Last instant of a calendar day in the company timezone. */
export const endOfDay = (date: string, tz: string) =>
    new Date(TimezoneUtils.constructDateTimeInTimezone(TimezoneUtils.addDaysToDateString(date, 1), '00:00', tz).getTime() - 1);

/**
 * Turns a preset (or custom dates) into calendar dates and UTC instants, all in the
 * company's timezone. Custom ranges need both dates; they are capped at a year.
 */
export interface RangeOptions {
    /** The person's joining → leaving (or today) dates; needed for the EMPLOYMENT preset. */
    employment?: { startDate: string; endDate: string };
    /** Longest custom range in days (default one year). Exports pass a larger value. */
    maxDays?: number;
}

export function resolveRange(
    tz: string,
    preset: DetailedDateRangePreset | undefined,
    startDate?: string,
    endDate?: string,
    now: Date = new Date(),
    opts: RangeOptions = {}
): IResolvedRange {
    const today = TimezoneUtils.formatDateInTimezone(now, tz);
    const add = (d: string, n: number) => TimezoneUtils.addDaysToDateString(d, n);
    const [ty, tm] = today.split('-').map(Number);
    const firstOfMonth = (y: number, m: number) => {
        const dt = new Date(Date.UTC(y, m - 1, 1));
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-01`;
    };

    let start: string;
    let end: string;
    let resolved: DetailedDateRangePreset = preset || 'TODAY';

    const hasCustom = isValidYmd(startDate) && isValidYmd(endDate);
    if ((resolved === 'CUSTOM' || !preset) && hasCustom) {
        start = startDate!;
        end = endDate!;
        if (start > end) [start, end] = [end, start];
        const maxDays = Math.max(1, opts.maxDays ?? MAX_RANGE_DAYS);
        if (dayDiff(start, end) + 1 > maxDays) start = add(end, -(maxDays - 1));
        resolved = 'CUSTOM';
    } else if (resolved === 'EMPLOYMENT' && opts.employment && isValidYmd(opts.employment.startDate)) {
        // Whole employment: never capped, never past today, never before it starts.
        start = opts.employment.startDate;
        end = isValidYmd(opts.employment.endDate) ? opts.employment.endDate : today;
        if (end > today) end = today;
        if (start > end) start = end;
    } else {
        if (resolved === 'EMPLOYMENT') resolved = 'LAST_30_DAYS';
        if (resolved === 'CUSTOM') resolved = 'LAST_7_DAYS';
        switch (resolved) {
            case 'YESTERDAY':
                start = end = add(today, -1);
                break;
            case 'LAST_7_DAYS':
                start = add(today, -6);
                end = today;
                break;
            case 'LAST_30_DAYS':
                start = add(today, -29);
                end = today;
                break;
            case 'THIS_MONTH':
                start = firstOfMonth(ty, tm);
                end = today;
                break;
            case 'LAST_MONTH': {
                start = firstOfMonth(ty, tm - 1);
                end = add(firstOfMonth(ty, tm), -1);
                break;
            }
            case 'LAST_3_MONTHS':
                start = firstOfMonth(ty, tm - 2);
                end = today;
                break;
            case 'TODAY':
            default:
                resolved = 'TODAY';
                start = end = today;
        }
    }

    const days: string[] = [];
    for (let d = start; d <= end; d = add(d, 1)) days.push(d);

    return {
        preset: resolved,
        startDate: start,
        endDate: end,
        timezone: tz,
        today,
        days,
        start: startOfDay(start, tz),
        end: endOfDay(end, tz),
    };
}

/** Pairs BREAK_START / BREAK_END events; an open break runs until `openUntil`. */
export function sumBreakMinutes(
    events: { type: string; timestamp: Date | string }[],
    openUntil: Date | null
): { minutes: number; count: number; isOnBreak: boolean } {
    let ms = 0;
    let count = 0;
    let open: number | null = null;
    const sorted = [...events].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    for (const ev of sorted) {
        const t = new Date(ev.timestamp).getTime();
        if (ev.type === 'BREAK_START') {
            if (open === null) {
                open = t;
                count++;
            }
        } else if (ev.type === 'BREAK_END' && open !== null) {
            ms += Math.max(0, t - open);
            open = null;
        }
    }
    const isOnBreak = open !== null;
    if (open !== null && openUntil) ms += Math.max(0, openUntil.getTime() - open);
    return { minutes: Math.round(ms / MS_PER_MIN), count, isOnBreak };
}

/** Timeline cursor: "<occurredAt ms>_<id>" so paging follows the same order as the sort. */
export const encodeCursor = (occurredAt: Date, id: string) => `${occurredAt.getTime()}_${id}`;

export function decodeCursor(cursor?: string): { at: Date; id: string } | null {
    if (!cursor) return null;
    const m = /^(\d{1,15})_([a-f0-9]{24})$/i.exec(cursor);
    if (!m) return null;
    return { at: new Date(Number(m[1])), id: m[2] };
}

/** One CSV cell: quoted when needed and guarded against spreadsheet formulas. */
export function csvCell(value: unknown): string {
    if (value === null || value === undefined) return '';
    let s = value instanceof Date ? value.toISOString() : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Full CSV document with a BOM so Excel opens UTF-8 names correctly. */
export const toCsv = (headers: string[], rows: unknown[][]) =>
    '﻿' + [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');

/** "2026-12-09" + time in the company timezone → "09:05". */
export const timeInZone = (d: Date | string | null | undefined, tz: string) => {
    if (!d) return '';
    const c = TimezoneUtils.getTimeComponentsInTimezone(new Date(d), tz);
    return c.timeString;
};

export const minutesToHours = (m: number) => Math.round((m / 60) * 10) / 10;

/** part/whole as a whole percentage, or null when there is nothing to measure. */
export const ratio = (part: number, whole: number): number | null => (whole > 0 ? Math.round((part / whole) * 100) : null);
