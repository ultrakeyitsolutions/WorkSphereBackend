import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';
import {
    resolveRange,
    sumBreakMinutes,
    encodeCursor,
    decodeCursor,
    csvCell,
    toCsv,
    ratio,
} from '../src/modules/companyadmin/detailed-monitoring/detailed-monitoring.utils';
import { DetailedMonitoringService } from '../src/modules/companyadmin/detailed-monitoring/detailed-monitoring.service';
import { MonitoringAlert } from '../src/modules/companyadmin/live-monitoring/models/monitoring-alert.model';
import { MonitoringAlertService } from '../src/modules/companyadmin/live-monitoring/services/monitoring-alert.service';
import { MonitoringActivity } from '../src/modules/companyadmin/live-monitoring/models/monitoring-activity.model';
import CompanyMember from '../src/modules/companyadmin/invitations/company-member.model';
import { TimezoneUtils } from '../src/modules/attendance/utils/timezone.utils';

const companyId = new Types.ObjectId().toString();
const employeeId = new Types.ObjectId().toString();
const adminId = new Types.ObjectId().toString();

/** Chainable mongoose query mock resolving to `value`. */
const chain = (value: unknown) => {
    const q: any = {};
    for (const k of ['populate', 'select', 'sort', 'skip', 'limit']) q[k] = vi.fn(() => q);
    q.lean = vi.fn().mockResolvedValue(value);
    return q;
};

beforeEach(() => {
    vi.restoreAllMocks();
});

describe('Date ranges use the company timezone', () => {
    // 20:00 UTC on 8 Dec is already 9 Dec 01:30 in India
    const now = new Date('2026-12-08T20:00:00Z');

    it('TODAY is the company day, not the UTC day', () => {
        const r = resolveRange('Asia/Kolkata', 'TODAY', undefined, undefined, now);
        expect(r.startDate).toBe('2026-12-09');
        expect(r.endDate).toBe('2026-12-09');
        expect(r.start.toISOString()).toBe('2026-12-08T18:30:00.000Z');
        expect(r.end.toISOString()).toBe('2026-12-09T18:29:59.999Z');
        expect(r.days).toEqual(['2026-12-09']);
    });

    it('LAST_7_DAYS includes today and has 7 days', () => {
        const r = resolveRange('Asia/Kolkata', 'LAST_7_DAYS', undefined, undefined, now);
        expect(r.startDate).toBe('2026-12-03');
        expect(r.days).toHaveLength(7);
    });

    it('LAST_MONTH is the full previous calendar month', () => {
        const r = resolveRange('Asia/Kolkata', 'LAST_MONTH', undefined, undefined, now);
        expect(r.startDate).toBe('2026-11-01');
        expect(r.endDate).toBe('2026-11-30');
    });

    it('custom dates are used, swapped when reversed, and capped at a year', () => {
        const r = resolveRange('UTC', 'CUSTOM', '2026-12-05', '2026-12-01', now);
        expect([r.startDate, r.endDate]).toEqual(['2026-12-01', '2026-12-05']);
        const long = resolveRange('UTC', 'CUSTOM', '2020-01-01', '2026-12-01', now);
        expect(long.days).toHaveLength(366);
        expect(long.endDate).toBe('2026-12-01');
    });

    it('custom without valid dates falls back instead of failing', () => {
        const r = resolveRange('UTC', 'CUSTOM', 'bad', undefined, now);
        expect(r.preset).toBe('LAST_7_DAYS');
    });

    it('EMPLOYMENT runs from joining date to today while still employed, with no one-year cap', () => {
        const r = resolveRange('Asia/Kolkata', 'EMPLOYMENT', undefined, undefined, now, {
            employment: { startDate: '2021-03-15', endDate: '2026-12-09' },
        });
        expect(r.preset).toBe('EMPLOYMENT');
        expect([r.startDate, r.endDate]).toEqual(['2021-03-15', '2026-12-09']);
        expect(r.days.length).toBeGreaterThan(366);
    });

    it('EMPLOYMENT stops at the leaving date and never goes past today', () => {
        const left = resolveRange('UTC', 'EMPLOYMENT', undefined, undefined, now, { employment: { startDate: '2022-01-10', endDate: '2024-06-30' } });
        expect([left.startDate, left.endDate]).toEqual(['2022-01-10', '2024-06-30']);
        const future = resolveRange('UTC', 'EMPLOYMENT', undefined, undefined, now, { employment: { startDate: '2026-12-01', endDate: '2027-05-01' } });
        expect(future.endDate).toBe('2026-12-08');
    });

    it('EMPLOYMENT without employment dates falls back to the last 30 days', () => {
        const r = resolveRange('UTC', 'EMPLOYMENT', undefined, undefined, now);
        expect(r.preset).toBe('LAST_30_DAYS');
        expect(r.days).toHaveLength(30);
    });

    it('exports can lift the one-year cap on custom dates', () => {
        const r = resolveRange('UTC', 'CUSTOM', '2020-01-01', '2026-12-01', now, { maxDays: 366 * 40 });
        expect(r.startDate).toBe('2020-01-01');
    });
});

