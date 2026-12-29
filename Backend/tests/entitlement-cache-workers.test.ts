/**
 * PR 10L: entitlement caches across server workers. Each worker keeps its own copy
 * (services/entitlement.service.ts); an invalidation in one is published over Redis and applied by
 * the others, for that company only. Two copies of the module stand for two workers, an in-memory
 * bus for Redis, and an in-memory store for the database. No hosted Redis.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

const bus = vi.hoisted(() => {
    const listeners = new Set<{ channel: string; handlers: Record<string, (...args: any[]) => void> }>();
    return {
        listeners,
        publish: (channel: string, message: string) => {
            for (const listener of listeners) if (listener.channel === channel) listener.handlers.message?.(channel, message);
            return Promise.resolve(1);
        },
    };
});

/** What the database holds: per company, a subscription status and whether CHAT is enabled. */
const store = vi.hoisted(() => ({
    companies: new Map<string, { status: string; chat: boolean }>(),
    reads: 0,
}));

vi.mock('../src/config/redis', () => ({
    getRedisClient: () => ({ status: 'ready', publish: bus.publish }),
    deleteKeysByPattern: async () => 0,
    createSubscriberConnection: () => {
        const listener = { channel: '', handlers: {} as Record<string, (...args: any[]) => void> };
        bus.listeners.add(listener);
        return {
            subscribe: (channel: string, done?: (err: unknown) => void) => { listener.channel = channel; done?.(null); },
            on: (event: string, handler: (...args: any[]) => void) => { listener.handlers[event] = handler; },
        };
    },
}));

const PLAN = { _id: 'plan-1', name: 'Plan', code: 'P', billingCycle: 'MONTHLY' };
const chain = (value: () => unknown) => {
    const q: any = { sort: () => q, populate: () => q, select: () => q, lean: () => Promise.resolve(value()), then: (r: any, j: any) => Promise.resolve(value()).then(r, j) };
    return q;
};
vi.mock('../src/modules/super-admin/subscriptions/subscription.model', () => ({
    Subscription: {
        findOne: (filter: any) => chain(() => {
            store.reads++;
            const c = store.companies.get(String(filter.companyId));
            if (!c) return null;
            if (filter.status?.$in && !filter.status.$in.includes(c.status)) return null;
            return { _id: `sub-${filter.companyId}`, companyId: filter.companyId, planId: PLAN, status: c.status, currentPeriodEnd: new Date(Date.now() + 864e5) };
        }),
        updateOne: () => Promise.resolve({}),
    },
}));
vi.mock('../src/modules/super-admin/features/features.model', () => ({
    Feature: {
        find: () => chain(() => [{ _id: 'f-chat', key: 'CHAT', name: 'Chat', type: 'BOOLEAN', isActive: true }]),
        findOne: () => chain(() => null),
    },
}));
vi.mock('../src/modules/super-admin/plan-features/plan-features.model', () => ({
    PlanFeature: {
        // The plan's CHAT entry follows the company that last read it (one plan per company here).
        find: () => chain(() => [{ planId: 'plan-1', featureId: 'f-chat', enabled: store.companies.get(current)?.chat ?? false, limitType: 'NONE', value: null }]),
        findOne: () => chain(() => null),
    },
}));
let current = '';
// The settings cache is not under test here (and its model must not be compiled twice).
vi.mock('../src/modules/super-admin/feature-overrides/feature-override.model', () => ({ FeatureOverride: { find: () => chain(() => []) }, OVERRIDE_MODES: [] }));
vi.mock('../src/modules/companyadmin/settings/feature-access.service', () => ({
    FeatureAccessService: { invalidateCache: () => {}, clearAllCache: () => {} },
}));

type Service = typeof import('../src/services/entitlement.service').EntitlementService;
async function startWorker(): Promise<Service> {
    vi.resetModules();
    const { EntitlementService } = await import('../src/services/entitlement.service');
    EntitlementService.initRedisSubscriber();
    return EntitlementService;
}
const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const has = (w: Service, company: string) => { current = company; return w.hasFeature(company, 'CHAT'); };

describe('entitlement caches across workers', () => {
    let one: Service;
    let two: Service;

    beforeEach(async () => {
        bus.listeners.clear();
        store.companies.clear();
        store.companies.set(A, { status: 'ACTIVE', chat: true });
        store.companies.set(B, { status: 'ACTIVE', chat: true });
        one = await startWorker();
        two = await startWorker();
        expect(one).not.toBe(two);
    });
    afterEach(() => vi.resetModules());

    it('each worker caches its own answer', async () => {
        expect(await has(one, A)).toBe(true);
        expect(await has(two, A)).toBe(true);
        store.companies.set(A, { status: 'CANCELLED', chat: true });
        const before = store.reads;
        expect(await has(one, A)).toBe(true);
        expect(await has(two, A)).toBe(true);
        expect(store.reads).toBe(before); // served from cache
    });

    it('an invalidation in one worker reaches the other, for that company only', async () => {
        for (const w of [one, two]) { expect(await has(w, A)).toBe(true); expect(await has(w, B)).toBe(true); }
        store.companies.set(A, { status: 'CANCELLED', chat: true });
        store.companies.set(B, { status: 'CANCELLED', chat: true });
        one.invalidateCache(A);
        expect(await has(one, A)).toBe(false);
        expect(await has(two, A)).toBe(false);
        // B was not invalidated: both workers still hold the earlier answer until its TTL.
        expect(await has(one, B)).toBe(true);
        expect(await has(two, B)).toBe(true);
    });

    it('a plan change (feature removed) is seen by every worker after one invalidation', async () => {
        expect(await has(two, A)).toBe(true);
        store.companies.set(A, { status: 'ACTIVE', chat: false });
        one.invalidateCache(A);
        expect(await has(two, A)).toBe(false);
    });

    it('a malformed message drops everything rather than keeping a stale answer', async () => {
        expect(await has(two, A)).toBe(true);
        store.companies.set(A, { status: 'CANCELLED', chat: true });
        await bus.publish('worksphere:entitlements_invalidated', 'not json');
        expect(await has(two, A)).toBe(false);
    });
});
