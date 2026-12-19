import { describe, it, expect } from 'vitest';
import { Types } from 'mongoose';
import { TimesheetCalculatorService, DayAttendance, DayWindow } from '../src/modules/timesheet/timesheet-calculator.service';
import { IntervalType, TrackingState } from '../src/modules/task-tracking/time-tracking.model';
import { AnomalyType } from '../src/modules/timesheet/timesheet.types';

// IST day 2026-05-01 = 2026-04-30T18:30Z .. 2026-05-01T18:29:59.999Z
const day: DayWindow = {
    date: '2026-05-01',
    start: new Date('2026-04-30T18:30:00.000Z'),
    end: new Date('2026-05-01T18:29:59.999Z'),
};
const nextDay: DayWindow = {
    date: '2026-05-02',
    start: new Date('2026-05-01T18:30:00.000Z'),
    end: new Date('2026-05-02T18:29:59.999Z'),
};
const later = new Date('2026-05-10T00:00:00Z');

const session = (intervals: { type: IntervalType; startedAt: string; endedAt?: string }[], state = TrackingState.COMPLETED, endedAt?: string): any => ({
    userId: new Types.ObjectId(),
    projectId: new Types.ObjectId(),
    taskId: new Types.ObjectId(),
    state,
    startedAt: new Date(intervals[0].startedAt),
    endedAt: endedAt ? new Date(endedAt) : undefined,
    intervals: intervals.map(i => ({ type: i.type, startedAt: new Date(i.startedAt), endedAt: i.endedAt ? new Date(i.endedAt) : undefined })),
});

const att = (checkIn: string, checkOut: string | null, workedMinutes = 0, scheduledMinutes: number | null = 480): DayAttendance => ({
    attendanceId: 'a', checkIn: new Date(checkIn), checkOut: checkOut ? new Date(checkOut) : null, workedMinutes, scheduledMinutes,
});

describe('Timesheet day metrics', () => {
    it('splits present time into production, break and idle that add up', () => {
        // 09:00–18:00 IST present (9h), 6h work, 1h break
        const a = att('2026-05-01T03:30:00Z', '2026-05-01T12:30:00Z', 540);
        const s = session([
            { type: IntervalType.WORK, startedAt: '2026-05-01T03:30:00Z', endedAt: '2026-05-01T06:30:00Z' },
            { type: IntervalType.BREAK, startedAt: '2026-05-01T06:30:00Z', endedAt: '2026-05-01T07:30:00Z' },
            { type: IntervalType.WORK, startedAt: '2026-05-01T07:30:00Z', endedAt: '2026-05-01T10:30:00Z' },
        ]);
        const m = TimesheetCalculatorService.calculateDayMetrics(a, [s], day, later);
        expect(m.totalWorkHours).toBe(9);
        expect(m.productionHours).toBe(6);
        expect(m.breakHours).toBe(1);
        expect(m.idleHours).toBe(2);
        expect(m.productionHours + m.breakHours + m.idleHours).toBe(m.totalWorkHours);
        expect(m.overtimeHours).toBe(1); // 9h − 8h shift
        expect(m.productivityScore).toBe(66.7);
    });

    it('counts tracked work even when the employee never checked in', () => {
        const s = session([{ type: IntervalType.WORK, startedAt: '2026-05-01T05:00:00Z', endedAt: '2026-05-01T07:00:00Z' }]);
        const m = TimesheetCalculatorService.calculateDayMetrics(null, [s], day, later);
        expect(m.productionHours).toBe(2);
        expect(m.totalWorkHours).toBe(2);
        expect(m.productivityScore).toBe(100);
    });

    it('splits a session that crosses local midnight between the two days', () => {
        // 23:00 IST → 01:00 IST next day
        const s = session([{ type: IntervalType.WORK, startedAt: '2026-05-01T17:30:00Z', endedAt: '2026-05-01T19:30:00Z' }]);
        expect(TimesheetCalculatorService.calculateDayMetrics(null, [s], day, later).productionHours).toBe(1);
        expect(TimesheetCalculatorService.calculateDayMetrics(null, [s], nextDay, later).productionHours).toBe(1);
    });

    it('does not let a stale open interval of a finished session run until now', () => {
        const s = session(
            [{ type: IntervalType.WORK, startedAt: '2026-05-01T05:00:00Z' }],
            TrackingState.COMPLETED,
            '2026-05-01T06:00:00Z'
        );
        expect(TimesheetCalculatorService.calculateDayMetrics(null, [s], day, later).productionHours).toBe(1);
    });

    it('uses the shift length for overtime', () => {
        const a = att('2026-05-01T03:30:00Z', '2026-05-01T12:30:00Z', 540, 360); // 6h shift
        const m = TimesheetCalculatorService.calculateDayMetrics(a, [], day, later);
        expect(m.overtimeHours).toBe(3);
    });

    it('flags a missing check-out only after the local day has ended', () => {
        const a = att('2026-05-01T03:30:00Z', null);
        const m = TimesheetCalculatorService.calculateDayMetrics(a, [], day, later);
        const anomalies = TimesheetCalculatorService.detectAnomalies(m, a, [], [], day, later);
        expect(anomalies.map(x => x.type)).toContain(AnomalyType.MISSING_CHECKOUT);

        const duringDay = new Date('2026-05-01T10:00:00Z');
        const live = TimesheetCalculatorService.calculateDayMetrics(a, [], day, duringDay);
        expect(live.totalWorkHours).toBe(6.5); // 09:00 → 15:30 IST
        expect(TimesheetCalculatorService.detectAnomalies(live, a, [], [], day, duringDay).map(x => x.type))
            .not.toContain(AnomalyType.MISSING_CHECKOUT);
    });

    it('sums days with productivity from summed hours, not an average of percentages', () => {
        const total = TimesheetCalculatorService.sumMetrics([
            { ...TimesheetCalculatorService.zeroMetrics(), productionHours: 8, totalWorkHours: 8, productivityScore: 100 },
            { ...TimesheetCalculatorService.zeroMetrics(), productionHours: 0, totalWorkHours: 2, productivityScore: 0 },
        ]);
        expect(total.productivityScore).toBe(80); // 8 / 10, not (100 + 0) / 2
    });

    it('averages period health over active days instead of stacking every deduction', () => {
        const h = TimesheetCalculatorService.calculatePeriodHealth(
            [{ status: 'GOOD' as any, score: 100, flags: 0 }, { status: 'ATTENTION' as any, score: 60, flags: 2 }],
            2
        );
        expect(h.score).toBe(80);
        expect(h.flags).toBe(2);
    });
});
