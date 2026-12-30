import { Response, NextFunction } from 'express';
import { verifyAccessToken, verifyUrlToken } from '../utils/tokens';
import { sendError } from '../utils/response';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { User } from '../modules/users/user.model';
import { Company } from '../modules/super-admin/companies/company.model';
import { ImpersonationSession } from '../modules/super-admin/impersonation/impersonation.model';
import { ImpersonationStatus } from '../modules/super-admin/impersonation/impersonation.types';
import { AuditLogService } from '../modules/audit-logs/audit-log.service';
import { AuditAction } from '../modules/audit-logs/audit-log.types';
import { AuthContextCache, CachedAuthUser, CachedAuthCompany } from '../services/auth-context-cache.service';
import { extractTenantSlugFromRequest } from '../utils/tenant-url.util';
import { TenantResolverService, ResolvedTenant } from '../services/tenant-resolver.service';
import CompanyMember from '../modules/companyadmin/invitations/company-member.model';
import { TenantMembership } from '../modules/super-admin/white-label/tenant-membership.model';
import { TokenRevocationService } from '../services/token-revocation.service';
import { SuperAdminStatusService } from '../services/super-admin-status.service';
import { PlatformSettingsService } from '../modules/super-admin/platform-settings/platform-settings.service';
import { CompanySecurityPolicyService } from '../modules/companyadmin/settings/company-security-policy.service';
import { CompanyActorService } from '../modules/access-control/actor.service';
import { env } from '../config/env';
import { canImpersonate, isPlatformPath, platformRoleAllows, platformRoleOf } from '../modules/super-admin/team/platform-access';
import { setMonitoringUser } from '../utils/monitoring';

/** Tenant of the host this request came from (null on the main domain). */
async function getHostTenant(req: AuthenticatedRequest): Promise<ResolvedTenant | null | 'UNKNOWN'> {
    const cached = (req as any).hostTenant;
    if (cached !== undefined) return cached;
    const slug = extractTenantSlugFromRequest(req);
    if (!slug) return null;
    const tenant = await TenantResolverService.resolveBySlug(slug);
    return tenant || 'UNKNOWN';
}

/**
 * Is the user still allowed into `companyId`? Re-checked on every request.
 *
 * - Primary company (user.companyId): suspension/removal is already reflected on
 *   the user account itself (status/isActive, or companyId moved elsewhere on
 *   removal), which the caller checks — no extra query on the hot path.
 * - Any other company (multi-company users): requires an ACTIVE CompanyMember
 *   or TenantMembership row, so removal/suspension there takes effect immediately.
 */
/** Routes still allowed while a forced password change is pending. */
/** Writes still allowed in a read-only impersonation: leaving it and token housekeeping. */
const READ_ONLY_ALLOWED = [
    /\/impersonation\/stop(\?|$)/,
    /\/auth\/(refresh|refresh-token|logout)(\?|$)/,
];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const PASSWORD_CHANGE_ALLOWED = [
    /\/auth\/change-password(\?|$)/,
    /\/auth\/logout(-all)?(\?|$)/,
    /\/auth\/session(\?|$)/,
    /\/auth\/mfa\/status(\?|$)/,
];

/** Routes still allowed while an admin has to set up required two-factor authentication. */
const MFA_SETUP_ALLOWED = [
    /\/auth\/mfa\//,
    /\/auth\/change-password(\?|$)/,
    /\/auth\/logout(-all)?(\?|$)/,
    /\/auth\/sessions?(\/|\?|$)/,
];

/** Writes still allowed while a signed-up company has not paid: paying, signing out, asking for help. */
const LOCKED_ALLOWED = /^(\/public)?\/api\/(v1\/)?(auth|payments|notifications|legal|(company|company-admin|companyadmin)\/(billing|support-tickets))(\/|\?|$)/;

