import { Company } from '../modules/super-admin/companies/company.model';

/**
 * Resolves a company subdomain (Company.slug) to a verified tenant.
 *
 * Small in-process cache (TTL 30s) keeps per-request host checks cheap. It is
 * invalidated immediately on this worker when a company is suspended, activated
 * or its subdomain changes; other workers converge within the TTL. Status checks
 * that must be instant (authenticated requests) also re-read the company from
 * the database in the auth middleware.
 */

export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'INACTIVE';

export interface ResolvedTenant {
    companyId: string;
    tenantId: string;
    slug: string;
    name: string;
    status: TenantStatus;
}

const TTL_MS = 30_000;
const MAX_ENTRIES = 5_000;
const cache = new Map<string, { value: ResolvedTenant | null; at: number }>();

function toStatus(company: any): TenantStatus {
    if (company.status === 'SUSPENDED') return 'SUSPENDED';
    if (company.status !== 'ACTIVE' || company.isActive === false) return 'INACTIVE';
    return 'ACTIVE';
}

export class TenantResolverService {
    /** Returns the tenant for a subdomain, or null when no (non-deleted) company has it. */
    static async resolveBySlug(slug: string): Promise<ResolvedTenant | null> {
        const key = String(slug || '').toLowerCase();
        if (!key) return null;

        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

        const company: any = await Company.findOne({ slug: key, status: { $ne: 'DELETED' } })
            .select('_id tenantId slug name status isActive')
            .lean();

        const value: ResolvedTenant | null = company
            ? {
                  companyId: String(company._id),
                  tenantId: company.tenantId || String(company._id),
                  slug: company.slug,
                  name: company.name,
                  status: toStatus(company),
              }
            : null;

        if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
        cache.set(key, { value, at: Date.now() });
        return value;
    }

    /** Drop cached entries (call after suspend / activate / subdomain change). */
    static invalidate(...slugs: Array<string | null | undefined>) {
        for (const s of slugs) if (s) cache.delete(String(s).toLowerCase());
    }

    static clear() {
        cache.clear();
    }
}

export default TenantResolverService;