describe('Whole-employment activity export', () => {
    it('covers joining → leaving date and is not cut at 90 days or 5,000 rows', async () => {
        const member = {
            userId: { _id: employeeId, name: 'Asha Rao', email: 'a@x.test', createdAt: new Date('2020-01-01T00:00:00Z') },
            status: 'INACTIVE',
            joinedAt: new Date('2021-03-15T05:00:00Z'),
            leftAt: new Date('2024-06-30T10:00:00Z'),
        };
        vi.spyOn(CompanyMember, 'findOne').mockReturnValue(chain(member) as any);
        vi.spyOn(TimezoneUtils, 'getCompanyTimezone').mockResolvedValue('Asia/Kolkata');

        const mk = (i: number) => ({
            _id: new Types.ObjectId(),
            companyId,
            employeeId,
            eventType: 'task.updated',
            summary: `Event ${i}`,
            occurredAt: new Date(Date.UTC(2024, 5, 1) - i * 60_000),
        });
        const first = Array.from({ length: 2000 }, (_, i) => mk(i));
        const second = Array.from({ length: 3500 - 2000 }, (_, i) => mk(2000 + i));
        const third: any[] = [];
        const pages = [first, second.concat(Array.from({ length: 500 }, (_, i) => mk(3500 + i))), third];
        const find = vi.spyOn(MonitoringActivity, 'find').mockImplementation((() => chain(pages.shift() ?? [])) as any);

        const res = await DetailedMonitoringService.exportEmployeeReport(companyId, employeeId, {
            type: 'ACTIVITY',
            format: 'json',
            dateRange: 'EMPLOYMENT',
        });
        expect(res.filename).toContain('2021-03-15_to_2024-06-30');
        expect(JSON.parse(res.content)).toHaveLength(4000);

        const filter: any = find.mock.calls[0][0];
        expect(filter.occurredAt.$gte.toISOString()).toBe('2021-03-14T18:30:00.000Z');
        expect(filter.occurredAt.$lte.toISOString()).toBe('2024-06-30T18:29:59.999Z');
        // The next batch continues after the last row of the previous one (keyset paging).
        expect((find.mock.calls[1][0] as any).$and).toBeDefined();
    });
});

describe('Break time comes from real break events', () => {
    it('pairs start/end and counts an open break until the given time', () => {
        const res = sumBreakMinutes(
            [
                { type: 'BREAK_START', timestamp: '2026-12-09T05:00:00Z' },
                { type: 'BREAK_END', timestamp: '2026-12-09T05:20:00Z' },
                { type: 'BREAK_START', timestamp: '2026-12-09T08:00:00Z' },
            ],
            new Date('2026-12-09T08:10:00Z')
        );
        expect(res).toMatchObject({ minutes: 30, count: 2, isOnBreak: true });
    });

    it('ignores a stray end and an open break with no end time', () => {
        const res = sumBreakMinutes(
            [
                { type: 'BREAK_END', timestamp: '2026-12-09T04:00:00Z' },
                { type: 'BREAK_START', timestamp: '2026-12-09T05:00:00Z' },
            ],
            null
        );
        expect(res.minutes).toBe(0);
        expect(res.isOnBreak).toBe(true);
    });
});

describe('Helpers', () => {
    it('timeline cursor round-trips and rejects junk', () => {
        const id = new Types.ObjectId().toString();
        const at = new Date('2026-12-09T10:00:00Z');
        expect(decodeCursor(encodeCursor(at, id))).toEqual({ at, id });
        expect(decodeCursor('nonsense')).toBeNull();
        expect(decodeCursor(undefined)).toBeNull();
    });

    it('CSV cells are quoted and protected from formulas', () => {
        expect(csvCell('Doe, John')).toBe('"Doe, John"');
        expect(csvCell('say "hi"')).toBe('"say ""hi"""');
        expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
        expect(csvCell(-5)).toBe('-5');
        expect(csvCell(null)).toBe('');
        expect(toCsv(['a'], [['x']]).startsWith('﻿')).toBe(true);
    });

    it('rates are null when there is nothing to measure', () => {
        expect(ratio(0, 0)).toBeNull();
        expect(ratio(3, 4)).toBe(75);
    });
});

