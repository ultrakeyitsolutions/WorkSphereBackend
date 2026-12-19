import { Request, Response, NextFunction } from 'express';
import { getRedisClient } from '../../../config/redis';
import { Invitation } from './invitation.model';

// ─── Production Limits ─────────────────────────────────────────────────────────
export const INVITATION_LIMITS = {
    MAX_BULK_PER_REQUEST: 100,          // Max 100 unique invitations per bulk request
    MAX_HOURLY_PER_ADMIN: 200,          // Max 200 invitations per hour per company/admin
    MAX_DAILY_PER_COMPANY: 1000,        // Max 1,000 invitations per day per company
    MAX_HOURLY_RESEND_PER_EMAIL: 3,     // Max 3 resend attempts per email per hour
    HOURLY_WINDOW_SECONDS: 3600,        // 1 hour
    DAILY_WINDOW_SECONDS: 86400,        // 24 hours
} as const;

export interface RateLimitCheckResult {
    allowed: boolean;
    limiter: 'BULK_BATCH_SIZE' | 'ADMIN_HOURLY' | 'COMPANY_DAILY' | 'EMAIL_RESEND_HOURLY';
    limit: number;
    current: number;
    remaining: number;
    retryAfterSeconds: number;
    message: string;
    key: string;
}

// ─── Redis Lua Script for Atomic Rate Limiting ────────────────────────────────
// Safely runs atomically in Redis. If current + increment exceeds limit, does NOT increment
// and returns remaining TTL. Otherwise, increments by count and sets TTL if first write.
const LUA_RATE_LIMIT_SCRIPT = `
local key = KEYS[1]
local increment = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])

local current = tonumber(redis.call('GET', key) or '0')

if current + increment > limit then
    local remTtl = redis.call('TTL', key)
    if remTtl < 0 then
        remTtl = ttl
    end
    return {0, current, remTtl}
else
    local newVal = redis.call('INCRBY', key, increment)
    if newVal == increment then
        redis.call('EXPIRE', key, ttl)
    end
    local remTtl = redis.call('TTL', key)
    if remTtl < 0 then
        remTtl = ttl
    end
    return {1, newVal, remTtl}
end
`;

// ─── In-Memory Fallback Store (Used if Redis is disconnected) ──────────────────
interface FallbackBucket {
    count: number;
    resetAt: number;
}
const fallbackStore = new Map<string, FallbackBucket>();

// Periodic cleanup of expired fallback buckets (every 5 minutes)
setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of fallbackStore.entries()) {
        if (bucket.resetAt <= now) {
            fallbackStore.delete(key);
        }
    }
}, 5 * 60 * 1000).unref();

function evaluateFallbackRateLimit(
    key: string,
    increment: number,
    limit: number,
    ttlSeconds: number
): { allowed: boolean; current: number; retryAfterSeconds: number } {
    const now = Date.now();
    let bucket = fallbackStore.get(key);

    if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + ttlSeconds * 1000 };
        fallbackStore.set(key, bucket);
    }

    const remainingTtlSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    if (bucket.count + increment > limit) {
        return {
            allowed: false,
            current: bucket.count,
            retryAfterSeconds: remainingTtlSeconds,
        };
    }

    bucket.count += increment;
    return {
        allowed: true,
        current: bucket.count,
        retryAfterSeconds: remainingTtlSeconds,
    };
}

// ─── Helper: Detect Email Provider (SMTP) Quotas ─────────────────────────────
/**
 * Differentiates email provider (SMTP / Hostinger / SendGrid) quotas from API rate limits.
 */
