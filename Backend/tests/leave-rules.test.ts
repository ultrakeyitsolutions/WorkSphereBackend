import { describe, it, expect } from 'vitest';
import { splitAcrossMonths } from '../src/modules/attendance/leave.service';
import { applyLeaveSchema, resubmitLeaveSchema } from '../src/modules/companyadmin/leave/leave-admin.validator';

const month = (m: string, totalDays: number) => ({
    month: m,
    totalDays,
    eligiblePaidDays: totalDays,
    excessDays: 0,
    proposedLopDays: 0,
    unpaidDays: 0,
    calendarDays: [],
});

describe('splitAcrossMonths (admin changes how leave days are counted)', () => {
    it('fills paid days first, then loss of pay, the rest unpaid — in date order', () => {
        const out = splitAcrossMonths([month('2026-02', 2), month('2026-01', 3)], 2, 2);
        expect(out.map((m) => [m.month, m.eligiblePaidDays, m.proposedLopDays, m.unpaidDays])).toEqual([
            ['2026-01', 2, 1, 0],
            ['2026-02', 0, 1, 1],
        ]);
    });

    it('keeps each month total and recomputes the excess', () => {
        const out = splitAcrossMonths([month('2026-03', 4)], 1, 0);
        expect(out[0]).toMatchObject({ totalDays: 4, eligiblePaidDays: 1, proposedLopDays: 0, unpaidDays: 3, excessDays: 3 });
    });

    it('handles half days', () => {
        const out = splitAcrossMonths([month('2026-03', 0.5)], 0, 0.5);
        expect(out[0]).toMatchObject({ eligiblePaidDays: 0, proposedLopDays: 0.5, unpaidDays: 0 });
    });
});

describe('leave application validation', () => {
    const base = { leaveType: 'CASUAL', startDate: '2026-05-04', endDate: '2026-05-06', reason: 'Family trip' };
    const ok = (body: object) => applyLeaveSchema.safeParse({ body }).success;

    it('accepts a normal request', () => expect(ok(base)).toBe(true));
    it('rejects an end date before the start', () => expect(ok({ ...base, endDate: '2026-05-01' })).toBe(false));
    it('rejects a missing reason', () => expect(ok({ ...base, reason: ' ' })).toBe(false));
    it('rejects a leave type the company does not have', () => expect(ok({ ...base, leaveType: 'EARNED' })).toBe(false));
    it('requires one date and a half for a half day', () => {
        expect(ok({ ...base, durationType: 'HALF_DAY', halfDayPeriod: 'FIRST_HALF' })).toBe(false);
        expect(ok({ ...base, endDate: base.startDate, durationType: 'HALF_DAY' })).toBe(false);
        expect(ok({ ...base, endDate: base.startDate, durationType: 'HALF_DAY', halfDayPeriod: 'SECOND_HALF' })).toBe(true);
    });
    it('resubmit needs a valid id', () => {
        expect(resubmitLeaveSchema.safeParse({ params: { id: 'x' }, body: base }).success).toBe(false);
        expect(resubmitLeaveSchema.safeParse({ params: { id: 'a'.repeat(24) }, body: base }).success).toBe(true);
    });
});
