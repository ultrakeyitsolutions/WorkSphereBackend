import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';

const COMPANY = new Types.ObjectId().toString();
const ADMIN = new Types.ObjectId().toString();
const SUPER = new Types.ObjectId().toString();
const ANNUAL = { _id: new Types.ObjectId(), name: 'Annual', price: 10000, billingCycle: 'YEARLY', isActive: true, isArchived: false };
const MONTHLY = { _id: new Types.ObjectId(), name: 'Monthly', price: 4020, billingCycle: 'MONTHLY', isActive: true, isArchived: false };
const PREMIUM = { _id: new Types.ObjectId(), name: 'Premium', price: 20000, billingCycle: 'YEARLY', isActive: true, isArchived: false };
const plans: Record<string, any> = { [String(ANNUAL._id)]: ANNUAL, [String(MONTHLY._id)]: MONTHLY, [String(PREMIUM._id)]: PREMIUM };

const s = vi.hoisted(() => ({
    running: null as any,
    pending: null as any,
    stored: null as any,
    created: [] as any[],
    events: [] as any[],
    changePlan: vi.fn(),
}));

vi.mock('../src/modules/super-admin/subscriptions/plan-upgrade-request.model', () => ({
    PlanUpgradeRequest: {
        findOne: vi.fn((filter: any) => {
            if (filter.status === 'PENDING' && filter.kind) return { lean: async () => s.pending };
            return Promise.resolve(s.stored);
        }),
        create: vi.fn(async (doc: any) => {
            const d = { _id: new Types.ObjectId(), ...doc };
            s.created.push(d);
            return d;
        }),
        find: vi.fn(() => ({ sort: () => ({ limit: () => ({ populate: function () { return this; }, lean: async () => [] }) }) })),
    },
}));
vi.mock('../src/modules/super-admin/subscriptions/subscription.service', () => ({
    SubscriptionService: {
        getRunningPaidPlan: vi.fn(async () => s.running),
        classifyPlanChange: (cur: any, tgt: any) =>
            String(cur._id) === String(tgt._id) ? 'SAME' : tgt.price < cur.price ? 'DOWNGRADE' : 'UPGRADE',
        assertWithinPlanLimits: vi.fn(async () => undefined),
        getActiveSubscriptionDocument: vi.fn(async () => s.running?.sub ?? { _id: new Types.ObjectId(), status: 'ACTIVE' }),
        changePlan: s.changePlan,
    },
}));
vi.mock('../src/modules/super-admin/subscriptions/subscription-event.model', () => ({
    SubscriptionEvent: { create: vi.fn(async (e: any) => s.events.push(e)) },
}));
vi.mock('../src/modules/super-admin/plans/plans.model', () => ({
    Plan: { findById: vi.fn((id: any) => ({ lean: async () => plans[String(id)] ?? null })) },
}));
vi.mock('../src/modules/super-admin/companies/company.model', () => ({
    Company: { findById: vi.fn(() => ({ lean: async () => ({ name: 'Acme' }) })) },
}));
vi.mock('../src/modules/audit-logs/audit-log.service', () => ({ AuditLogService: { log: vi.fn(async () => undefined) } }));
vi.mock('../src/modules/super-admin/notifications/super-admin-notification.service.js', () => ({
    SuperAdminNotificationService: { dispatch: vi.fn(async () => []) },
}));
vi.mock('../src/modules/payments/services/payment-outbox.service.js', () => ({
    PaymentOutboxService: { enqueueJob: vi.fn(async () => undefined) },
}));

import { PlanChangeRequestService } from '../src/modules/super-admin/subscriptions/plan-change-request.service';

const REASON = 'We are cutting the team down to five people this quarter.';

