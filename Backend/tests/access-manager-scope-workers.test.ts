/**
 * Manager scope across server workers (PR 6). Each worker keeps its own 5-minute copy of a
 * manager's scope; a change in one worker is announced on the existing feature-revocation
 * channel (action SCOPE_CHANGED) and applied by the others, without being announced again.
 * An in-memory bus stands for Redis: no Redis server is used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

const bus = vi.hoisted(() => {
    const subscribers: Array<{ channel: string; handlers: Record<string, (...args: any[]) => any> }> = [];
    const published: Array<{ channel: string; message: string }> = [];
    const deleted: string[] = [];
    const client = {
        status: 'ready',
        publish: async (channel: string, message: string) => {
            published.push({ channel, message });
            for (const s of subscribers) if (s.channel === channel) await s.handlers.message?.(channel, message);
            return 1;
        },
        del: async (key: string) => { deleted.push(key); return 1; },
        get: async () => null,
        set: async () => 'OK',
        duplicate: () => {
            const subscriber = { channel: '', handlers: {} as Record<string, (...args: any[]) => any> };
            subscribers.push(subscriber);
            return {
                status: 'ready',
                on: (event: string, handler: (...args: any[]) => any) => { subscriber.handlers[event] = handler; },
                subscribe: async (channel: string) => { subscriber.channel = channel; },
            };
        },
    };
    return { subscribers, published, deleted, client };
});

vi.mock('../src/config/redis', () => ({
    getRedisClient: () => bus.client,
    deleteKeysByPattern: async () => {},
    createSubscriberConnection: () => bus.client.duplicate(),
}));

const COMPANY = 'abcdef0123456789abcdef01';
const MANAGER = '0123456789abcdef01234567';
const KEY = `worksphere:cache:manager_scope:${COMPANY}:${MANAGER}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('manager scope across workers', () => {
    beforeEach(() => {
        bus.subscribers.length = 0;
        bus.published.length = 0;
        bus.deleted.length = 0;
    });

    it('a scope change in one worker clears the scope in the others, once', async () => {
        // Mongoose models load once per process, so one copy of the services plays both
        // workers: its subscriber receives the published event through the same handler
        // every other worker runs.
        const listening = await import('../src/modules/companyadmin/settings/feature-revocation.service');
        expect(await listening.FeatureRevocationService.initCrossWorkerSubscriber()).toBe(true);

        // The change (e.g. a team's members changed in this worker).
        const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
        await TeamAccessService.invalidateScopeCache(COMPANY, MANAGER);
        await settle();

        expect(bus.published).toHaveLength(1);
        expect(JSON.parse(bus.published[0].message)).toMatchObject({ type: 'MANAGER_ACCESS', companyId: COMPANY, managerId: MANAGER, revocationAction: 'SCOPE_CHANGED' });
        // Cleared where it happened, then by the listening worker; not announced a second time.
        expect(bus.deleted).toEqual([KEY, KEY]);
    });

    it('the event passes the channel validation', async () => {
        const { FeatureRevocationService } = await import('../src/modules/companyadmin/settings/feature-revocation.service');
        const event = FeatureRevocationService.validateRevocationEvent({
            type: 'MANAGER_ACCESS', companyId: COMPANY, managerId: MANAGER, revocationAction: 'SCOPE_CHANGED', timestamp: Date.now(),
        });
        expect(event).toMatchObject({ revocationAction: 'SCOPE_CHANGED', managerId: MANAGER });
    });

    it('without broadcast (applying a received event) nothing is published', async () => {
        const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
        await TeamAccessService.invalidateScopeCache(COMPANY, MANAGER, { broadcast: false });
        expect(bus.published).toHaveLength(0);
        expect(bus.deleted).toEqual([KEY]);
    });
});
