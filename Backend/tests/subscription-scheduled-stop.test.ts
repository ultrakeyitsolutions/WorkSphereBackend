import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Types } from 'mongoose';

const subId = new Types.ObjectId();
const companyId = new Types.ObjectId().toString();
const adminId = new Types.ObjectId().toString();
const planId = new Types.ObjectId();

const state: { doc: any } = { doc: null };

const lean = (v: any) => ({ select: () => ({ lean: async () => v, limit: () => ({ lean: async () => (v ? [v] : []) }) }), lean: async () => v });

vi.mock('../src/modules/super-admin/subscriptions/subscription.model', () => ({
    Subscription: {
        findOne: vi.fn((filter: any) => {
            const d = state.doc;
            const statusOk = !filter?.status?.$in || filter.status.$in.includes(d?.status);
            const dueOk = !filter?.scheduledCancelAt || (d?.scheduledCancelAt && d.scheduledCancelAt <= filter.scheduledCancelAt.$lte);
            return lean(d && statusOk && dueOk ? d : null);
        }),
        find: vi.fn((filter: any) => {
            const d = state.doc;
            const due = d && filter.status.$in.includes(d.status) && d.scheduledCancelAt && d.scheduledCancelAt <= filter.scheduledCancelAt.$lte;
            return { select: () => ({ limit: () => ({ lean: async () => (due ? [d] : []) }), lean: async () => (due ? [d] : []) }) };
        }),
        updateOne: vi.fn(async (filter: any, update: any) => {
            const d = state.doc;
            if (!d || d.status !== filter.status) return { modifiedCount: 0 };
            Object.assign(d, update.$set);
            return { modifiedCount: 1 };
        }),
        findById: vi.fn(async () => state.doc),
    },
}));
vi.mock('../src/modules/super-admin/subscriptions/subscription-event.model', () => ({
    SubscriptionEvent: { create: vi.fn(async () => ({})) },
}));
vi.mock('../src/services/subscription-entitlement-sync.service', () => ({
    SubscriptionEntitlementSyncService: { sync: vi.fn(async () => {}) },
}));
const notifyMocks = vi.hoisted(() => ({ inApp: vi.fn(async () => {}), email: vi.fn(async () => {}) }));
vi.mock('../src/modules/super-admin/shared/company-recipients', () => ({
    companyRecipients: vi.fn(async () => [{ id: 'u1', email: 'admin@acme.com' }]),
}));
vi.mock('../src/modules/super-admin/shared/platform-messaging', () => ({
    deliverInAppNotifications: notifyMocks.inApp,
    sendPlatformEmail: notifyMocks.email,
}));

import { SubscriptionScheduledStopService } from '../src/modules/super-admin/subscriptions/subscription-scheduled-stop.service';
import { SubscriptionStatus } from '../src/modules/super-admin/subscriptions/subscription.types';
import { SubscriptionEntitlementSyncService } from '../src/services/subscription-entitlement-sync.service';

describe('SubscriptionScheduledStopService', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.doc = {
            _id: subId,
            companyId,
            planId,
            status: SubscriptionStatus.ACTIVE,
            scheduledCancelAt: null,
            scheduledCancelBy: adminId,
        };
    });
    afterEach(() => SubscriptionScheduledStopService.stop());

    it('stops immediately, syncs entitlements and notifies the company', async () => {
        const stopped = await SubscriptionScheduledStopService.executeStop(subId, { actorId: adminId, reason: 'Company closed' });
        expect(stopped).toBe(true);
        expect(state.doc.status).toBe(SubscriptionStatus.CANCELLED);
        expect(state.doc.cancelledAt).toBeInstanceOf(Date);
        expect(SubscriptionEntitlementSyncService.sync).toHaveBeenCalledTimes(1);
        expect(notifyMocks.email).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Your subscription has been stopped' }));
    });

    it('does not stop a scheduled subscription before its time', async () => {
        state.doc.scheduledCancelAt = new Date(Date.now() + 60_000);
        expect(await SubscriptionScheduledStopService.processDue()).toBe(0);
        expect(state.doc.status).toBe(SubscriptionStatus.ACTIVE);
    });

    it('stops a scheduled subscription once its time has passed, exactly once', async () => {
        state.doc.scheduledCancelAt = new Date(Date.now() - 1000);
        expect(await SubscriptionScheduledStopService.processDue()).toBe(1);
        expect(state.doc.status).toBe(SubscriptionStatus.CANCELLED);
        expect(state.doc.scheduledCancelAt).toBeNull();
        expect(await SubscriptionScheduledStopService.processDue()).toBe(0);
    });

    it('fires at the scheduled second via the armed timer', async () => {
        vi.useFakeTimers();
        try {
            const at = new Date(Date.now() + 3000);
            state.doc.scheduledCancelAt = at;
            SubscriptionScheduledStopService.armTimer(String(subId), at);
            await vi.advanceTimersByTimeAsync(2000);
            expect(state.doc.status).toBe(SubscriptionStatus.ACTIVE);
            await vi.advanceTimersByTimeAsync(1100);
            expect(state.doc.status).toBe(SubscriptionStatus.CANCELLED);
        } finally {
            vi.useRealTimers();
        }
    });
});
