/**
 * Redis client configuration for WorkSphere.
 *
 * Uses ioredis (already listed in package.json).
 * The client is created as a singleton — only one connection is shared
 * across the entire process.
 *
 * Design decisions:
 *  - If REDIS_URL is not set the client is created but will fail
 *    gracefully (lazyConnect=true) so that services that depend on
 *    Redis can fall back to direct DB calls instead of crashing the
 *    server on startup.
 *  - All Redis errors are logged but never re-thrown so that the
 *    application keeps running even without a Redis instance.
 */

import Redis from 'ioredis';

let redisClient: Redis | null = null;

/**
 * Returns the singleton Redis client, creating it on first call.
 * Never throws — if Redis is unavailable the client is returned in
 * a disconnected state and callers should handle errors gracefully.
 */
export function getRedisClient(): Redis {
    if (redisClient) {
        return redisClient;
    }

    const rawRedisUrl = (process.env.REDIS_URL || (process.env as any)[' REDIS_URL'])?.trim();
    let redisUrl: string | undefined = undefined;

    if (rawRedisUrl) {
        const match = rawRedisUrl.match(/(rediss?:\/\/[^\s"']+)/);
        redisUrl = match ? match[1] : rawRedisUrl;
    }

    const password = process.env.REDIS_PASSWORD || process.env.REDIS_API_KEY || undefined;
    const username = process.env.REDIS_USERNAME || undefined;
    const isTls = process.env.REDIS_TLS === 'true' || Boolean(redisUrl?.startsWith('rediss://'));

    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

    const clientOptions = {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (isTest ? null : Math.min(times * 100, 3000)),
    };

    redisClient = redisUrl
        ? new Redis(redisUrl, clientOptions)
        : new Redis({
              host: process.env.REDIS_HOST || '127.0.0.1',
              port: parseInt(process.env.REDIS_PORT || '6379', 10),
              username,
              password,
              tls: isTls ? {} : undefined,
              ...clientOptions,
          });

    redisClient.on('error', (err) => {
        // Log but do NOT crash — Redis is a performance optimisation, not
        // a hard dependency.
        console.error('[Redis] Connection error:', err.message);
        import('../modules/super-admin/notifications/super-admin-notification.service.js').then(
            ({ SuperAdminNotificationService }) => {
                SuperAdminNotificationService.dispatch({
                    type: 'REDIS_CONNECTION_FAILED',
                    priority: 'HIGH',
                    eventId: `redis_err_${Date.now()}`,
                    metadata: {
                        errorMessage: err.message,
                        timestamp: new Date().toISOString(),
                    },
                }).catch(() => {});
            }
        ).catch(() => {});
    });

    redisClient.on('connect', () => {
        console.info('[Redis] Connected successfully');
    });

    return redisClient;
}

/**
 * Attempt a Redis GET, returning null on any failure.
 */
export async function redisGet(key: string): Promise<string | null> {
    try {
        const client = getRedisClient();
        if (client.status === 'end' || client.status === 'close') {
            return null;
        }
        return await client.get(key);
    } catch (err: any) {
        if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
            console.warn('[Redis] GET failed:', err?.message);
        }
        return null;
    }
}

/**
 * Attempt a Redis SET with an expiry (in seconds), silently failing.
 */
export async function redisSet(
    key: string,
    value: string,
    ttlSeconds: number
): Promise<void> {
    try {
        const client = getRedisClient();
        if (client.status === 'end' || client.status === 'close') {
            return;
        }
        await client.set(key, value, 'EX', ttlSeconds);
    } catch (err: any) {
        // Silently ignore — caching failure should not break app flow
    }
}

/**
 * Delete every key matching a glob pattern using SCAN, never KEYS.
 * KEYS walks the whole keyspace in one blocking call, which stalls every other
 * Redis command (sessions, caches, rate limits) while it runs, which is very
 * noticeable on a hosted Redis. SCAN walks it in small batches instead.
 * Never throws.
 */
export async function deleteKeysByPattern(client: any, pattern: string): Promise<void> {
    try {
        if (!client || client.status === 'end' || client.status === 'close') return;

        if (typeof client.scanStream !== 'function') {
            // Test doubles / minimal clients without SCAN support.
            if (typeof client.keys !== 'function') return;
            const keys: string[] = (await client.keys(pattern).catch(() => [])) || [];
            if (keys.length > 0) await client.del(...keys).catch(() => {});
            return;
        }

        await new Promise<void>((resolve) => {
            const stream = client.scanStream({ match: pattern, count: 200 });
            const pending: Promise<unknown>[] = [];
            stream.on('data', (keys: string[]) => {
                if (keys && keys.length > 0) pending.push(client.del(...keys).catch(() => {}));
            });
            stream.on('end', () => {
                Promise.all(pending).then(() => resolve(), () => resolve());
            });
            stream.on('error', () => resolve());
        });
    } catch {
        // Cache invalidation must never break the request.
    }
}

/**
 * A dedicated connection for SUBSCRIBE.
 *
 * The shared client uses `enableOfflineQueue: false` + `lazyConnect: true`, so
 * `redis.duplicate().subscribe(...)` at boot failed at once with "Stream isn't
 * writeable" (the copy wasn't connected yet) and cross-worker cache
 * invalidation silently never worked. This copy queues the SUBSCRIBE until it
 * is connected, retries forever, and ioredis re-subscribes after reconnects.
 */
export function createSubscriberConnection(label: string): Redis {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    const sub = getRedisClient().duplicate({
        // Tests never open a real subscriber connection.
        lazyConnect: isTest,
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
    });
    let warned = false;
    sub.on('error', (err) => {
        if (!warned) console.warn(`[${label}] Redis subscriber error:`, err?.message);
        warned = true;
    });
    sub.on('ready', () => {
        warned = false;
    });
    return sub;
}