describe('PlanChangeRequestService', () => {
    beforeEach(() => {
        s.running = { sub: { _id: new Types.ObjectId(), status: 'ACTIVE' }, plan: ANNUAL };
        s.pending = null;
        s.stored = null;
        s.created = [];
        s.events = [];
        s.changePlan.mockReset();
    });

    it('records a downgrade request with the reason and logs it in history', async () => {
        const { request } = await PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(MONTHLY._id), REASON);
        expect(request).toMatchObject({ kind: 'DOWNGRADE', status: 'PENDING', message: REASON });
        expect(String(request.currentPlanId)).toBe(String(ANNUAL._id));
        expect(s.events[0]).toMatchObject({ type: 'PLAN_CHANGE_REQUESTED', metadata: expect.objectContaining({ reason: REASON, source: 'COMPANY' }) });
        expect(s.changePlan).not.toHaveBeenCalled();
    });

    it('needs a real reason', async () => {
        await expect(PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(MONTHLY._id), 'pls')).rejects.toThrow(/why you need to downgrade/);
    });

    it('refuses upgrades and same-plan requests', async () => {
        await expect(PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(PREMIUM._id), REASON)).rejects.toThrow(/upgrade/);
        await expect(PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(ANNUAL._id), REASON)).rejects.toThrow(/already on/);
    });

    it('refuses when no paid plan is running (they can just buy the plan)', async () => {
        s.running = null;
        await expect(PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(MONTHLY._id), REASON)).rejects.toThrow(/no running paid plan/);
    });

    it('allows only one pending request at a time', async () => {
        s.pending = { _id: new Types.ObjectId(), status: 'PENDING' };
        await expect(PlanChangeRequestService.requestDowngrade(COMPANY, ADMIN, String(MONTHLY._id), REASON)).rejects.toThrow(/already have a downgrade request/);
    });

    const pendingDoc = () => ({
        _id: new Types.ObjectId(),
        companyId: new Types.ObjectId(COMPANY),
        requestedById: new Types.ObjectId(ADMIN),
        currentPlanId: ANNUAL._id,
        targetPlanId: MONTHLY._id,
        kind: 'DOWNGRADE',
        message: REASON,
        status: 'PENDING',
        save: vi.fn(async () => undefined),
    });

    it('super admin approves now: plan changes immediately and history notes the approval', async () => {
        s.stored = pendingDoc();
        await PlanChangeRequestService.approve(COMPANY, String(s.stored._id), SUPER, { immediate: true, note: 'OK' });
        expect(s.changePlan).toHaveBeenCalledWith(COMPANY, String(MONTHLY._id), SUPER, true, expect.stringContaining(REASON));
        expect(s.stored).toMatchObject({ status: 'APPROVED', resolution: 'IMMEDIATE', reviewNote: 'OK' });
        expect(s.events.at(-1)).toMatchObject({ type: 'PLAN_CHANGE_REQUEST_APPROVED', metadata: expect.objectContaining({ immediate: true }) });
    });

    it('super admin approves for period end: plan is scheduled, not switched', async () => {
        s.stored = pendingDoc();
        await PlanChangeRequestService.approve(COMPANY, String(s.stored._id), SUPER, { immediate: false });
        expect(s.changePlan).toHaveBeenCalledWith(COMPANY, String(MONTHLY._id), SUPER, false, expect.any(String));
        expect(s.stored.resolution).toBe('SCHEDULED');
    });

    it('super admin declines with a reason; the plan is untouched', async () => {
        s.stored = pendingDoc();
        await PlanChangeRequestService.reject(COMPANY, String(s.stored._id), SUPER, 'Annual plans are non-refundable.');
        expect(s.changePlan).not.toHaveBeenCalled();
        expect(s.stored).toMatchObject({ status: 'REJECTED', rejectionReason: 'Annual plans are non-refundable.' });
        expect(s.events.at(-1).type).toBe('PLAN_CHANGE_REQUEST_REJECTED');
    });

    it('cannot act twice on the same request', async () => {
        s.stored = { ...pendingDoc(), status: 'APPROVED' };
        await expect(PlanChangeRequestService.reject(COMPANY, String(s.stored._id), SUPER, 'Not possible')).rejects.toThrow(/already approved/);
    });

    it('company can withdraw a pending request', async () => {
        s.stored = pendingDoc();
        await PlanChangeRequestService.withdraw(COMPANY, ADMIN, String(s.stored._id));
        expect(s.stored.status).toBe('WITHDRAWN');
        expect(s.events.at(-1).type).toBe('PLAN_CHANGE_REQUEST_WITHDRAWN');
    });
});
