import { MemoryStore, type Store, type Options, type ClientRateLimitInfo } from 'express-rate-limit';
import { getRedisClient } from '../config/redis';

/**
 * express-rate-limit store backed by Redis, so limits are shared by every PM2
 * worker and survive restarts. Falls back to an in-process MemoryStore when
 * Redis is unavailable (limits then apply per worker, as before).
 */
export class RedisRateLimitStore implements Store {
    private windowMs = 60_000;
    private readonly fallback = new MemoryStore();
    public readonly prefix: string;

    constructor(prefix: string) {
        this.prefix = `worksphere:rl:${prefix}:`;
    }

    init(options: Options): void {
        this.windowMs = options.windowMs;
        this.fallback.init(options);
    }

    private redis() {
        try {
            const r = getRedisClient();
            return r && r.status !== 'end' && r.status !== 'close' ? r : null;
        } catch {
            return null;
        }
    }

    async increment(key: string): Promise<ClientRateLimitInfo> {
        const redis = this.redis();
        if (redis) {
            try {
                const k = this.prefix + key;
                // SET … NX starts a window (with expiry) only if none exists; INCR keeps the TTL.
                // Works on every Redis version (PEXPIRE … NX needs Redis 7).
                const results = await redis
                    .multi()
                    .set(k, '0', 'PX', this.windowMs, 'NX')
                    .incr(k)
                    .pttl(k)
                    .exec();
                if (!results || results.some(([err]) => err)) throw new Error('redis rate-limit step failed');
                const totalHits = Number(results[1][1]) || 1;
                let ttl = Number(results[2][1]);
                // A counter without an expiry (-1) would never reset and block the key for good:
                // left by older code or another writer. Give it the current window.
                if (ttl === -1) {
                    await redis.pexpire(k, this.windowMs);
                    ttl = this.windowMs;
                }
                const resetTime = new Date(Date.now() + (ttl > 0 ? ttl : this.windowMs));
                return { totalHits, resetTime };
            } catch {
                // fall back below
            }
        }
        return this.fallback.increment(key);
    }

    async decrement(key: string): Promise<void> {
        const redis = this.redis();
        if (redis) {
            try {
                const k = this.prefix + key;
                const results = await redis.multi().decr(k).pttl(k).exec();
                // DECR on a window that already expired creates a key without an expiry,
                // which would never reset. That window is over: drop the key.
                if (results && Number(results[1]?.[1]) === -1) await redis.del(k);
                return;
            } catch {
                // fall back below
            }
        }
        await this.fallback.decrement(key);
    }

    async resetKey(key: string): Promise<void> {
        const redis = this.redis();
        if (redis) {
            try {
                await redis.del(this.prefix + key);
            } catch {
                // ignore
            }
        }
        await this.fallback.resetKey(key);
    }
}
