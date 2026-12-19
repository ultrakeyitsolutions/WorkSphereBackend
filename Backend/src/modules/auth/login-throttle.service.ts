import { getRedisClient } from '../../config/redis';

/**
 * Per-account login lockout.
 *
 * After LOGIN_MAX_FAILED_ATTEMPTS failed sign-ins (default 5) for one email
 * within LOGIN_LOCKOUT_MINUTES (default 15), further attempts for that email
 * are refused until the window expires — even with the right password.
 *
 * - Counted per normalised email, whether or not the account exists, so the
 *   lock itself doesn't reveal which emails are registered.
 * - Stored in Redis so every PM2 worker shares the count; falls back to an
 *   in-process map when Redis is unavailable.
 * - A successful sign-in clears the counter.
 */
const KEY_PREFIX = 'worksphere:login:fail:';
const MAX_MEMORY_KEYS = 50_000;

const maxAttempts = () => Math.max(1, Number(process.env.LOGIN_MAX_FAILED_ATTEMPTS) || 5);
const windowSeconds = () => Math.max(60, (Number(process.env.LOGIN_LOCKOUT_MINUTES) || 15) * 60);

const memory = new Map<string, { count: number; expiresAt: number }>();

const normalise = (email: string) => String(email || '').trim().toLowerCase();

function redisUsable() {
    try {
        const r = getRedisClient();
        return r && r.status !== 'end' && r.status !== 'close' ? r : null;
    } catch {
        return null;
    }
}

function memoryGet(key: string) {
    const hit = memory.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
        memory.delete(key);
        return null;
    }
    return hit;
}

export interface LoginLockStatus {
    locked: boolean;
    failedAttempts: number;
    retryAfterSeconds: number;
}

export const LoginThrottleService = {
    maxAttempts,

    async getStatus(email: string): Promise<LoginLockStatus> {
        const key = KEY_PREFIX + normalise(email);
        const redis = redisUsable();
        if (redis) {
            try {
                const [count, ttl] = await Promise.all([redis.get(key), redis.ttl(key)]);
                const n = Number(count) || 0;
                return { locked: n >= maxAttempts(), failedAttempts: n, retryAfterSeconds: Math.max(0, ttl) };
            } catch {
                // fall through to memory
            }
        }
        const hit = memoryGet(key);
        const n = hit?.count || 0;
        return {
            locked: n >= maxAttempts(),
            failedAttempts: n,
            retryAfterSeconds: hit ? Math.ceil((hit.expiresAt - Date.now()) / 1000) : 0,
        };
    },

    /** Returns the failure count within the current window. */
    async recordFailure(email: string): Promise<number> {
        const key = KEY_PREFIX + normalise(email);
        const redis = redisUsable();
        if (redis) {
            try {
                const n = await redis.incr(key);
                if (n === 1) await redis.expire(key, windowSeconds());
                return n;
            } catch {
                // fall through to memory
            }
        }
        const hit = memoryGet(key);
        if (hit) {
            hit.count += 1;
            return hit.count;
        }
        if (memory.size >= MAX_MEMORY_KEYS) {
            const oldest = memory.keys().next().value;
            if (oldest !== undefined) memory.delete(oldest);
        }
        memory.set(key, { count: 1, expiresAt: Date.now() + windowSeconds() * 1000 });
        return 1;
    },

    async reset(email: string): Promise<void> {
        const key = KEY_PREFIX + normalise(email);
        memory.delete(key);
        const redis = redisUsable();
        if (redis) {
            try {
                await redis.del(key);
            } catch {
                // ignore
            }
        }
    },
};
