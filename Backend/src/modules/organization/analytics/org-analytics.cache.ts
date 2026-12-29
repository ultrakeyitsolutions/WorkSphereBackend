/**
 * ORG 12C: a short cache for organization analytics and health (read models, never authorization).
 *
 * Per process, keyed by company and the normalized request. Organization changes in this process
 * drop the company's entries at once (invalidateOrganizationAnalytics, called from the existing
 * organization notices); other workers see the change when their entry expires (TTL below), so
 * a figure is at most ANALYTICS_TTL_MS old. `fresh=1` on a request skips the cache.
 */
export const ANALYTICS_TTL_MS = 30_000;
const MAX_ENTRIES = 500;

interface Entry { at: number; value: Promise<unknown> }
const entries = new Map<string, Entry>();
const generation = new Map<string, number>();

const keyOf = (companyId: string, kind: string, params: unknown) => `${companyId}|${generation.get(companyId) ?? 0}|${kind}|${JSON.stringify(params)}`;

export const analyticsCacheStats = { hits: 0, misses: 0 };

export function cachedAnalytics<T>(companyId: string, kind: string, params: unknown, fresh: boolean, load: () => Promise<T>): Promise<T> {
    const key = keyOf(companyId, kind, params);
    const now = Date.now();
    const hit = entries.get(key);
    if (!fresh && hit && now - hit.at < ANALYTICS_TTL_MS) {
        analyticsCacheStats.hits++;
        return hit.value as Promise<T>;
    }
    analyticsCacheStats.misses++;
    const value = load();
    entries.set(key, { at: now, value });
    // A failed load is never served from the cache.
    value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
    if (entries.size > MAX_ENTRIES) {
        for (const [k, e] of entries) if (now - e.at >= ANALYTICS_TTL_MS || entries.size > MAX_ENTRIES) entries.delete(k);
    }
    return value;
}

/** Drops every cached figure of a company (an organization change happened in this process). */
export function invalidateOrganizationAnalytics(companyId: string): void {
    generation.set(companyId, (generation.get(companyId) ?? 0) + 1);
    for (const k of entries.keys()) if (k.startsWith(`${companyId}|`)) entries.delete(k);
}

/** Tests only. */
export function clearOrganizationAnalyticsCache(): void {
    entries.clear();
    generation.clear();
    analyticsCacheStats.hits = 0;
    analyticsCacheStats.misses = 0;
}
