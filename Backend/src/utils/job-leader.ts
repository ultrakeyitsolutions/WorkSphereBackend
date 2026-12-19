import { randomUUID } from 'crypto';
import { getRedisClient } from '../config/redis';

/**
 * Runs background jobs on exactly ONE process across the whole deployment.
 *
 * "PM2 instance 0" only works on a single machine: with several EC2 servers,
 * ECS tasks or Elastic Beanstalk instances, every one of them is instance 0
 * and would send every reminder and email again. Instead, processes compete
 * for a Redis lock; the holder runs the jobs and renews the lock, the others
 * keep checking and take over within ~1 minute if the holder disappears.
 *
 * RUN_JOBS=true|false overrides. Without Redis it falls back to the PM2 rule.
 */
const LOCK_KEY = 'worksphere:jobs:leader';
const LOCK_TTL_MS = 60_000;
const RENEW_EVERY_MS = 20_000;
const RETRY_EVERY_MS = 30_000;
const ownerId = `${process.pid}-${randomUUID()}`;

// Renew only if we still own the lock (atomic compare-and-extend).
const RENEW_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0`;

const pm2Rule = () => {
    const instance = process.env.NODE_APP_INSTANCE;
    return instance === undefined || instance === '0';
};

async function waitForRedis(timeoutMs: number) {
    const redis = getRedisClient();
    if (redis.status === 'ready') return redis;
    if (redis.status === 'wait') redis.connect().catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if ((redis.status as string) === 'ready') return redis;
        await new Promise((r) => setTimeout(r, 250));
    }
    return null;
}

export async function startJobsWhenLeader(startJobs: () => void): Promise<void> {
    if (process.env.RUN_JOBS === 'true') {
        startJobs();
        return;
    }
    if (process.env.RUN_JOBS === 'false') {
        console.log('[Jobs] Disabled on this process (RUN_JOBS=false).');
        return;
    }

    const redis = await waitForRedis(5000).catch(() => null);
    if (!redis) {
        if (pm2Rule()) {
            console.warn('[Jobs] Redis unavailable: running jobs here (PM2 instance 0 rule). With several servers, set RUN_JOBS=false on all but one.');
            startJobs();
        } else {
            console.log('[Jobs] Redis unavailable and not PM2 instance 0: jobs not started here.');
        }
        return;
    }

    let started = false;
    const tryLead = async () => {
        try {
            if (started) {
                const ok = await redis.eval(RENEW_SCRIPT, 1, LOCK_KEY, ownerId, String(LOCK_TTL_MS));
                if (Number(ok) !== 1) {
                    // Lost the lock (e.g. long Redis outage); take it back if free.
                    await redis.set(LOCK_KEY, ownerId, 'PX', LOCK_TTL_MS, 'NX');
                }
                return;
            }
            const got = await redis.set(LOCK_KEY, ownerId, 'PX', LOCK_TTL_MS, 'NX');
            if (got === 'OK') {
                started = true;
                console.log('[Jobs] This process holds the job lock and runs the background jobs.');
                startJobs();
                setInterval(tryLead, RENEW_EVERY_MS).unref?.();
            }
        } catch (err: any) {
            console.warn('[Jobs] Job lock check failed:', err?.message);
        }
    };

    await tryLead();
    if (!started) {
        console.log('[Jobs] Another process runs the background jobs; standing by.');
        const timer = setInterval(async () => {
            await tryLead();
            if (started) clearInterval(timer);
        }, RETRY_EVERY_MS);
        timer.unref?.();
    }
}