export function isEmailProviderQuotaError(err: any): boolean {
    if (!err) return false;
    const responseCode = Number(err.responseCode || err.code || 0);
    const message = String(err.message || err.response || '').toLowerCase();

    const quotaKeywords = [
        'quota exceeded',
        'sending limit',
        'daily limit',
        'hourly limit',
        'rate limit',
        'too many emails',
        'too many messages',
        'too many connections',
        'submission limit',
        'user over quota',
        'mailbox quota',
        'exceeded your',
        'recipient rate limit',
        'max messages',
        'policy violation: sending limit',
    ];

    if (quotaKeywords.some((kw) => message.includes(kw))) {
        return true;
    }

    // SMTP response codes:
    // 421: Too many concurrent connections / Service unavailable
    // 450: Mailbox unavailable / Rate limit
    // 451: Local error / Rate limit exceeded
    // 452: Too many recipients / Exceeded sending limit
    // 550: Daily sending quota reached
    // 554: Transaction failed / Sending limit exceeded
    if ([421, 450, 451, 452].includes(responseCode)) {
        return true;
    }
    if ([550, 554].includes(responseCode) && (message.includes('limit') || message.includes('quota') || message.includes('policy'))) {
        return true;
    }

    return false;
}

// ─── Main Service: InvitationRateLimitService ─────────────────────────────────
export class InvitationRateLimitService {
    /**
     * Checks and applies atomic rate limit in Redis (or in-memory fallback).
     */
    private static async evaluateRateLimit(
        key: string,
        increment: number,
        limit: number,
        ttlSeconds: number
    ): Promise<{ allowed: boolean; current: number; retryAfterSeconds: number }> {
        const client = getRedisClient();

        // Check if Redis is healthy
        if (client && (client.status === 'ready' || client.status === 'connect')) {
            try {
                const evalResult: any = await client.eval(
                    LUA_RATE_LIMIT_SCRIPT,
                    1,
                    key,
                    String(increment),
                    String(limit),
                    String(ttlSeconds)
                );

                if (Array.isArray(evalResult)) {
                    const isAllowed = Number(evalResult[0]) === 1;
                    const currentCount = Number(evalResult[1]);
                    const remTtl = Number(evalResult[2]);
                    return {
                        allowed: isAllowed,
                        current: currentCount,
                        retryAfterSeconds: Math.max(1, remTtl),
                    };
                }
            } catch (redisErr: any) {
                console.warn(
                    `[InvitationRateLimit] Redis eval failed (${redisErr?.message || 'unknown'}). Falling back to in-memory limiter.`
                );
            }
        }

        // In-memory fallback if Redis is unavailable
        return evaluateFallbackRateLimit(key, increment, limit, ttlSeconds);
    }

    /**
     * Atomically rolls back a rate limit increment in case downstream validation fails.
     */
    public static async rollbackRateLimit(key: string, decrement: number): Promise<void> {
        try {
            const client = getRedisClient();
            if (client && (client.status === 'ready' || client.status === 'connect')) {
                await client.decrby(key, decrement);
                return;
            }
        } catch {}

        const bucket = fallbackStore.get(key);
        if (bucket) {
            bucket.count = Math.max(0, bucket.count - decrement);
        }
    }

