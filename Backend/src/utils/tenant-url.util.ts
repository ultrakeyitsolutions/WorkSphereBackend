import { env } from '../config/env';

/**
 * Helpers for per-company subdomains ({slug}.{platform-host}).
 *
 * Subdomain links are only emitted when TENANT_SUBDOMAINS_ENABLED=true, because
 * they require infrastructure outside this codebase:
 *   - wildcard DNS record   *.uworksphere.com  -> frontend server
 *   - wildcard TLS cert     *.uworksphere.com
 *   - web server/proxy accepting any *.uworksphere.com host
 * Without those, {slug}.uworksphere.com fails with DNS_PROBE_FINISHED_NXDOMAIN.
 */

/** Subdomains that never identify a company workspace. */
const RESERVED_SUBDOMAINS = new Set([
    'www', 'api', 'app', 'admin', 'superadmin', 'super-admin', 'backend', 'server',
    'mail', 'email', 'smtp', 'imap', 'pop', 'pop3', 'ftp', 'sftp', 'ns', 'ns1', 'ns2', 'dns',
    'cdn', 'static', 'assets', 'media', 'files', 'uploads', 'img', 'images',
    'status', 'docs', 'help', 'support', 'blog', 'auth', 'login', 'sso', 'account', 'accounts',
    'billing', 'dashboard', 'portal', 'socket', 'ws', 'wss', 'webhook', 'webhooks',
    'dev', 'staging', 'stage', 'test', 'qa', 'demo', 'beta', 'internal', 'localhost',
    'uworksphere', 'worksphere',
]);

export const SUBDOMAIN_MIN_LENGTH = 3;
export const SUBDOMAIN_MAX_LENGTH = 63;

export const isReservedSubdomain = (slug: string) => RESERVED_SUBDOMAINS.has(slug.toLowerCase());

/**
 * Strict validation of a subdomain chosen by an admin. Returns an error message,
 * or null when valid. Input is NOT silently rewritten — callers that want a
 * suggestion should use normalizeWorkspaceSlug() and show it to the user.
 */
export function validateSubdomain(input: unknown): string | null {
    if (typeof input !== 'string' || !input.trim()) return 'Subdomain is required';
    const value = input.trim();
    if (value !== value.toLowerCase()) return 'Use lowercase letters only';
    if (value.length < SUBDOMAIN_MIN_LENGTH) return `Use at least ${SUBDOMAIN_MIN_LENGTH} characters`;
    if (value.length > SUBDOMAIN_MAX_LENGTH) return `Use at most ${SUBDOMAIN_MAX_LENGTH} characters`;
    if (!/^[a-z0-9-]+$/.test(value)) return 'Only lowercase letters, numbers and hyphens are allowed';
    if (value.startsWith('-') || value.endsWith('-')) return 'Cannot start or end with a hyphen';
    if (value.includes('--')) return 'Cannot contain consecutive hyphens';
    if (/^xn--/.test(value)) return 'Punycode subdomains are not allowed';
    if (RESERVED_SUBDOMAINS.has(value)) return `"${value}" is reserved`;
    return null;
}

/** Suggest a valid, non-reserved subdomain from a company name (may still be taken). */
export function suggestSubdomain(companyName: string): string {
    let base = normalizeWorkspaceSlug(companyName).replace(/-{2,}/g, '-');
    if (base.length < SUBDOMAIN_MIN_LENGTH) base = (base + '-team').replace(/^-/, '');
    if (RESERVED_SUBDOMAINS.has(base)) base = `${base}-team`;
    return base.slice(0, SUBDOMAIN_MAX_LENGTH).replace(/-+$/g, '');
}

/**
 * Turns a company name or requested slug into a valid DNS label:
 * lowercase a-z, 0-9 and "-", no leading/trailing "-", max 63 chars.
 * e.g. "Manohar Pvt. Ltd!" -> "manohar-pvt-ltd"
 */
export function normalizeWorkspaceSlug(input: string): string {
    return (input || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 63)
        .replace(/-+$/g, '');
}

const isLocalHost = (host: string) =>
    host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || host === '0.0.0.0';

/** Platform root URL without trailing slash, e.g. "https://uworksphere.com". */
export function getPlatformRootUrl(): string {
    return (env.APP_URL || 'https://uworksphere.com').trim().replace(/\/+$/, '');
}

/** Bare platform host, e.g. "uworksphere.com" (scheme, port, path and leading "www." stripped). */
export function getPlatformHost(): string {
    return getPlatformRootUrl()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .split(':')[0]
        .toLowerCase()
        .replace(/^www\./, '');
}

export function tenantSubdomainsEnabled(): boolean {
    return env.TENANT_SUBDOMAINS_ENABLED && !isLocalHost(getPlatformHost());
}

/**
 * Public frontend base URL for a company.
 * Subdomains on  -> https://{slug}.{platform-host}
 * Subdomains off -> APP_URL (central domain; tenant is enforced by token/membership instead)
 */
export function buildTenantBaseUrl(slug?: string | null): string {
    if (slug && tenantSubdomainsEnabled()) {
        return `https://${slug.toLowerCase()}.${getPlatformHost()}`;
    }
    return getPlatformRootUrl();
}

/** Hosts under the platform domain that are infrastructure, never a company. */
const NON_TENANT_HOSTS = new Set(['www', 'api']);

/** Lowercased bare hostname (no scheme, port or path), or null if malformed. */
export function normalizeHost(raw?: string | null): string | null {
    if (!raw || typeof raw !== 'string') return null;
    const host = raw
        .trim()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .split(':')[0]
        .toLowerCase()
        .replace(/\.$/, '');
    if (!host || host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) return null;
    return host;
}

/**
 * Returns the company subdomain if `rawHost` is "{label}.{platform-host}", else null.
 * Any single label counts (even one that is reserved for NEW companies), so an
 * unknown or reserved subdomain is reported as "company not found" instead of
 * silently being treated as the main site.
 */
export function extractTenantSlugFromHost(rawHost?: string | null): string | null {
    const host = normalizeHost(rawHost);
    if (!host) return null;

    const suffix = `.${getPlatformHost()}`;
    if (!host.endsWith(suffix)) return null;

    const prefix = host.slice(0, -suffix.length);
    // Only a single DNS label counts as a workspace (no nested subdomains).
    if (!prefix || prefix.includes('.') || NON_TENANT_HOSTS.has(prefix)) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(prefix)) return null;
    return prefix;
}

/**
 * Company subdomain implied by where the request came from (null = main site).
 *
 * Uses the FIRST header that is present, in order: Origin (set by the browser,
 * not forgeable by page JS) → Referer → X-Forwarded-Host (set by nginx) → Host.
 * Taking the first *present* header (not the first that happens to look like a
 * company) means a request made from the main site is never attributed to a
 * company just because it reached a company host, and vice versa.
 *
 * Returns null while TENANT_SUBDOMAINS_ENABLED is off, so the whole tenant layer
 * is inert until switched on.
 */
export function extractTenantSlugFromRequest(req: any): string | null {
    if (!req?.headers || !tenantSubdomainsEnabled()) return null;
    return extractTenantSlugFromHost(getRequestSourceHost(req));
}

/** The host the request originated from (see extractTenantSlugFromRequest). */
export function getRequestSourceHost(req: any): string | null {
    const h = req?.headers || {};
    const first = (v: unknown) => {
        const value = Array.isArray(v) ? v[0] : v;
        return typeof value === 'string' && value.trim() && value.trim() !== 'null'
            ? value.split(',')[0].trim()
            : null;
    };
    return first(h.origin) || first(h.referer) || first(h['x-forwarded-host']) || first(h.host);
}
