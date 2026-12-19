import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { WhiteLabelSettings } from './white-label.model';
import { Company } from '../companies/company.model';
import { TenantResolverService } from '../../../services/tenant-resolver.service';
import {
    extractTenantSlugFromRequest,
    extractTenantSlugFromHost,
    buildTenantBaseUrl,
    tenantSubdomainsEnabled,
} from '../../../utils/tenant-url.util';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit.store';
import { isWhiteLabelEntitled } from './white-label.entitlement';

/**
 * GET /api/v1/public/tenant[?subdomain=acme]
 *
 * Public, read-only description of the workspace behind a subdomain. Used by
 * the Next.js proxy (server-side, passes ?subdomain=) and the browser (host-based)
 * to decide between: main site / company portal / "not found" / "suspended",
 * and to render the company's branding before login.
 *
 * Exposes ONLY non-sensitive presentation data: no ids, emails, plans or settings.
 * Resolving a subdomain here grants nothing — authorization happens elsewhere.
 */

const router = Router();

const limiter = rateLimit({
    store: new RedisRateLimitStore('public-tenant'),
    passOnStoreError: true,
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests' },
});

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const safeUrl = (v: unknown) =>
    typeof v === 'string' && v.length < 2048 &&
    (/^https:\/\//i.test(v) || (process.env.NODE_ENV !== 'production' && /^http:\/\//i.test(v)))
        ? v
        : null;

export type PublicTenantStatus = 'MAIN' | 'ACTIVE' | 'SUSPENDED' | 'INACTIVE' | 'NOT_FOUND';

router.get('/', limiter, async (req: Request, res: Response) => {
    try {
        // Host-derived subdomain wins; ?subdomain= is for server-side callers.
        let slug = extractTenantSlugFromRequest(req);
        if (!slug && typeof req.query.subdomain === 'string') {
            const q = req.query.subdomain.trim().toLowerCase();
            slug = LABEL.test(q) ? q : extractTenantSlugFromHost(q);
            if (!slug && q) {
                return res.status(400).json({ success: false, message: 'Invalid subdomain' });
            }
        }

        res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
        res.setHeader('Vary', 'Origin, Host, X-Forwarded-Host');

        if (!slug) {
            return res.json({ success: true, data: { status: 'MAIN' as PublicTenantStatus, subdomainsEnabled: tenantSubdomainsEnabled() } });
        }

        const tenant = await TenantResolverService.resolveBySlug(slug);
        if (!tenant) {
            return res.json({ success: true, data: { status: 'NOT_FOUND' as PublicTenantStatus, subdomain: slug } });
        }

        const base = {
            subdomain: tenant.slug,
            displayName: tenant.name,
            portalUrl: buildTenantBaseUrl(tenant.slug),
        };

        if (tenant.status !== 'ACTIVE') {
            // Name only — no branding assets for a suspended/inactive workspace.
            return res.json({ success: true, data: { status: tenant.status as PublicTenantStatus, ...base } });
        }

        const [wl, company]: [any, any] = await Promise.all([
            WhiteLabelSettings.findOne({ companyId: tenant.companyId }).lean(),
            Company.findById(tenant.companyId).select('logoUrl').lean(),
        ]);
        // Saved branding shows only while it is switched on AND the plan includes white-labeling;
        // otherwise the portal falls back to the defaults.
        const enabled = !!wl?.enabled && (await isWhiteLabelEntitled(String(tenant.companyId)));
        const branding = {
            whiteLabelEnabled: enabled,
            displayName: (enabled && wl?.displayName) || tenant.name,
            appTitle: (enabled && wl?.appTitle) || tenant.name,
            // Every company portal shows its own logo: the white-label logo when that is
            // on, otherwise the logo from the company profile.
            logoUrl: safeUrl((enabled && wl?.logoUrl) || company?.logoUrl || null),
            faviconUrl: safeUrl(enabled ? wl?.faviconUrl : null),
            // Colours are not part of white-labeling.
            primaryColor: null,
            secondaryColor: null,
            loginHeading: (enabled && wl?.loginPage?.heading) || `Welcome to ${tenant.name}`,
            loginSubtitle: (enabled && wl?.loginPage?.subtitle) || null,
            loginBannerUrl: enabled ? safeUrl(wl?.loginPage?.bannerImageUrl || wl?.loginPage?.backgroundImageUrl || null) : null,
            hidePlatformBranding: !!(enabled && wl?.loginPage?.hideWorkSphereBranding),
        };

        return res.json({ success: true, data: { status: 'ACTIVE' as PublicTenantStatus, ...base, branding } });
    } catch {
        return res.status(500).json({ success: false, message: 'Failed to resolve workspace' });
    }
});

export default router;