async function hasActiveMembership(user: any, companyId: string, _role: string): Promise<boolean> {
    // No primary company recorded (legacy accounts): keep prior behaviour — the
    // account-status and company-status checks in the caller still apply.
    if (!user.companyId || String(user.companyId) === String(companyId)) return true;
    const userId = String(user._id);
    const cached = AuthContextCache.getMembership(userId, String(companyId));
    if (cached !== undefined) return cached;

    let active: boolean;
    const member: any = await CompanyMember.findOne({ userId: user._id, companyId }, 'status', { lean: true });
    if (member) {
        active = member.status === 'ACTIVE';
    } else {
        const tm = await TenantMembership.findOne({ userId: user._id, companyId, status: 'ACTIVE' }, '_id', { lean: true });
        active = !!tm;
    }
    AuthContextCache.setMembership(userId, String(companyId), active);
    return active;
}

/** Fields the status checks below need — nothing else is loaded. */
const AUTH_USER_FIELDS = 'isActive isDeleted status accountStatus mustChangePassword mfaEnabled platformRole companyId role';
const AUTH_COMPANY_FIELDS = 'status isActive signupAccessEndsAt';

async function loadAuthUser(userId: string): Promise<CachedAuthUser | null> {
    const cached = AuthContextCache.getUser(userId);
    if (cached) return cached;
    const user = await (User.findById(userId, AUTH_USER_FIELDS, { lean: true }) as any).populate('role', 'name');
    if (user) AuthContextCache.setUser(userId, user);
    return user || null;
}

async function loadAuthCompany(companyId: string): Promise<CachedAuthCompany | null> {
    const cached = AuthContextCache.getCompany(companyId);
    if (cached) return cached;
    const company = await Company.findById(companyId, AUTH_COMPANY_FIELDS, { lean: true });
    if (company) AuthContextCache.setCompany(companyId, company as any);
    return (company as any) || null;
}

const IP_NOT_ALLOWED = 'The superadmin area can only be used from an approved network.';

/** GET/HEAD …/files/:fileId/stream|download — the only URLs that may carry `?token=`. */
const MEDIA_URL_RE = /\/files\/([a-f0-9]{24})\/(stream|download)\/?$/i;
function fileIdFromMediaUrl(req: AuthenticatedRequest): string | null {
    if (req.method !== 'GET' && req.method !== 'HEAD') return null;
    const path = (req.originalUrl || req.url || '').split('?')[0];
    const m = MEDIA_URL_RE.exec(path);
    return m ? m[1].toLowerCase() : null;
}

/** `authenticate` is mounted at several levels; this lets it run only once per request. */
const markAuthenticated = (req: AuthenticatedRequest) => {
    (req as any)._authenticated = true;
    // Errors/traces from this request show who hit them (id, role, company — no personal data).
    setMonitoringUser(req.user as any);
};

