import { describe, it, expect } from 'vitest';
import { Types } from 'mongoose';
import {
    classifyTask,
    aggregateTasks,
    dueDayOf,
    classifyWorkload,
    ManagerAnalyticsContext,
} from '../src/modules/manager/services/manager-analytics.context';
import { normalizeReportType, csvCell } from '../src/modules/manager/services/manager-report.service';

const DONE = new Types.ObjectId();
const BLOCKED = new Types.ObjectId();
const REVIEW = new Types.ObjectId();
const CANCELLED = new Types.ObjectId();
const TODO = new Types.ObjectId();

const statuses: any = {
    completedIds: [DONE],
    cancelledIds: [CANCELLED],
    closedIds: [DONE, CANCELLED],
    inProgressIds: [],
    reviewIds: [REVIEW],
    blockedIds: [BLOCKED],
    nameById: new Map([
        [String(DONE), { name: 'Done', color: '' }],
        [String(BLOCKED), { name: 'Blocked', color: '' }],
        [String(REVIEW), { name: 'In Review', color: '' }],
        [String(CANCELLED), { name: 'Cancelled', color: '' }],
        [String(TODO), { name: 'To Do', color: '' }],
    ]),
};

// "Today" is 2026-11-20 in Asia/Kolkata; period = today.
const ctx = {
    timezone: 'Asia/Kolkata',
    todayYmd: '2026-11-20',
    statuses,
    range: {
        period: 'today',
        startDateStr: '2026-11-20',
        endDateStr: '2026-11-20',
        startDate: new Date('2026-11-19T18:30:00.000Z'),
        endDate: new Date('2026-11-20T18:29:59.999Z'),
        timezone: 'Asia/Kolkata',
        days: ['2026-11-20'],
    },
} as unknown as ManagerAnalyticsContext;

const task = (over: Record<string, unknown> = {}) => ({ _id: new Types.ObjectId(), statusId: TODO, progress: 0, ...over }) as any;

describe('manager analytics — task classification', () => {
    it('treats a task as completed from its status name (Status has no isCompleted field)', () => {
        const c = classifyTask(task({ statusId: DONE }), ctx);
        expect(c.isCompleted).toBe(true);
        expect(c.isOpen).toBe(false);
    });

    it('detects blocked and in-review states from status names', () => {
        expect(classifyTask(task({ statusId: BLOCKED }), ctx).state).toBe('blocked');
        expect(classifyTask(task({ statusId: REVIEW }), ctx).state).toBe('in_review');
        expect(classifyTask(task({ progress: 40 }), ctx).state).toBe('in_progress');
        expect(classifyTask(task(), ctx).state).toBe('not_started');
    });

    it('keeps the calendar day of date-only due dates (stored as UTC midnight)', () => {
        expect(dueDayOf(new Date('2026-11-20T00:00:00.000Z'), 'America/New_York')).toBe('2026-11-20');
        expect(dueDayOf(new Date('2026-11-20T20:00:00.000Z'), 'Asia/Kolkata')).toBe('2026-11-21');
    });

    it('is not overdue on its due day, overdue the day after', () => {
        expect(classifyTask(task({ dueDate: new Date('2026-11-20T00:00:00Z') }), ctx).isOverdue).toBe(false);
        const c = classifyTask(task({ dueDate: new Date('2026-11-18T00:00:00Z') }), ctx);
        expect(c.isOverdue).toBe(true);
        expect(c.daysOverdue).toBe(2);
    });

    it('counts completion on the due day as on time', () => {
        const c = classifyTask(
            task({ statusId: DONE, dueDate: new Date('2026-11-20T00:00:00Z'), completedDate: new Date('2026-11-20T12:00:00Z') }),
            ctx
        );
        expect(c.onTime).toBe(true);
        const late = classifyTask(
            task({ statusId: DONE, dueDate: new Date('2026-11-19T00:00:00Z'), completedDate: new Date('2026-11-20T06:00:00Z') }),
            ctx
        );
        expect(late.onTime).toBe(false);
    });

    it('flags URGENT priority or CRITICAL criticality as critical', () => {
        expect(classifyTask(task({ priority: 'URGENT' }), ctx).isCritical).toBe(true);
        expect(classifyTask(task({ criticality: 'CRITICAL' }), ctx).isCritical).toBe(true);
        expect(classifyTask(task({ priority: 'HIGH' }), ctx).isCritical).toBe(false);
    });
});

describe('manager analytics — aggregation', () => {
    it('aggregates snapshot and period metrics consistently', () => {
        const list = [
            task({ statusId: DONE, dueDate: new Date('2026-11-20T00:00:00Z'), completedDate: new Date('2026-11-20T05:00:00Z') }),
            task({ statusId: DONE, dueDate: new Date('2026-11-18T00:00:00Z'), completedDate: new Date('2026-11-20T05:00:00Z') }),
            task({ statusId: BLOCKED }),
            task({ dueDate: new Date('2026-11-15T00:00:00Z') }),
            task({ dueDate: new Date('2026-11-20T00:00:00Z'), progress: 10 }),
            task({ statusId: CANCELLED }),
        ].map((t) => classifyTask(t, ctx));

        const a = aggregateTasks(list.filter((c) => !c.isCancelled), ctx);
        expect(a.total).toBe(5);
        expect(a.completed).toBe(2);
        expect(a.open).toBe(3);
        expect(a.blocked).toBe(1);
        expect(a.overdue).toBe(1);
        expect(a.dueToday).toBe(1);
        expect(a.completedInPeriod).toBe(2);
        expect(a.completedOnTime).toBe(1);
        expect(a.completedLate).toBe(1);
        expect(a.onTimeRate).toBe(50);
        expect(a.completionRate).toBe(40);
    });

    it('returns null on-time rate when nothing with a due date was delivered', () => {
        const a = aggregateTasks([classifyTask(task(), ctx)], ctx);
        expect(a.onTimeRate).toBeNull();
    });

    it('classifies workload with the shared thresholds', () => {
        expect(classifyWorkload(11, 0)).toBe('overloaded');
        expect(classifyWorkload(5, 4)).toBe('overloaded');
        expect(classifyWorkload(5, 0)).toBe('balanced');
        expect(classifyWorkload(1, 0)).toBe('under_capacity');
    });
});

describe('manager reports — export helpers', () => {
    it('accepts the report names the frontend sends', () => {
        expect(normalizeReportType('tasks')).toBe('TASK_MANAGEMENT');
        expect(normalizeReportType('workload')).toBe('WORKLOAD_DISTRIBUTION');
        expect(normalizeReportType('escalations')).toBe('ESCALATION_COMPLIANCE');
        expect(normalizeReportType('activity')).toBe('TEAM_ACTIVITY');
        expect(normalizeReportType('deadlines')).toBe('DEADLINE_DELIVERY');
        expect(normalizeReportType('summary')).toBe('MANAGEMENT_SUMMARY');
        expect(normalizeReportType('TEAM_PERFORMANCE')).toBe('TEAM_PERFORMANCE');
        expect(normalizeReportType('nope')).toBeNull();
    });

    it('escapes CSV cells and neutralises formula injection', () => {
        expect(csvCell('a,b')).toBe('"a,b"');
        expect(csvCell('say "hi"')).toBe('"say ""hi"""');
        expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
        expect(csvCell('-5')).toBe('-5');
        expect(csvCell(null)).toBe('');
    });
});