describe('Employee must belong to the company', () => {
    it('returns a clear 404 for someone outside the company', async () => {
        vi.spyOn(CompanyMember, 'findOne').mockReturnValue(chain(null) as any);
        vi.spyOn(TimezoneUtils, 'getCompanyTimezone').mockResolvedValue('Asia/Kolkata');
        await expect(DetailedMonitoringService.getEmployeeTimeline(companyId, employeeId)).rejects.toMatchObject({
            statusCode: 404,
        });
    });

    it('rejects an invalid id without querying', async () => {
        const spy = vi.spyOn(CompanyMember, 'findOne');
        await expect(DetailedMonitoringService.getEmployeeProfile(companyId, 'abc')).rejects.toMatchObject({ statusCode: 404 });
        expect(spy).not.toHaveBeenCalled();
    });
});

describe('Timeline paging follows the sort order', () => {
    it('uses occurredAt + id in the cursor and returns the next cursor', async () => {
        vi.spyOn(CompanyMember, 'findOne').mockReturnValue(chain({ userId: { _id: employeeId, name: 'A' } }) as any);
        vi.spyOn(TimezoneUtils, 'getCompanyTimezone').mockResolvedValue('UTC');
        const docs = [0, 1, 2].map((i) => ({
            _id: new Types.ObjectId(),
            eventType: 'task.started',
            summary: `e${i}`,
            occurredAt: new Date(Date.UTC(2026, 11, 9, 10 - i)),
            actorId: new Types.ObjectId(employeeId),
        }));
        const find = vi.spyOn(MonitoringActivity, 'find').mockReturnValue(chain(docs) as any);

        const cursorId = new Types.ObjectId().toString();
        const res = await DetailedMonitoringService.getEmployeeTimeline(companyId, employeeId, {
            limit: 2,
            cursor: encodeCursor(new Date('2026-12-09T12:00:00Z'), cursorId),
            category: 'task',
        });

        const filter = find.mock.calls[0][0] as any;
        const cursorPart = filter.$and.find((p: any) => p.$or && p.$or[0]?.occurredAt);
        expect(cursorPart.$or[0].occurredAt.$lt.toISOString()).toBe('2026-12-09T12:00:00.000Z');
        expect(String(cursorPart.$or[1]._id.$lt)).toBe(cursorId);
        expect(res.items).toHaveLength(2);
        expect(res.hasMore).toBe(true);
        expect(res.items[0].isSelf).toBe(true);
        expect(decodeCursor(res.nextCursor!)!.id).toBe(String(docs[1]._id));
    });
});

describe('Alert actions have clear rules', () => {
    const alertId = new Types.ObjectId().toString();

    it('refuses to change a resolved alert', async () => {
        vi.spyOn(MonitoringAlert, 'findOne').mockReturnValue(chain({ status: 'RESOLVED' }) as any);
        await expect(DetailedMonitoringService.updateAlert(companyId, alertId, adminId, 'acknowledge')).rejects.toMatchObject({
            statusCode: 409,
        });
    });

    it('refuses to acknowledge twice but allows resolving an acknowledged alert', async () => {
        vi.spyOn(MonitoringAlert, 'findOne').mockReturnValue(chain({ status: 'ACKNOWLEDGED' }) as any);
        await expect(DetailedMonitoringService.updateAlert(companyId, alertId, adminId, 'acknowledge')).rejects.toMatchObject({
            statusCode: 409,
        });
        const resolve = vi.spyOn(MonitoringAlertService, 'resolveAlert').mockResolvedValue({ id: alertId, status: 'RESOLVED' } as any);
        const out = await DetailedMonitoringService.updateAlert(companyId, alertId, adminId, 'resolve', 'done');
        expect(out.status).toBe('RESOLVED');
        expect(resolve).toHaveBeenCalledWith(companyId, alertId, adminId, 'done', undefined);
    });

    it('returns 404 for an alert from another company', async () => {
        vi.spyOn(MonitoringAlert, 'findOne').mockReturnValue(chain(null) as any);
        await expect(DetailedMonitoringService.updateAlert(companyId, alertId, adminId, 'resolve')).rejects.toMatchObject({
            statusCode: 404,
        });
    });
});
