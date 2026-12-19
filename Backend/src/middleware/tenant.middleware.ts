import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { Company } from '../modules/super-admin/companies/company.model';
import { sendError } from '../utils/response';
import { extractTenantSlugFromRequest } from '../utils/tenant-url.util';
import { TenantResolverService } from '../services/tenant-resolver.service';

/**
 * Sanitizes and extracts the clean hostname, stripping any port numbers and preventing header injection.
 */
export const sanitizeHostHeader = (rawHost?: string): string | null => {
    if (!rawHost) return null;
    const clean = rawHost.trim().split(':')[0].toLowerCase();
    if (!/^[a-zA-Z0-9.-]+$/.test(clean)) {
        return null;
    }
    return clean;
};

/**
 * Paths that must keep working on an unknown or suspended company subdomain,
 * so the frontend can render its "Company not found" / "Account suspended"
 * pages and branding. Everything else is blocked on such hosts.
 */
const TENANT_GATE_ALLOWLIST = [
    /^\/(v1\/)?public\//,   // /api/v1/public/tenant, /api/v1/public/branding/*
    /^\/health$/,
];

/**
 * Middleware: resolves the tenant from the REQUEST HOST ONLY ({slug}.<platform>).
 *
 * Client-supplied tenant headers (x-tenant-id / x-tenant-slug / x-workspace)
 * and query parameters are deliberately NOT trusted for tenant resolution.
 *
 * - main domain                → no tenant (req.hostTenant = null), continue
 * - unknown subdomain          → 404 TENANT_NOT_FOUND (except allowlisted paths)
 * - suspended/inactive company → 403 TENANT_SUSPENDED (except allowlisted paths)
 * - active company             → req.hostTenant / req.resolvedTenant set, continue
 *
 * Inert while TENANT_SUBDOMAINS_ENABLED=false (extractTenantSlugFromRequest → null).
 */
export const resolveTenantContext = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
) => {
    try {
        const slug = extractTenantSlugFromRequest(req);
        (req as any).hostTenantSlug = slug;
        if (!slug) {
            (req as any).hostTenant = null;
            return next();
        }

        const tenant = await TenantResolverService.resolveBySlug(slug);
        const path = req.path || '';
        const allowlisted = TENANT_GATE_ALLOWLIST.some((re) => re.test(path));

        if (!tenant) {
            if (allowlisted) {
                (req as any).hostTenant = null;
                return next();
            }
            return res.status(404).json({
                success: false,
                code: 'TENANT_NOT_FOUND',
                message: 'No company workspace exists at this address.',
            });
        }

        if (tenant.status !== 'ACTIVE' && !allowlisted) {
            return res.status(403).json({
                success: false,
                code: 'TENANT_SUSPENDED',
                message:
                    tenant.status === 'SUSPENDED'
                        ? 'This company account is suspended. Please contact your administrator.'
                        : 'This company account is not active.',
            });
        }

        (req as any).hostTenant = tenant;
        req.resolvedTenant = tenant;
        return next();
    } catch (err: any) {
        return sendError(res, 'Failed to resolve tenant context', 500);
    }
};

/**
 * Middleware: Enforces tenant isolation on protected requests.
 * Never trusts a client-supplied tenantId as proof of authorization!
 * Validates that authenticated user can ONLY access resources within their assigned tenant.
 */
export const requireTenantScope = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
) => {
    const user = req.user;
    if (!user) {
        return sendError(res, 'Authentication required', 401);
    }

    // SuperAdmin has platform-wide authority
    if (user.role === 'SUPER_ADMIN') {
        return next();
    }

    const authenticatedCompanyId = user.companyId ? String(user.companyId) : null;
    const authenticatedTenantId = user.tenantId || authenticatedCompanyId;

    if (!authenticatedCompanyId) {
        return sendError(res, 'User is not assigned to any organization', 403);
    }

    // Check if the request specifies a target company / tenant in params, headers, or body
    const paramCompanyId = (req.params.companyId || req.params.tenantId) as string;
    const headerCompanyId = (req.headers['x-tenant-id'] || req.headers['x-company-id']) as string;
    const bodyCompanyId = req.body?.companyId as string;

    const targetCompanyId = paramCompanyId || headerCompanyId || bodyCompanyId;

    if (targetCompanyId) {
        const isMatch =
            targetCompanyId === authenticatedCompanyId ||
            targetCompanyId === authenticatedTenantId;

        if (!isMatch) {
            return sendError(
                res,
                'Cross-tenant access forbidden. You cannot access or modify resources belonging to another organization.',
                403
            );
        }
    }

    // Attach verified tenant context to request
    req.tenantId = authenticatedTenantId || undefined;
    req.tenantSlug = user.tenantSlug;

    return next();
};

/**
 * Middleware: Ensures the user's company is currently ACTIVE and not SUSPENDED.
 */
export const verifyTenantActive = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
) => {
    const user = req.user;
    if (!user || user.role === 'SUPER_ADMIN') {
        return next();
    }

    if (user.companyId) {
        const company = await Company.findById(user.companyId);
        if (!company) {
            return sendError(res, 'Organization account not found', 404);
        }

        if (company.status === 'SUSPENDED') {
            return sendError(res, 'Your organization account is currently suspended. Access denied.', 403);
        }

        if (company.status === 'DELETED' || !company.isActive) {
            return sendError(res, 'Your organization account is no longer active.', 403);
        }
    }

    return next();
};

export default {
    resolveTenantContext,
    requireTenantScope,
    verifyTenantActive,
    sanitizeHostHeader,
};
