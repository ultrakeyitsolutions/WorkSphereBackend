/**
 * The company-role membership cache across server workers. Each worker keeps its own
 * copy (services/auth-context-cache.service.ts); an eviction in one is published over
 * Redis and applied by the others. Two copies of the module stand for two workers, and
 * an in-memory bus stands for Redis.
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
        reconnect: () => { for (const listener of listeners) listener.handlers.ready?.(); },
    };
});

vi.mock('../src/config/redis', () => ({
    getRedisClient: () => ({ status: 'ready', publish: bus.publish }),
    createSubscriberConnection: () => {
        const listener = { channel: '', handlers: {} as Record<string, (...args: any[]) => void> };
        bus.listeners.add(listener);
        return {
            subscribe: async (channel: string) => { listener.channel = channel; },
            on: (event: string, handler: (...args: any[]) => void) => { listener.handlers[event] = handler; },
        };
    },
}));

type Cache = typeof import('../src/services/auth-context-cache.service').AuthContextCache;

async function startWorker(): Promise<Cache> {
    vi.resetModules();
    const { AuthContextCache } = await import('../src/services/auth-context-cache.service');
    AuthContextCache.initRedisSubscriber();
    return AuthContextCache;
}

const USER = '0123456789abcdef01234567';
const OTHER_USER = '0123456789abcdef01234568';
const COMPANY_A = 'abcdef0123456789abcdef01';
const COMPANY_B = 'abcdef0123456789abcdef02';
const ADMIN_HERE = { memberStatus: 'ACTIVE', memberType: 'EMPLOYEE', tenantRole: 'COMPANY_ADMIN', isOwner: false };

describe('company-role cache across workers', () => {
    let first: Cache;
    let second: Cache;
    const store = (worker: Cache, userId: string, companyId: string) =>
        worker.setMembershipFacts(userId, companyId, ADMIN_HERE, worker.epoch());

    beforeEach(async () => {
        // As in production: the cache is off under tests otherwise.
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('VITEST', '');
        bus.listeners.clear();
        first = await startWorker();
        second = await startWorker();
        expect(first).not.toBe(second);
        expect(second.enabled()).toBe(true);
    });
    afterEach(() => vi.unstubAllEnvs());

    it('a change to a person in one worker drops their entries in every worker, in every company', () => {
        store(second, USER, COMPANY_A);
        store(second, USER, COMPANY_B);
        store(second, OTHER_USER, COMPANY_A);
        first.invalidateUser(USER); // e.g. their role, membership or tenant membership changed
        expect(second.getMembershipFacts(USER, COMPANY_A)).toBeUndefined();
        expect(second.getMembershipFacts(USER, COMPANY_B)).toBeUndefined();
        expect(second.getMembershipFacts(OTHER_USER, COMPANY_A)).toEqual(ADMIN_HERE);
    });

    it("a change to a company drops only that company's entries", () => {
        store(second, USER, COMPANY_A);
        store(second, USER, COMPANY_B);
        first.invalidateCompany(COMPANY_A); // e.g. its recorded admin changed
        expect(second.getMembershipFacts(USER, COMPANY_A)).toBeUndefined();
        expect(second.getMembershipFacts(USER, COMPANY_B)).toEqual(ADMIN_HERE);
    });

    it('an answer read before a change in another worker is not stored after it', () => {
        const epoch = second.epoch();
        first.invalidateUser(USER);
        second.setMembershipFacts(USER, COMPANY_A, ADMIN_HERE, epoch);
        expect(second.getMembershipFacts(USER, COMPANY_A)).toBeUndefined();
    });

    it('a worker that lost its Redis connection drops everything when it reconnects', () => {
        store(second, USER, COMPANY_A);
        bus.reconnect();
        expect(second.getMembershipFacts(USER, COMPANY_A)).toBeUndefined();
    });

    it('a worker ignores its own messages but has already applied the change locally', () => {
        store(first, USER, COMPANY_A);
        first.invalidateUser(USER);
        expect(first.getMembershipFacts(USER, COMPANY_A)).toBeUndefined();
    });
});