    /**
     * Checks and consumes quotas for bulk invitations:
     * 1. Max 100 unique invitations per request
     * 2. Max 200 invitations per hour per company/admin
     * 3. Max 1,000 invitations per day per company
     */
    public static async checkBulkInvitationQuotas(
        companyId: string,
        adminId: string,
        batchSize: number
    ): Promise<{ allowed: boolean; errorResult?: RateLimitCheckResult }> {
        // Guard 1: Single bulk batch size
        if (batchSize > INVITATION_LIMITS.MAX_BULK_PER_REQUEST) {
            return {
                allowed: false,
                errorResult: {
                    allowed: false,
                    limiter: 'BULK_BATCH_SIZE',
                    limit: INVITATION_LIMITS.MAX_BULK_PER_REQUEST,
                    current: batchSize,
                    remaining: 0,
                    retryAfterSeconds: 0,
                    message: `Cannot send more than ${INVITATION_LIMITS.MAX_BULK_PER_REQUEST} invitations in a single request. Requested: ${batchSize}.`,
                    key: `request:batchSize:${companyId}:${adminId}`,
                },
            };
        }

        const adminHourlyKey = `ratelimit:invite:admin:hourly:${companyId}:${adminId}`;
        const companyDailyKey = `ratelimit:invite:company:daily:${companyId}`;

        // Guard 2: Hourly Admin Quota (200 / hr)
        const hourlyCheck = await this.evaluateRateLimit(
            adminHourlyKey,
            batchSize,
            INVITATION_LIMITS.MAX_HOURLY_PER_ADMIN,
            INVITATION_LIMITS.HOURLY_WINDOW_SECONDS
        );

        if (!hourlyCheck.allowed) {
            const minutesLeft = Math.ceil(hourlyCheck.retryAfterSeconds / 60);
            return {
                allowed: false,
                errorResult: {
                    allowed: false,
                    limiter: 'ADMIN_HOURLY',
                    limit: INVITATION_LIMITS.MAX_HOURLY_PER_ADMIN,
                    current: hourlyCheck.current,
                    remaining: 0,
                    retryAfterSeconds: hourlyCheck.retryAfterSeconds,
                    message: `Hourly invitation limit exceeded. Maximum ${INVITATION_LIMITS.MAX_HOURLY_PER_ADMIN} invitations per hour allowed per administrator. Please try again in ${minutesLeft} minute(s).`,
                    key: adminHourlyKey,
                },
            };
        }

        // Guard 3: Daily Company Quota (1,000 / day)
        const dailyCheck = await this.evaluateRateLimit(
            companyDailyKey,
            batchSize,
            INVITATION_LIMITS.MAX_DAILY_PER_COMPANY,
            INVITATION_LIMITS.DAILY_WINDOW_SECONDS
        );

        if (!dailyCheck.allowed) {
            // Roll back the admin hourly reservation since company daily failed
            await this.rollbackRateLimit(adminHourlyKey, batchSize);

            const hoursLeft = Math.ceil(dailyCheck.retryAfterSeconds / 3600);
            return {
                allowed: false,
                errorResult: {
                    allowed: false,
                    limiter: 'COMPANY_DAILY',
                    limit: INVITATION_LIMITS.MAX_DAILY_PER_COMPANY,
                    current: dailyCheck.current,
                    remaining: 0,
                    retryAfterSeconds: dailyCheck.retryAfterSeconds,
                    message: `Daily company invitation limit exceeded. Maximum ${INVITATION_LIMITS.MAX_DAILY_PER_COMPANY.toLocaleString()} invitations per day allowed across your company. Please try again in ${hoursLeft} hour(s).`,
                    key: companyDailyKey,
                },
            };
        }

        return { allowed: true };
    }

    /**
     * Checks and consumes quota for resending an invitation:
     * 1. Max 3 resend attempts per invited email per hour
     * 2. Counts toward Admin hourly (200) and Company daily (1,000)
     */
    public static async checkResendInvitationQuotas(
        companyId: string,
        adminId: string,
        normalizedEmail: string
    ): Promise<{ allowed: boolean; errorResult?: RateLimitCheckResult }> {
        const resendKey = `ratelimit:invite:resend:hourly:${companyId}:${normalizedEmail.toLowerCase().trim()}`;

        // Guard 1: Per-email resend limit (3 per hour)
        const resendCheck = await this.evaluateRateLimit(
            resendKey,
            1,
            INVITATION_LIMITS.MAX_HOURLY_RESEND_PER_EMAIL,
            INVITATION_LIMITS.HOURLY_WINDOW_SECONDS
        );

        if (!resendCheck.allowed) {
            const minutesLeft = Math.ceil(resendCheck.retryAfterSeconds / 60);
            return {
                allowed: false,
                errorResult: {
                    allowed: false,
                    limiter: 'EMAIL_RESEND_HOURLY',
                    limit: INVITATION_LIMITS.MAX_HOURLY_RESEND_PER_EMAIL,
                    current: resendCheck.current,
                    remaining: 0,
                    retryAfterSeconds: resendCheck.retryAfterSeconds,
                    message: `Resend limit exceeded for this recipient. You can resend at most ${INVITATION_LIMITS.MAX_HOURLY_RESEND_PER_EMAIL} invitations per email per hour. Please wait ${minutesLeft} minute(s) before trying again.`,
                    key: `ratelimit:invite:resend:hourly:${companyId}:[redacted]`,
                },
            };
        }

        // Guard 2: Also consumes 1 unit from hourly admin quota and daily company quota
        const bulkCheck = await this.checkBulkInvitationQuotas(companyId, adminId, 1);
        if (!bulkCheck.allowed && bulkCheck.errorResult) {
            // Roll back the resend counter
            await this.rollbackRateLimit(resendKey, 1);
            return { allowed: false, errorResult: bulkCheck.errorResult };
        }

        return { allowed: true };
    }
}

