import { describe, it, expect } from 'vitest';
import {
    isScheduledWorkingDay,
    weekdayOccurrence,
    isoWeekdayOf,
    validateSchedulePattern,
    normaliseSchedulePattern,
} from '../src/modules/shifts/work-schedule';

/**
 * Calendar used below (verified):
 *   March 2025 has five Saturdays: 1, 8, 15, 22, 29 (the 29th is the last).
 *   Feb 2025 has four Saturdays: 1, 8, 15, 22.
 *   Tuesdays in Dec 2026: 1, 8, 15, 22, 29.
 */
const MON_SAT = [1, 2, 3, 4, 5, 6];
const MON_FRI = [1, 2, 3, 4, 5];

describe('work schedule — weekdays', () => {
    it('maps calendar keys to ISO weekdays (Sunday = 7)', () => {
        expect(isoWeekdayOf('2025-03-02')).toBe(7);
        expect(isoWeekdayOf('2025-03-03')).toBe(1);
        expect(isoWeekdayOf('2025-03-01')).toBe(6);
    });

    it('Mon-Sat shift never treats Sunday as working', () => {
        const p = { workingDays: MON_SAT };
        expect(isScheduledWorkingDay(p, '2025-03-01')).toBe(true); // Sat
        expect(isScheduledWorkingDay(p, '2025-03-02')).toBe(false); // Sun
    });

    it('falls back to Mon-Fri when no working days are stored', () => {
        expect(isScheduledWorkingDay({}, '2025-03-01')).toBe(false);
        expect(isScheduledWorkingDay(null, '2025-03-03')).toBe(true);
    });
});

describe('work schedule — nth weekday rules', () => {
    it('counts occurrences inside the month, with "last"', () => {
        expect(weekdayOccurrence('2025-03-01')).toEqual({ nth: 1, isLast: false });
        expect(weekdayOccurrence('2025-03-22')).toEqual({ nth: 4, isLast: false });
        expect(weekdayOccurrence('2025-03-29')).toEqual({ nth: 5, isLast: true });
        expect(weekdayOccurrence('2025-02-22')).toEqual({ nth: 4, isLast: true });
    });

    it('2nd and 4th Saturday off on a Mon-Sat shift (5th Saturday stays working)', () => {
        const p = { workingDays: MON_SAT, weekOffRules: [{ weekday: 6, weeks: [2, 4], type: 'OFF' as const }] };
        expect(isScheduledWorkingDay(p, '2025-03-01')).toBe(true);
        expect(isScheduledWorkingDay(p, '2025-03-08')).toBe(false);
        expect(isScheduledWorkingDay(p, '2025-03-15')).toBe(true);
        expect(isScheduledWorkingDay(p, '2025-03-22')).toBe(false);
        expect(isScheduledWorkingDay(p, '2025-03-29')).toBe(true);
    });

    it('only the 4th Saturday off', () => {
        const p = { workingDays: MON_SAT, weekOffRules: [{ weekday: 6, weeks: [4], type: 'OFF' as const }] };
        const saturdays = ['2025-03-01', '2025-03-08', '2025-03-15', '2025-03-22', '2025-03-29'];
        expect(saturdays.map((d) => isScheduledWorkingDay(p, d))).toEqual([true, true, true, false, true]);
    });

    it('1st and 3rd Saturday working on a Mon-Fri shift', () => {
        const p = { workingDays: MON_FRI, weekOffRules: [{ weekday: 6, weeks: [1, 3], type: 'WORKING' as const }] };
        const saturdays = ['2025-03-01', '2025-03-08', '2025-03-15', '2025-03-22', '2025-03-29'];
        expect(saturdays.map((d) => isScheduledWorkingDay(p, d))).toEqual([true, false, true, false, false]);
    });

    it('2nd and 4th Tuesday off', () => {
        const p = { workingDays: MON_FRI, weekOffRules: [{ weekday: 2, weeks: [2, 4], type: 'OFF' as const }] };
        const tuesdays = ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29'];
        expect(tuesdays.map((d) => isScheduledWorkingDay(p, d))).toEqual([true, false, true, false, true]);
    });

    it('last Friday of the month off, in 4- and 5-Friday months', () => {
        const p = { workingDays: MON_FRI, weekOffRules: [{ weekday: 5, weeks: [-1], type: 'OFF' as const }] };
        expect(isScheduledWorkingDay(p, '2025-02-28')).toBe(false); // 4th = last
        expect(isScheduledWorkingDay(p, '2025-02-21')).toBe(true);
        expect(isScheduledWorkingDay(p, '2025-05-30')).toBe(false); // 5th = last
        expect(isScheduledWorkingDay(p, '2025-05-23')).toBe(true);
    });

    it('later rules win when two rules hit the same day', () => {
        const p = {
            workingDays: MON_SAT,
            weekOffRules: [
                { weekday: 6, weeks: [1, 2, 3, 4, 5], type: 'OFF' as const },
                { weekday: 6, weeks: [-1], type: 'WORKING' as const },
            ],
        };
        expect(isScheduledWorkingDay(p, '2025-03-22')).toBe(false);
        expect(isScheduledWorkingDay(p, '2025-03-29')).toBe(true);
    });
});

