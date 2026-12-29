import crypto from 'crypto';
import { Request } from 'express';
import { AuthSession, IAuthSessionDocument } from './auth-session.model';
import { UserMfa } from '../mfa/mfa-record.model';
import mongoose, { Types, ClientSession } from 'mongoose';
import { TokenRevocationService } from '../../../services/token-revocation.service';

export class SessionService {
    /**
     * Compute SHA-256 hash of refresh token
     */
    static hashToken(token: string): string {
        return crypto.createHash('sha256').update(token).digest('hex');
    }

    /**
     * Create a new session on login or MFA verification
     */
    static async createSession(params: {
        userId: string | Types.ObjectId;
        refreshToken: string;
        mfaVerifiedAt?: Date | null;
        req?: Request;
        deviceId?: string;
    }): Promise<IAuthSessionDocument | null> {
        try {
            const refreshTokenHash = this.hashToken(params.refreshToken);
            const deviceId = params.deviceId || crypto.randomUUID();
            const ipAddress = params.req
                ? (params.req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || params.req.ip || null
                : null;
            const userAgent = params.req?.headers['user-agent'] || null;

            // Refresh tokens expire in 7 days
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

            const userId = Types.ObjectId.isValid(params.userId)
                ? new Types.ObjectId(params.userId)
                : null;

            if (!userId) {
                // In non-ObjectId test environments, skip persisting session
                return null;
            }

            const session = new AuthSession({
                userId,
                deviceId,
                refreshTokenHash,
                // Only when a code was really checked: signing in with a password alone is not a verification.
                mfaVerifiedAt: params.mfaVerifiedAt ?? null,
                ipAddress,
                userAgent,
                lastUsedAt: new Date(),
                expiresAt,
                revokedAt: null,
            });

            await session.save();
            return session;
        } catch (err) {
            console.error('[SessionService] Failed to create session:', err);
            return null;
        }
    }

    /**
     * Validate an incoming refresh token against the active sessions.
     * `idleLimitMs` returns how long the session may stay unused; past that it is revoked.
     */
    static async validateSession(
        refreshToken: string,
        idleLimitMs?: () => Promise<number | null>
    ): Promise<IAuthSessionDocument | null> {
        try {
            const refreshTokenHash = this.hashToken(refreshToken);
            const session = await AuthSession.findOne({
                refreshTokenHash,
                revokedAt: null,
                expiresAt: { $gt: new Date() },
            });

            if (!session) {
                return null;
            }

            const limit = idleLimitMs ? await idleLimitMs() : null;
            if (limit !== null && session.lastUsedAt && Date.now() - new Date(session.lastUsedAt).getTime() > limit) {
                session.revokedAt = new Date();
                await session.save();
                return null;
            }

            session.lastUsedAt = new Date();
            await session.save();
            return session;
        } catch (err) {
            console.error('[SessionService] Failed to validate session:', err);
            return null;
        }
    }

    /**
     * Rotate refresh token hash on refresh
     */
    static async rotateSessionToken(
        oldRefreshToken: string,
        newRefreshToken: string
    ): Promise<IAuthSessionDocument | null> {
        try {
            const oldHash = this.hashToken(oldRefreshToken);
            const newHash = this.hashToken(newRefreshToken);

            const session = await AuthSession.findOne({
                refreshTokenHash: oldHash,
                revokedAt: null,
                expiresAt: { $gt: new Date() },
            });

            if (!session) {
                return null;
            }

            session.refreshTokenHash = newHash;
            session.lastUsedAt = new Date();
            await session.save();
            return session;
        } catch (err) {
            console.error('[SessionService] Failed to rotate session token:', err);
            return null;
        }
    }

    /**
     * Revoke session on logout
     */
    static async revokeSessionByToken(refreshToken: string): Promise<boolean> {
        try {
            const refreshTokenHash = this.hashToken(refreshToken);
            const result = await AuthSession.updateOne(
                { refreshTokenHash, revokedAt: null },
                { $set: { revokedAt: new Date() } }
            );
            return result.modifiedCount > 0;
        } catch (err) {
            console.error('[SessionService] Failed to revoke session by token:', err);
            return false;
        }
    }

    /**
     * Revoke single session by ID
     */
    static async revokeSessionById(userId: string, sessionId: string): Promise<boolean> {
        try {
            if (!Types.ObjectId.isValid(sessionId) || !Types.ObjectId.isValid(userId)) {
                return false;
            }
            const result = await AuthSession.updateOne(
                { _id: new Types.ObjectId(sessionId), userId: new Types.ObjectId(userId), revokedAt: null },
                { $set: { revokedAt: new Date() } }
            );
            return result.modifiedCount > 0;
        } catch (err) {
            console.error('[SessionService] Failed to revoke session by ID:', err);
            return false;
        }
    }

    /**
     * Revoke all sessions for a user (e.g., on password reset or logout-all)
     */
    static async revokeAllUserSessions(userId: string, session?: ClientSession): Promise<number> {
        try {
            if (!Types.ObjectId.isValid(userId)) {
                return 0;
            }
            const query = AuthSession.updateMany(
                { userId: new Types.ObjectId(userId), revokedAt: null },
                { $set: { revokedAt: new Date() } }
            );
            if (session) {
                query.session(session);
            }
            const result = await query;
            // Also refuse the user's current access tokens, not just their refresh tokens.
            TokenRevocationService.revokeUserTokens(userId);
            return result.modifiedCount;
        } catch (err) {
            console.error('[SessionService] Failed to revoke all user sessions:', err);
            return 0;
        }
    }

    /** Since when each of these people has two-factor on; people without it are missing. */
    static async mfaEnabledSince(userIds: unknown[]): Promise<Map<string, Date>> {
        const ids = [...new Set(userIds.map(String))].filter((id) => Types.ObjectId.isValid(id));
        if (ids.length === 0 || mongoose.connection.readyState !== 1) return new Map();
        const records = await UserMfa.find({ userId: { $in: ids }, enabledAt: { $ne: null } }).select('userId enabledAt').lean();
        return new Map(records.map((r) => [String(r.userId), r.enabledAt as Date]));
    }

    /** Sessions used to be marked as verified at every sign-in: a mark from before two-factor was on means nothing. */
    static realMfaVerifiedAt(verifiedAt: Date | null | undefined, enabledSince: Date | undefined): Date | null {
        return verifiedAt && enabledSince && verifiedAt >= enabledSince ? verifiedAt : null;
    }

    /**
     * Get active sessions for a user (for Settings -> Security Sessions UI)
     */
    static async getUserSessions(userId: string) {
        try {
            if (!Types.ObjectId.isValid(userId)) {
                return [];
            }
            const sessions = await AuthSession.find({
                userId: new Types.ObjectId(userId),
                revokedAt: null,
                expiresAt: { $gt: new Date() },
            })
                .sort({ lastUsedAt: -1 })
                .lean();

            const enabledAt = await this.mfaEnabledSince([userId]);
            return sessions.map((s) => ({
                id: s._id,
                deviceId: s.deviceId,
                ipAddress: s.ipAddress,
                userAgent: s.userAgent,
                mfaVerifiedAt: this.realMfaVerifiedAt(s.mfaVerifiedAt, enabledAt.get(String(s.userId))),
                lastUsedAt: s.lastUsedAt,
                createdAt: s.createdAt,
                expiresAt: s.expiresAt,
            }));
        } catch (err) {
            console.error('[SessionService] Failed to get user sessions:', err);
            return [];
        }
    }
}
