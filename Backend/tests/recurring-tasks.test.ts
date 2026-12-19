import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';
import { computeNextOccurrence } from '../src/modules/tasks/recurrence.util';

// ─── Scheduler mocks ─────────────────────────────────────────────────────────
const m = vi.hoisted(() => ({
    find: vi.fn(),
    updateOne: vi.fn(),
    createInstance: vi.fn(),
    hasFeature: vi.fn(),
}));

vi.mock('../src/modules/tasks/recurring-rule.model', () => ({
    RecurringRule: { find: m.find, updateOne: m.updateOne },
}));
vi.mock('../src/modules/tasks/task.service', () => ({
    TaskService: { createRecurringInstance: m.createInstance },
}));
vi.mock('../src/services/entitlement.service', () => ({
    EntitlementService: { hasFeature: m.hasFeature },
}));

import { RecurringTaskScheduler } from '../src/modules/tasks/recurring-task.scheduler';

const d = (s: string) => new Date(s);

describe('computeNextOccurrence', () => {
    it('daily every 2 days keeps the start time of day', () => {
        const rule = { pattern: 'DAILY', repeatEvery: 2, startDateTime: d('2026-01-01T09:30:00Z') };
        expect(computeNextOccurrence(rule, d('2026-01-01T09:30:00Z'))).toEqual(d('2026-01-03T09:30:00Z'));
        expect(computeNextOccurrence(rule, d('2026-01-04T00:00:00Z'))).toEqual(d('2026-01-05T09:30:00Z'));
    });

    it('returns the start itself when asked before the start', () => {
        const rule = { pattern: 'WEEKLY', repeatEvery: 1, startDateTime: d('2026-03-10T08:00:00Z') };
        expect(computeNextOccurrence(rule, d('2026-03-01T00:00:00Z'))).toEqual(d('2026-03-10T08:00:00Z'));
    });

    it('weekly every 2 weeks', () => {
        const rule = { pattern: 'WEEKLY', repeatEvery: 2, startDateTime: d('2026-03-02T08:00:00Z') };
        expect(computeNextOccurrence(rule, d('2026-03-02T08:00:00Z'))).toEqual(d('2026-03-16T08:00:00Z'));
    });

    it('weekly on chosen weekdays (Mon=1, Thu=4)', () => {
        const rule = { pattern: 'WEEKLY', repeatEvery: 1, daysOfWeek: [1, 4], startDateTime: d('2026-03-02T08:00:00Z') }; // Monday
        expect(computeNextOccurrence(rule, d('2026-03-02T08:00:00Z'))).toEqual(d('2026-03-05T08:00:00Z')); // Thursday
        expect(computeNextOccurrence(rule, d('2026-03-05T08:00:00Z'))).toEqual(d('2026-03-09T08:00:00Z')); // next Monday
    });

    it('monthly on the 31st falls back to the last day of shorter months', () => {
        const rule = { pattern: 'MONTHLY', repeatEvery: 1, startDateTime: d('2026-01-31T10:00:00Z') };
        expect(computeNextOccurrence(rule, d('2026-01-31T10:00:00Z'))).toEqual(d('2026-02-28T10:00:00Z'));
        expect(computeNextOccurrence(rule, d('2026-02-28T10:00:00Z'))).toEqual(d('2026-03-31T10:00:00Z'));
    });

    it('yearly', () => {
        const rule = { pattern: 'YEARLY', repeatEvery: 1, startDateTime: d('2025-06-15T00:00:00Z') };
        expect(computeNextOccurrence(rule, d('2026-07-01T00:00:00Z'))).toEqual(d('2027-06-15T00:00:00Z'));
    });

    it('stops after the end date and after maxOccurrences', () => {
        const base = { pattern: 'DAILY', repeatEvery: 1, startDateTime: d('2026-01-01T00:00:00Z') };
        expect(computeNextOccurrence({ ...base, endDateTime: d('2026-01-02T12:00:00Z') }, d('2026-01-02T00:00:00Z'))).toBeNull();
        expect(computeNextOccurrence({ ...base, maxOccurrences: 3, occurrenceCount: 3 }, d('2026-01-01T00:00:00Z'))).toBeNull();
    });
});

describe('RecurringTaskScheduler.processDue', () => {
    const now = d('2026-05-10T12:00:00Z');
    const rule = {
        _id: new Types.ObjectId(),
        companyId: new Types.ObjectId(),
        projectId: new Types.ObjectId(),
        pattern: 'DAILY',
        repeatEvery: 1,
        startDateTime: d('2026-05-01T09:00:00Z'),
        nextOccurrence: d('2026-05-07T09:00:00Z'), // missed for 3 days
        occurrenceCount: 6,
        isActive: true,
    };

    const findChain = (rows: any[]) => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }), limit: () => ({ lean: async () => [] }) });

    beforeEach(() => {
        vi.clearAllMocks();
        m.hasFeature.mockResolvedValue(true);
        m.createInstance.mockResolvedValue({ _id: new Types.ObjectId() });
        m.find.mockImplementation((q: any) => (q.$or ? { limit: () => ({ lean: async () => [] }) } : findChain([rule])));
    });

    it('creates ONE task for missed occurrences and schedules the next future date', async () => {
        m.updateOne.mockResolvedValue({ modifiedCount: 1 });

        expect(await RecurringTaskScheduler.processDue(now)).toBe(1);
        expect(m.createInstance).toHaveBeenCalledTimes(1);
        const [, setArg] = m.updateOne.mock.calls[0];
        expect(setArg.$set.nextOccurrence).toEqual(d('2026-05-11T09:00:00Z'));
        expect(setArg.$inc).toEqual({ occurrenceCount: 1 });
    });

    it('does nothing when another server already claimed the occurrence', async () => {
        m.updateOne.mockResolvedValue({ modifiedCount: 0 });
        expect(await RecurringTaskScheduler.processDue(now)).toBe(0);
        expect(m.createInstance).not.toHaveBeenCalled();
    });

    it('skips (but keeps) the rule when the plan no longer includes recurring tasks', async () => {
        m.hasFeature.mockResolvedValue(false);
        m.updateOne.mockResolvedValue({ modifiedCount: 1 });
        expect(await RecurringTaskScheduler.processDue(now)).toBe(0);
        expect(m.createInstance).not.toHaveBeenCalled();
        expect(m.updateOne.mock.calls[0][1].$set.isActive).toBe(true);
    });

    it('stops the rule when its project is gone', async () => {
        m.updateOne.mockResolvedValue({ modifiedCount: 1 });
        m.createInstance.mockResolvedValue(null);
        await RecurringTaskScheduler.processDue(now);
        expect(m.updateOne).toHaveBeenLastCalledWith({ _id: rule._id }, { $set: { isActive: false, nextOccurrence: null } });
    });
});
