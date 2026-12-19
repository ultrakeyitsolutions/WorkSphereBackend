import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { redisGet, redisSet } from '../config/redis';

/**
 * Caches successful JSON GET responses in Redis for a short time.
 *
 * Only for endpoints whose result depends on nothing but the caller's COMPANY
 * and the query string (e.g. company dashboards) — never on the individual user.
 * The key is: prefix + companyId + path + sorted query string.
 *
 * If Redis is unavailable it simply does nothing (every request computes).
 * Responses carry `X-Cache: HIT | MISS`.
 */
export const cacheCompanyResponse = (prefix: string, ttlSeconds = 60) => {
    return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        if (req.method !== 'GET' || process.env.NODE_ENV === 'test' || process.env.VITEST) {
            return next();
        }
        const companyId = req.currentUser?.companyId || req.user?.companyId;
        if (!companyId) return next();

        const query = Object.keys(req.query || {})
            .sort()
            .map((k) => `${k}=${JSON.stringify((req.query as any)[k])}`)
            .join('&');
        const key = `worksphere:cache:resp:${prefix}:${companyId}:${req.path}?${query}`;

        try {
            const hit = await redisGet(key);
            if (hit) {
                res.setHeader('X-Cache', 'HIT');
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                return res.status(200).send(hit);
            }
        } catch {
            // fall through to compute
        }

        const originalJson = res.json.bind(res);
        res.json = (body: any) => {
            if (res.statusCode === 200 && body && body.success !== false) {
                try {
                    void redisSet(key, JSON.stringify(body), ttlSeconds);
                } catch {
                    // never break the response because of caching
                }
            }
            res.setHeader('X-Cache', 'MISS');
            return originalJson(body);
        };
        return next();
    };
};