describe('work schedule — rotations', () => {
    it('alternating weeks: week A Mon-Sat, week B Mon-Fri', () => {
        const p = {
            workingDays: MON_FRI,
            rotation: { type: 'ALTERNATE_WEEKS' as const, anchorDate: '2025-03-05', weekPatterns: [MON_SAT, MON_FRI] },
        };
        expect(isScheduledWorkingDay(p, '2025-03-08')).toBe(true); // anchor week → A
        expect(isScheduledWorkingDay(p, '2025-03-15')).toBe(false); // B
        expect(isScheduledWorkingDay(p, '2025-03-22')).toBe(true); // A
        expect(isScheduledWorkingDay(p, '2025-03-01')).toBe(false); // week before anchor → B
    });

    it('4 on / 2 off cycle ignores weekdays', () => {
        const p = { workingDays: MON_FRI, rotation: { type: 'DAY_CYCLE' as const, anchorDate: '2025-03-01', onDays: 4, offDays: 2 } };
        const days = ['2025-03-01', '2025-03-02', '2025-03-03', '2025-03-04', '2025-03-05', '2025-03-06', '2025-03-07'];
        expect(days.map((d) => isScheduledWorkingDay(p, d))).toEqual([true, true, true, true, false, false, true]);
        expect(isScheduledWorkingDay(p, '2025-02-28')).toBe(false); // before the anchor, still in phase
        expect(isScheduledWorkingDay(p, '2025-02-26')).toBe(true);
    });

    it('rules apply on top of an alternating rotation', () => {
        const p = {
            rotation: { type: 'ALTERNATE_WEEKS' as const, anchorDate: '2025-03-03', weekPatterns: [MON_SAT, MON_SAT] },
            weekOffRules: [{ weekday: 6, weeks: [2], type: 'OFF' as const }],
        };
        expect(isScheduledWorkingDay(p, '2025-03-08')).toBe(false);
        expect(isScheduledWorkingDay(p, '2025-03-15')).toBe(true);
    });
});

describe('work schedule — validation', () => {
    it('accepts a normal pattern and rejects broken ones', () => {
        expect(validateSchedulePattern({ weekOffRules: [{ weekday: 6, weeks: [2, 4], type: 'OFF' }] })).toBeNull();
        expect(validateSchedulePattern({ weekOffRules: [{ weekday: 8, weeks: [2], type: 'OFF' }] })).toMatch(/weekday/);
        expect(validateSchedulePattern({ weekOffRules: [{ weekday: 6, weeks: [], type: 'OFF' }] })).toMatch(/week/);
        expect(validateSchedulePattern({ weekOffRules: [{ weekday: 6, weeks: [6], type: 'OFF' }] })).toMatch(/1st to 5th/);
        expect(validateSchedulePattern({ rotation: { type: 'DAY_CYCLE', onDays: 4, offDays: 2 } })).toMatch(/start date/);
        expect(validateSchedulePattern({ rotation: { type: 'ALTERNATE_WEEKS', anchorDate: '2025-03-03', weekPatterns: [MON_FRI] } })).toMatch(/2 to 8/);
    });

    it('normalises rules for storage', () => {
        const n = normaliseSchedulePattern({
            weekOffRules: [{ weekday: 6, weeks: [4, -1, 2, 2], type: 'OFF' }, { weekday: 2, weeks: [], type: 'OFF' }],
            rotation: { type: 'DAY_CYCLE', anchorDate: '2025-03-01', onDays: 4, offDays: 2, weekPatterns: [[1]] },
        });
        expect(n.weekOffRules).toEqual([{ weekday: 6, weeks: [2, 4, -1], type: 'OFF' }]);
        expect(n.rotation).toEqual({ type: 'DAY_CYCLE', anchorDate: '2025-03-01', onDays: 4, offDays: 2 });
    });
});
