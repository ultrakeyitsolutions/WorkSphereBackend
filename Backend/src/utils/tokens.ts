import jwt from 'jsonwebtoken';
import { env } from '../config/env';

export interface TokenPayload {
    userId: string;
    email: string;
    role: string;
    /** Set for company-member users so controllers can always derive it from the token */
    companyId?: string;
    /** Multi-tenant identifiers for white labeling and tenant isolation */
    tenantId?: string;
    tenantSlug?: string;

    // JWT standard & Impersonation specific
    sub?: string;
    authUserId?: string;
    effectiveUserId?: string;
    sessionUserId?: string;
    isImpersonating?: boolean;
    impersonationSessionId?: string;
    sessionType?: 'NORMAL' | 'IMPERSONATION';
    impersonatedBy?: string;

    /** Login session id (refresh-token session). Lets a revoked session's access tokens be refused at once. */
    sid?: string;

    /** Set only on file stream tokens (see generateStreamToken). */
    scope?: 'file-stream';
    fileId?: string;
}

/** Only HS256 is ever issued; refusing anything else blocks algorithm-confusion tricks. */
const ALGORITHMS: jwt.Algorithm[] = ['HS256'];

/** Lifetime of a file stream token (STREAM_TOKEN_TTL_MINUTES, default 30). */
export const streamTokenTtlSeconds = () => Math.max(60, (Number(process.env.STREAM_TOKEN_TTL_MINUTES) || 30) * 60);

/** Remove JWT bookkeeping claims so a payload taken from a decoded token can be re-signed. */
const stripClaims = (payload: TokenPayload & { iat?: number; exp?: number; nbf?: number }) => {
    const { iat: _iat, exp: _exp, nbf: _nbf, scope: _scope, fileId: _fileId, ...rest } = payload;
    return rest;
};

/** Access token lifetime. */
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

export const generateAccessToken = (payload: TokenPayload): string => {
    return jwt.sign(payload, env.JWT_ACCESS_SECRET, { expiresIn: ACCESS_TOKEN_TTL_MS / 1000, algorithm: 'HS256' });
};

export const generateRefreshToken = (payload: TokenPayload): string => {
    return jwt.sign(payload, env.JWT_REFRESH_SECRET, { expiresIn: '7d', algorithm: 'HS256' });
};

/**
 * Verify a normal access token. File stream tokens are signed with the same
 * secret, so they are refused here: a leaked media URL must never work as a
 * login token.
 */
export const verifyAccessToken = (token: string): TokenPayload => {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ALGORITHMS }) as TokenPayload;
    if (decoded.scope) throw new jwt.JsonWebTokenError('token scope not allowed here');
    return decoded;
};

export const verifyRefreshToken = (token: string): TokenPayload => {
    return jwt.verify(token, env.JWT_REFRESH_SECRET, { algorithms: ALGORITHMS }) as TokenPayload;
};

/**
 * A short-lived token that can only stream or download ONE file. Used in
 * `<video src>` / `<img src>` URLs, where an Authorization header can't be sent,
 * so the main access token never has to appear in a URL (and in logs).
 */
export const generateStreamToken = (user: TokenPayload, fileId: string): string => {
    return jwt.sign(
        { ...stripClaims(user as any), scope: 'file-stream', fileId: String(fileId) },
        env.JWT_ACCESS_SECRET,
        { expiresIn: streamTokenTtlSeconds(), algorithm: 'HS256' }
    );
};

/**
 * Verify a token passed in the URL of a file stream/download request. Accepts
 * a stream token for this exact file, or (until every client sends stream
 * tokens) a normal access token unless ALLOW_ACCESS_TOKEN_IN_URL=false.
 */
export const verifyUrlToken = (token: string, fileId: string): TokenPayload => {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ALGORITHMS }) as TokenPayload;
    if (decoded.scope === 'file-stream') {
        if (!decoded.fileId || decoded.fileId !== fileId) {
            throw new jwt.JsonWebTokenError('stream token is for a different file');
        }
        return decoded;
    }
    if (decoded.scope) throw new jwt.JsonWebTokenError('token scope not allowed here');
    if (process.env.ALLOW_ACCESS_TOKEN_IN_URL === 'false') {
        throw new jwt.JsonWebTokenError('access tokens are not accepted in URLs');
    }
    return decoded;
};