// ─── Express Middleware for Bulk Invitations ──────────────────────────────────
export const invitationBulkRateLimiter = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const user = (req as any).user;
    const companyId = user?.companyId as string | undefined;
    const adminId = user?.userId as string | undefined;

    if (!companyId || !adminId) {
        res.status(401).json({
            success: false,
            message: 'Authentication required. Missing company or administrator context.',
        });
        return;
    }

    const members = req.body?.members;
    const batchSize = Array.isArray(members) ? members.length : 1;

    const check = await InvitationRateLimitService.checkBulkInvitationQuotas(
        companyId,
        adminId,
        batchSize
    );

    if (!check.allowed && check.errorResult) {
        const err = check.errorResult;

        // Structured logging — no sensitive tokens, passwords, or emails exposed
        console.warn(
            JSON.stringify({
                level: 'warn',
                component: 'invitation-rate-limiter',
                event: 'INVITATION_RATE_LIMIT_EXCEEDED',
                limiter: err.limiter,
                key: err.key,
                companyId,
                adminId,
                batchSize,
                limit: err.limit,
                current: err.current,
                retryAfterSeconds: err.retryAfterSeconds,
                ip: req.ip || req.socket?.remoteAddress,
                method: req.method,
                path: req.originalUrl,
                timestamp: new Date().toISOString(),
            })
        );

        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(429).json({
            success: false,
            code: 'RATE_LIMIT_EXCEEDED',
            limiter: err.limiter,
            message: err.message,
            limit: err.limit,
            retryAfter: err.retryAfterSeconds,
        });
        return;
    }

    next();
};

// ─── Express Middleware for Resending Invitations ─────────────────────────────
export const invitationResendRateLimiter = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const user = (req as any).user;
    const companyId = user?.companyId as string | undefined;
    const adminId = user?.userId as string | undefined;

    if (!companyId || !adminId) {
        res.status(401).json({
            success: false,
            message: 'Authentication required. Missing company or administrator context.',
        });
        return;
    }

    const { invitationId } = req.params;
    if (!invitationId) {
        next();
        return;
    }

    // Resolve the invited email to rate-limit by email
    const invitation = await Invitation.findOne({ _id: invitationId, companyId }).select('email').lean();
    if (!invitation || !invitation.email) {
        // Let downstream controller return 404 or handle missing record
        next();
        return;
    }

    const check = await InvitationRateLimitService.checkResendInvitationQuotas(
        companyId,
        adminId,
        invitation.email
    );

    if (!check.allowed && check.errorResult) {
        const err = check.errorResult;

        console.warn(
            JSON.stringify({
                level: 'warn',
                component: 'invitation-rate-limiter',
                event: 'INVITATION_RESEND_RATE_LIMIT_EXCEEDED',
                limiter: err.limiter,
                key: err.key,
                companyId,
                adminId,
                invitationId,
                limit: err.limit,
                current: err.current,
                retryAfterSeconds: err.retryAfterSeconds,
                ip: req.ip || req.socket?.remoteAddress,
                method: req.method,
                path: req.originalUrl,
                timestamp: new Date().toISOString(),
            })
        );

        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(429).json({
            success: false,
            code: 'RATE_LIMIT_EXCEEDED',
            limiter: err.limiter,
            message: err.message,
            limit: err.limit,
            retryAfter: err.retryAfterSeconds,
        });
        return;
    }

    next();
};
