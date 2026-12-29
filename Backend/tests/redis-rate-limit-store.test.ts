/**
 * RedisRateLimitStore against a small in-memory Redis: windows must always end, so a
 * counter can never block a user or address for good.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The subset of ioredis the store uses, with expiries on a fake clock. */
class FakeRedis {
    status = 'ready';
    now = 0;
    private values = new Map<string, number>();
    private expiries = new Map<string, number>();

    private live(key: string): boolean {
        const at = this.expiries.get(key);
        if (at !== undefined && at <= this.now) {
            this.values.delete(key);
            this.expiries.delete(key);
        }
        return this.values.has(key);
    }
    set(key: string, value: string, _px: 'PX', ms: number, _nx: 'NX') {
        if (this.live(key)) return null;
        this.values.set(key, Number(value));
        this.expiries.set(key, this.now + ms);
        return 'OK';
    }
    incr(key: string) { this.live(key); const v = (this.values.get(key) ?? 0) + 1; this.values.set(key, v); return v; }
    decr(key: string) { this.live(key); const v = (this.values.get(key) ?? 0) - 1; this.values.set(key, v); return v; }
    pttl(key: string) {
        if (!this.live(key)) return -2;
        const at = this.expiries.get(key);
        return at === undefined ? -1 : at - this.now;
    }
    async pexpire(key: string, ms: number) { if (!this.live(key)) return 0; this.expiries.set(key, this.now + ms); return 1; }
    async del(key: string) { const had = this.live(key); this.values.delete(key); this.expiries.delete(key); return had ? 1 : 0; }
    /** A key written without an expiry, as older code could leave behind. */
    plant(key: string, value: number) { this.values.set(key, value); this.expiries.delete(key); }
    multi() {
        const steps: Array<() => unknown> = [];
        const chain: any = {
            set: (...a: [string, string, 'PX', number, 'NX']) => { steps.push(() => this.set(...a)); return chain; },
            incr: (k: string) => { steps.push(() => this.incr(k)); return chain; },
            decr: (k: string) => { steps.push(() => this.decr(k)); return chain; },
            pttl: (k: string) => { steps.push(() => this.pttl(k)); return chain; },
            exec: async () => steps.map((step) => [null, step()]),
        };
        return chain;
    }
}

const redis = new FakeRedis();
vi.mock('../src/config/redis', () => ({ getRedisClient: () => redis }));

import { RedisRateLimitStore } from '../src/middleware/redis-rate-limit.store';

const WINDOW = 60_000;
const KEY = 'user:64d0a1b2c3d4e5f6a7b8c9d1';

describe('RedisRateLimitStore', () => {
    let store: RedisRateLimitStore;
    beforeEach(() => {
        redis.now = 0;
        store = new RedisRateLimitStore(`test-${Math.random()}`);
        store.init({ windowMs: WINDOW } as any);
    });

    it('counts within a window and starts again after it', async () => {
        expect((await store.increment(KEY)).totalHits).toBe(1);
        expect((await store.increment(KEY)).totalHits).toBe(2);
        redis.now = WINDOW + 1;
        expect((await store.increment(KEY)).totalHits).toBe(1);
    });

    it('a counter left without an expiry is given one, so it resets', async () => {
        redis.plant(`${store.prefix}${KEY}`, 5000);
        const info = await store.increment(KEY);
        expect(info.totalHits).toBe(5001);
        expect(redis.pttl(`${store.prefix}${KEY}`)).toBe(WINDOW);
        redis.now = WINDOW + 1;
        expect((await store.increment(KEY)).totalHits).toBe(1);
    });

    it('decrementing after the window ended leaves no counter behind', async () => {
        await store.increment(KEY);
        redis.now = WINDOW + 1;
        await store.decrement(KEY);
        expect(redis.pttl(`${store.prefix}${KEY}`)).toBe(-2);
        expect((await store.increment(KEY)).totalHits).toBe(1);
    });

    it('decrementing within the window keeps the count and the expiry', async () => {
        await store.increment(KEY);
        await store.increment(KEY);
        await store.decrement(KEY);
        expect(redis.pttl(`${store.prefix}${KEY}`)).toBe(WINDOW);
        expect((await store.increment(KEY)).totalHits).toBe(2);
    });
});