export const authenticate = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
) => {
    // Already verified earlier in this request (e.g. mount-level + router-level guard).
    if ((req as any)._authenticated && req.currentUser) {
        return next();
    }

    try {
        let token: string | undefined;
        let urlFileId: string | null = null;
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.split(' ')[1];
        } else if (req.query?.token && typeof req.query.token === 'string') {
            // A token in the URL is only accepted where a browser can't send a
            // header: <video>/<img>/download links for one file.
            urlFileId = fileIdFromMediaUrl(req);
            if (urlFileId) token = req.query.token;
        }

        if (!token) {
            return sendError(res, 'Authorization token is required', 401);
        }

        const decoded = urlFileId ? verifyUrlToken(token, urlFileId) : verifyAccessToken(token);
        if (TokenRevocationService.isRevoked(decoded.userId, (decoded as any).iat)) {
            return sendError(res, 'Your session has ended. Please sign in again.', 401, undefined, 'SESSION_REVOKED');
        }
        req.user = decoded;

        // ── 1. Check if token represents an impersonation session ────────────
        if (
            decoded.isImpersonating ||
            decoded.sessionType === 'IMPERSONATION' ||
            decoded.impersonationSessionId
        ) {
            let session: any = null;
            if (decoded.impersonationSessionId) {
                session = await ImpersonationSession.findOne({
                    sessionId: decoded.impersonationSessionId,
                });
            } else {
                const authUserId = decoded.authUserId || decoded.sessionUserId;
                if (authUserId) {
                    session = await ImpersonationSession.findOne({
                        originalUserId: authUserId,
                        targetUserId: decoded.userId,
                    }).sort({ startedAt: -1 });
                }
            }

            if (!session) {
                return sendError(res, 'Impersonation session not found or invalid', 401);
            }

            if (session.status === ImpersonationStatus.ENDED) {
                return sendError(res, 'Impersonation session has ended', 401);
            }

            // Verify session expiration against authoritative database record
            if (
                session.status === ImpersonationStatus.EXPIRED ||
                (session.expiresAt && session.expiresAt.getTime() <= Date.now())
            ) {
                if (session.status !== ImpersonationStatus.EXPIRED) {
                    session.status = ImpersonationStatus.EXPIRED;
                    session.endedAt = new Date();
                    await session.save();

                    await AuditLogService.log({
                        action: AuditAction.IMPERSONATION_EXPIRED,
                        actorId: String(session.originalUserId),
                        targetUserId: String(session.targetUserId),
                        companyId: session.targetCompanyId ? String(session.targetCompanyId) : null,
                        metadata: { sessionId: session.sessionId },
                        success: true,
                        description: `Impersonation session ${session.sessionId} expired`,
                        req,
                    });
                }
                return sendError(res, 'Impersonation session has expired', 401);
            }

            // Verify original Super Admin identity
            const actualAdmin = await (User.findById(session.originalUserId) as any).populate('role');
            if (!actualAdmin || !actualAdmin.isActive) {
                return sendError(res, 'Original administrator account is inactive', 401);
            }

            // Verify target user identity and status
            const targetUser = await (User.findById(session.targetUserId) as any).populate('role');
            if (!targetUser) {
                return sendError(res, 'Target user not found', 401);
            }
            if (!targetUser.isActive || targetUser.status !== 'ACTIVE' || (targetUser as any).accountStatus === 'SUSPENDED') {
                return sendError(res, 'Target user account is suspended or deactivated', 403);
            }

            // Verify target company status
            if (targetUser.companyId) {
                const company = await Company.findById(targetUser.companyId);
                if (!company) {
                    return sendError(res, 'Organization not found', 401);
                }
                if (company.status === 'SUSPENDED') {
                    return sendError(res, 'Your organization account is currently suspended.', 403);
                }
                if (company.status === 'DELETED' || !company.isActive) {
                    return sendError(res, 'Your organization account is no longer active.', 403);
                }
            }

            // On a company subdomain the impersonated user must belong to that company.
            const impHost = await getHostTenant(req);
            if (impHost === 'UNKNOWN') return sendError(res, 'No company workspace exists at this address.', 404);
            if (impHost && String(targetUser.companyId || '') !== impHost.companyId) {
                return sendError(res, 'This session belongs to a different organization workspace.', 403);
            }

            const actualAdminRole = (actualAdmin.role as any)?.name || 'SUPER_ADMIN';
            const targetRoleName = (targetUser.role as any)?.name || decoded.role;

            // Enforce tenant boundary for Company Admin impersonation sessions
            if (actualAdminRole !== 'SUPER_ADMIN') {
                if (
                    !actualAdmin.companyId ||
                    !targetUser.companyId ||
                    String(actualAdmin.companyId) !== String(targetUser.companyId)
                ) {
                    return sendError(res, 'Cross-tenant impersonation session is invalid', 403);
                }
            }

            // Staff limits also hold while impersonating (some platform routes accept these sessions).
            if (actualAdminRole === 'SUPER_ADMIN') {
                const url = req.originalUrl || req.url;
                if (!PlatformSettingsService.superAdminIpAllowed(req.ip)) return sendError(res, IP_NOT_ALLOWED, 403, undefined, 'IP_NOT_ALLOWED');
                const staffRole = platformRoleOf(actualAdmin);
                if (!canImpersonate(staffRole) || (isPlatformPath(url) && !platformRoleAllows(staffRole, req.method, url))) {
                    return sendError(res, 'Your platform role does not allow this.', 403, undefined, 'PLATFORM_ROLE_DENIED');
                }
            }

            // Dual Identity Context Attachment
            req.authenticatedUser = {
                userId: String(actualAdmin._id),
                email: actualAdmin.email,
                role: actualAdminRole,
            };

            req.currentUser = {
                userId: String(targetUser._id),
                email: targetUser.email,
                role: targetRoleName,
                companyId: targetUser.companyId ? String(targetUser.companyId) : undefined,
            };

            req.isImpersonating = true;
            req.impersonationSessionId = session.sessionId;

            if (
                session.readOnly &&
                !SAFE_METHODS.has(req.method.toUpperCase()) &&
                !READ_ONLY_ALLOWED.some((r) => r.test(req.originalUrl || req.url))
            ) {
                return sendError(
                    res,
                    'This is a read-only session. Stop impersonating to make changes.',
                    403,
                    undefined,
                    'IMPERSONATION_READ_ONLY'
                );
            }

            markAuthenticated(req);
            return next();
        }

        // ── 2. Standard (Non-Impersonated) Authentication Flow ────────────────
        req.authenticatedUser = {
            userId: decoded.userId,
            email: decoded.email,
            role: decoded.role,
            tenantId: decoded.tenantId,
            tenantSlug: decoded.tenantSlug,
        };

        req.currentUser = {
            userId: decoded.userId,
            email: decoded.email,
            role: decoded.role,
            companyId: decoded.companyId,
            tenantId: decoded.tenantId,
            tenantSlug: decoded.tenantSlug,
        };

        req.tenantId = decoded.tenantId || decoded.companyId;
        req.tenantSlug = decoded.tenantSlug;
        req.isImpersonating = false;

        // ── Tenant binding: the token's company must be the subdomain's company ──
        const hostTenant = await getHostTenant(req);
        if (hostTenant === 'UNKNOWN') {
            return sendError(res, 'No company workspace exists at this address.', 404);
        }
        if (hostTenant) {
            if (decoded.role === 'SUPER_ADMIN') {
                // Super Admin authentication is kept separate from company portals.
                return sendError(res, 'Super Admin sessions are only valid on the main portal.', 403);
            }
            if (!decoded.companyId || String(decoded.companyId) !== hostTenant.companyId) {
                return sendError(res, 'This session belongs to a different organization workspace. Please sign in again.', 403);
            }
        }

        // Super Admin tokens: the account must still exist and be active (cached briefly).
        if (decoded.role === 'SUPER_ADMIN') {
            const staff = await SuperAdminStatusService.getActive(decoded.userId);
            if (!staff) {
                return sendError(res, 'User account is deactivated', 403);
            }
            if (!PlatformSettingsService.superAdminIpAllowed(req.ip)) return sendError(res, IP_NOT_ALLOWED, 403, undefined, 'IP_NOT_ALLOWED');
            const url = req.originalUrl || req.url;
            if (staff.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.some((r) => r.test(url))) {
                return sendError(res, 'Please set a new password to continue.', 403, undefined, 'PASSWORD_CHANGE_REQUIRED');
            }
            if (env.SUPER_ADMIN_MFA_REQUIRED && !staff.mfaEnabled && !MFA_SETUP_ALLOWED.some((r) => r.test(url))) {
                return sendError(res, 'Set up two-factor authentication to use the platform area.', 403, undefined, 'MFA_SETUP_REQUIRED');
            }
            if (!platformRoleAllows(platformRoleOf(staff), req.method, url)) {
                return sendError(res, 'Your platform role does not allow this.', 403, undefined, 'PLATFORM_ROLE_DENIED');
            }
        }

        // Perform backend check on company & user status for non-SUPER_ADMIN users
        if (decoded.role !== 'SUPER_ADMIN') {
            // User and the token's company are loaded in parallel (and cached briefly);
            // the company is only *checked* when the user has a primary company, as before.
            const [user, prefetchedCompany] = await Promise.all([
                loadAuthUser(decoded.userId),
                decoded.companyId ? loadAuthCompany(String(decoded.companyId)) : Promise.resolve(null),
            ]);
            if (!user) {
                return sendError(res, 'User context not found', 401);
            }
            if (!user.isActive || user.isDeleted || user.status === 'INACTIVE' || user.status === 'DEACTIVATED' || user.status === 'SUSPENDED' || (user as any).accountStatus === 'SUSPENDED') {
                const msg = user.status === 'SUSPENDED' || (user as any).accountStatus === 'SUSPENDED'
                    ? 'User account is suspended'
                    : 'User account is deactivated';
                return sendError(res, msg, 403);
            }
            // After a Super Admin password reset the user must pick a new password
            // before using anything else (the flag used to be set but never checked).
            if ((user as any).mustChangePassword && !PASSWORD_CHANGE_ALLOWED.some((r) => r.test(req.originalUrl || req.url))) {
                return sendError(res, 'Please set a new password to continue.', 403, undefined, 'PASSWORD_CHANGE_REQUIRED');
            }
            // Check the company this TOKEN is bound to (multi-company users may differ from user.companyId).
            const tokenCompanyId = user.companyId ? String(decoded.companyId || user.companyId) : undefined;
            if (tokenCompanyId) {
                const roleName = (user.role as any)?.name || decoded.role || '';
                if (!(await hasActiveMembership(user, String(tokenCompanyId), roleName))) {
                    return sendError(res, 'You no longer have access to this organization.', 403);
                }
                const company = decoded.companyId && String(decoded.companyId) === String(tokenCompanyId)
                    ? prefetchedCompany
                    : await loadAuthCompany(String(tokenCompanyId));
                if (!company) {
                    return sendError(res, 'Organization not found', 401);
                }
                if (company.status === 'SUSPENDED') {
                    return sendError(res, 'Your organization account is currently suspended.', 403);
                }
                if (company.status === 'DELETED' || !company.isActive) {
                    return sendError(res, 'Your organization account is no longer active.', 403);
                }
                // Not paid in time (or not yet): nothing can be changed. The web app shows a lock screen as well.
                if (
                    company.signupAccessEndsAt &&
                    +new Date(company.signupAccessEndsAt) <= Date.now() &&
                    !SAFE_METHODS.has(req.method.toUpperCase()) &&
                    !LOCKED_ALLOWED.test(req.originalUrl || req.url)
                ) {
                    return sendError(res, 'This workspace is locked until a company admin pays for a plan.', 402, undefined, 'WORKSPACE_LOCKED');
                }
            }

            // The role in the token is the account's role. Use the one held in THIS company,
            // so tokens that are already issued are covered too (rule: company-role).
            const sessionRole = await CompanyActorService.roleFor(
                user,
                String(decoded.companyId || user.companyId || ''),
                decoded.role
            );
            if (!sessionRole.allowed) {
                return sendError(res, 'You no longer have access to this organization.', 403);
            }
            if (sessionRole.role !== decoded.role) {
                req.user = { ...decoded, role: sessionRole.role };
                req.authenticatedUser.role = sessionRole.role;
                req.currentUser.role = sessionRole.role;
            }

            // Company rule "admins must use two-factor": nothing else works until it is set up.
            if (
                !user.mfaEnabled &&
                tokenCompanyId &&
                CompanySecurityPolicyService.isAdminRole(sessionRole.role) &&
                !MFA_SETUP_ALLOWED.some((r) => r.test(req.originalUrl || req.url)) &&
                (await CompanySecurityPolicyService.requiresMfa(tokenCompanyId, sessionRole.role))
            ) {
                return sendError(
                    res,
                    'Your company requires two-factor authentication for admins. Set it up on the web app to continue.',
                    403,
                    undefined,
                    'MFA_SETUP_REQUIRED'
                );
            }
        }

        markAuthenticated(req);
        return next();
    } catch {
        return sendError(res, 'Token is invalid or expired', 401);
    }
};

export default authenticate;

