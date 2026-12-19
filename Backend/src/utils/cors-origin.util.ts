import { env } from '../config/env';
import { getPlatformHost } from './tenant-url.util';

/**
 * Single source of truth for which browser origins may call the API and open
 * Socket.IO connections (credentials enabled):
 *   - exact entries in CORS_ORIGIN
 *   - https://<platform-host>, https://www.<platform-host> and every company
 *     subdomain https://{slug}.<platform-host>
 *   - verified white-label custom domains (cached lookup)
 *   - localhost / 127.0.0.1 outside production
 */
const allowedOrigins = (env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

if (env.NODE_ENV === 'production') {
    const devOrigins = allowedOrigins.filter((o) => /^http:\/\//i.test(o) || /localhost|127\.0\.0\.1/i.test(o));
    if (devOrigins.length) {
        console.warn(`[CORS] Production CORS_ORIGIN includes development origins: ${devOrigins.join(', ')}. Remove them from the server's .env.`);
    }
}

const customDomainCache = new Map<string, { ok: boolean; at: number }>();
const CUSTOM_DOMAIN_TTL_MS = 5 * 60 * 1000;
/** Any website can send any Origin header, so the cache must not grow without limit. */
const CUSTOM_DOMAIN_CACHE_MAX = 1000;

async function isVerifiedCustomDomain(host: string): Promise<boolean> {
    const hit = customDomainCache.get(host);
    if (hit && Date.now() - hit.at < CUSTOM_DOMAIN_TTL_MS) return hit.ok;
    let ok = false;
    try {
        const { WhiteLabelSettings } = await import('../modules/super-admin/white-label/white-label.model.js');
        ok = !!(await WhiteLabelSettings.exists({ customDomain: host, domainVerificationStatus: 'VERIFIED' }));
    } catch {
        ok = false;
    }
    if (customDomainCache.size >= CUSTOM_DOMAIN_CACHE_MAX) {
        const oldest = customDomainCache.keys().next().value;
        if (oldest !== undefined) customDomainCache.delete(oldest);
    }
    customDomainCache.set(host, { ok, at: Date.now() });
    return ok;
}

export async function isAllowedOrigin(origin: string | undefined | null): Promise<boolean> {
    if (!origin) return true; // same-origin requests, curl, server-to-server
    if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) return true;

    let url: URL;
    try {
        url = new URL(origin);
    } catch {
        return false;
    }
    const host = url.hostname.toLowerCase();
    if (env.NODE_ENV !== 'production' && (host === 'localhost' || host === '127.0.0.1')) return true;

    const platformHost = getPlatformHost();
    if (url.protocol === 'https:' && (host === platformHost || host.endsWith(`.${platformHost}`))) return true;

    // Custom domains are served over https in production; don't spend a
    // database lookup on anything else.
    if (env.NODE_ENV === 'production' && url.protocol !== 'https:') return false;
    return isVerifiedCustomDomain(host);
}

/** Adapter for the `cors` package and Socket.IO's `cors.origin` option. */
export const corsOriginCallback = (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
) => {
    isAllowedOrigin(origin)
        .then((ok) => callback(null, ok))
        .catch(() => callback(null, false));
};
