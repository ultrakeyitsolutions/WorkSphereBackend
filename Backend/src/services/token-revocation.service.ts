import { getRedisClient, createSubscriberConnection } from '../config/redis';

/**
 * Immediate revocation of access tokens.
 *
 * Access tokens are stateless JWTs valid for 15 minutes, so revoking a user's
 * sessions (password change, "log out everywhere", removal, suspension) used
 * to leave their current access tokens working until they expired.
 *
 * Now each such event records a per-user cut-off time: any access token issued
 * before it is refused. The cut-off lives in memory on every worker (no extra
 * Redis round trip per request) and is spread to the other workers with Redis
 * pub/sub. It only needs to be kept for one access-token lifetime.
 */
const CHANNEL = 'worksphere:auth:tokens-revoked';
const KEEP_MS = 16 * 60 * 1000; // a little longer than the 15-minute access token
const MAX_ENTRIES = 100_000;

const revokedBefore = new Map<string, number>();
let subscriberStarted = false;

const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

function remember(userId: string, cutoffMs: number) {
    const prev = revokedBefore.get(userId) || 0;
    if (cutoffMs <= prev) return;
    if (revokedBefore.size >= MAX_ENTRIES) {
        // Drop entries that are past one token lifetime; they can no longer matter.
        const now = Date.now();
        for (const [k, v] of revokedBefore) if (now - v > KEEP_MS) revokedBefore.delete(k);
        if (revokedBefore.size >= MAX_ENTRIES) {
            const oldest = revokedBefore.keys().next().value;
            if (oldest !== undefined) revokedBefore.delete(oldest);
        }
    }
    revokedBefore.set(userId, cutoffMs);
}

export const TokenRevocationService = {
    /** Refuse every access token of this user issued before now. Never throws. */
    revokeUserTokens(userId: string): void {
        if (!userId) return;
        const cutoff = Date.now();
        remember(String(userId), cutoff);
        if (isTestEnv()) return;
        try {
            const redis = getRedisClient();
            if (redis.status === 'ready') {
                redis.publish(CHANNEL, JSON.stringify({ userId: String(userId), cutoff })).catch(() => {});
            }
        } catch {
            // Redis optional: this worker still refuses the tokens.
        }
    },

    /** True when the token (by its `iat`, in seconds) was issued before the user's cut-off. */
    isRevoked(userId: string | undefined, issuedAtSeconds: number | undefined): boolean {
        if (!userId || !issuedAtSeconds) return false;
        const cutoff = revokedBefore.get(String(userId));
        if (!cutoff) return false;
        if (Date.now() - cutoff > KEEP_MS) {
            revokedBefore.delete(String(userId));
            return false;
        }
        // `iat` has 1-second precision: a token issued in the same second as the
        // cut-off (e.g. the fresh one handed out right after a password change) is kept.
        return issuedAtSeconds < Math.floor(cutoff / 1000);
    },

    /** Listen for cut-offs published by other workers. Call once at startup. */
    initRedisSubscriber(): void {
        if (subscriberStarted || isTestEnv()) return;
        subscriberStarted = true;
        try {
            const sub = createSubscriberConnection('TokenRevocation');
            sub.subscribe(CHANNEL).catch(() => {});
            sub.on('message', (channel: string, raw: string) => {
                if (channel !== CHANNEL) return;
                try {
                    const msg = JSON.parse(raw);
                    if (msg?.userId && Number.isFinite(msg.cutoff)) remember(String(msg.userId), Number(msg.cutoff));
                } catch {
                    // ignore malformed messages
                }
            });
        } catch {
            // Redis optional.
        }
    },
};
