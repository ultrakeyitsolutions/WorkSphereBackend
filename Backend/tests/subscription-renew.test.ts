import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';

const companyId = new Types.ObjectId().toString();
const adminId = new Types.ObjectId().toString();
const DAY = 24 * 60 * 60 * 1000;

const state: { sub: any } = { sub: null };

vi.mock('../src/modules/super-admin/subscriptions/subscription.model', () => ({
    Subscription: {
        findOne: vi.fn(() => ({ sort: async () => state.sub })),
        findById: vi.fn(async () => state.sub),
    },
}));
vi.mock('../src/modules/super-admin/subscriptions/subscription-event.model', () => ({
    SubscriptionEvent: { create: vi.fn(async () => ({})) },
}));
vi.mock('../src/services/subscription-entitlement-sync.service', () => ({
    SubscriptionEntitlementSyncService: { sync: vi.fn(async () => {}) },
}));
const notify = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/modules/super-admin/subscriptions/subscription-scheduled-stop.service', () => ({
    SubscriptionScheduledStopService: { notify, clearTimer: vi.fn(), armTimer: vi.fn(), executeStop: vi.fn() },
}));
vi.mock('../src/modules/super-admin/companies/company.model', () => ({
    Company: { updateOne: vi.fn(async () => ({})), findById: vi.fn() },
}));

import { SubscriptionService } from '../src/modules/super-admin/subscriptions/subscription.service';
import { SubscriptionStatus } from '../src/modules/super-admin/subscriptions/subscription.types';
import { SubscriptionEntitlementSyncService } from '../src/services/subscription-entitlement-sync.service';

const makeSub = (over: Record<string, unknown>) => ({
    _id: new Types.ObjectId(),
    companyId: new Types.ObjectId(companyId),
    planId: new Types.ObjectId(),
    status: SubscriptionStatus.CANCELLED,
    currentPeriodEnd: new Date(Date.now() + 20 * DAY),
    cancelAtPeriodEnd: false,
    scheduledCancelAt: null,
    cancelledAt: new Date(),
    save: vi.fn(async function (this: any) {
        return this;
    }),
    ...over,
});

describe('SubscriptionService.renewSubscription', () => {
    beforeEach(() => vi.clearAllMocks());

    it('stopped before the due date → reactivates until the ORIGINAL due date, no new period', async () => {
        const due = new Date(Date.now() + 20 * DAY);
        state.sub = makeSub({ currentPeriodEnd: due });

        const result = await SubscriptionService.renewSubscription(companyId, adminId);

        expect(result.outcome).toBe('RESUMED');
        expect(state.sub.status).toBe(SubscriptionStatus.ACTIVE);
        expect(state.sub.cancelledAt).toBeNull();
        expect(state.sub.currentPeriodEnd).toBe(due); // unchanged
        expect(result.activeUntil).toEqual(due);
        expect(SubscriptionEntitlementSyncService.sync).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(companyId, 'reactivated', due);
    });

    it('due date already passed → 402 payment required and the company is asked to renew', async () => {
        const ended = new Date(Date.now() - 2 * DAY);
        state.sub = makeSub({ currentPeriodEnd: ended, status: SubscriptionStatus.PAST_DUE });

        await expect(SubscriptionService.renewSubscription(companyId, adminId)).rejects.toMatchObject({
            statusCode: 402,
            errors: { code: 'PAYMENT_REQUIRED' },
        });
        expect(state.sub.status).toBe(SubscriptionStatus.PAST_DUE);
        expect(notify).toHaveBeenCalledWith(companyId, 'payment_required', ended);
    });

    it('already active with no stop pending → 409 with a clear message (not a 500)', async () => {
        state.sub = makeSub({ status: SubscriptionStatus.ACTIVE, cancelledAt: null });
        await expect(SubscriptionService.renewSubscription(companyId, adminId)).rejects.toMatchObject({ statusCode: 409 });
    });
});
