import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Minimal shared fake Redis: SET NX PX and the renew script.
const store = new Map<string, { v: string; exp: number }>();
const fakeRedis = {
    status: 'ready',
    connect: vi.fn().mockResolvedValue(undefined),
    async set(k: string, v: string, _px: string, ms: number, nx: string) {
        const cur = store.get(k);
        if (nx === 'NX' && cur && cur.exp > Date.now()) return null;
        store.set(k, { v, exp: Date.now() + ms });
        return 'OK';
    },
    async eval(_script: string, _n: number, k: string, owner: string, ms: string) {
        const cur = store.get(k);
        if (cur && cur.v === owner && cur.exp > Date.now()) {
            cur.exp = Date.now() + Number(ms);
            return 1;
        }
        return 0;
    },
};
vi.mock('../src/config/redis', () => ({ getRedisClient: () => fakeRedis }));

describe('Background jobs run on one process only', () => {
    beforeEach(() => {
        store.clear();
        vi.resetModules();
        delete process.env.RUN_JOBS;
    });
    afterEach(() => {
        delete process.env.RUN_JOBS;
    });

    it('only the first of two servers starts the jobs', async () => {
        const a = await import('../src/utils/job-leader');
        vi.resetModules();
        const b = await import('../src/utils/job-leader'); // a second process (new owner id)
        const startA = vi.fn();
        const startB = vi.fn();
        await a.startJobsWhenLeader(startA);
        await b.startJobsWhenLeader(startB);
        expect(startA).toHaveBeenCalledTimes(1);
        expect(startB).not.toHaveBeenCalled();
    });

    it('RUN_JOBS=false never starts jobs, RUN_JOBS=true always does', async () => {
        const { startJobsWhenLeader } = await import('../src/utils/job-leader');
        const start = vi.fn();
        process.env.RUN_JOBS = 'false';
        await startJobsWhenLeader(start);
        expect(start).not.toHaveBeenCalled();
        process.env.RUN_JOBS = 'true';
        await startJobsWhenLeader(start);
        expect(start).toHaveBeenCalledTimes(1);
    });
});
