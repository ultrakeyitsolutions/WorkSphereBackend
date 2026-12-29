import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { authenticate } from './auth.middleware';
import { ModuleAccessService } from '../modules/companyadmin/module-access/module-access.service';
import { ModuleKey } from '../modules/companyadmin/module-access/module-access.types';
import { SUPPORTED_MODULES } from '../modules/companyadmin/module-access/module-access.constants';
import { EntitlementService } from '../services/entitlement.service';
import { AccessControlService } from '../modules/access-control/access-control.service';
import { decideThroughEngine, respondRefusal } from '../modules/access-control/access-engine-rollout';
import { allow, deny, fromModuleDenial } from '../modules/access-control/access-decision';
import { isAdminRoleName } from '../modules/permissions/effective-permissions';
import type { AccessDecision } from '../modules/access-control/access.types';

/** The existing module decision (unchanged): plan, admin bypass, member override. */
export async function legacyModuleDecision(req: AuthenticatedRequest, moduleKey: ModuleKey): Promise<AccessDecision> {
    const policy = 'middleware:requireModuleAccess';
    try {
        const rawRole = req.currentUser?.role || req.user?.role;
        const roleName = typeof rawRole === 'string' ? rawRole : (rawRole as any)?.name || '';
        if (roleName === 'SUPER_ADMIN') {
            return allow({ layer: 'MODULE', policy });
        }

        const companyId = req.currentUser?.companyId || req.user?.companyId;
        const userId = req.currentUser?.userId || req.user?.userId;

        if (!companyId) {
            return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'Company context not found' } });
        }

        // Step 1: Enforce subscription plan entitlement if module requires one
        const mod = SUPPORTED_MODULES.find((m) => m.key === moduleKey);
        if (mod?.entitlement && companyId) {
            const details = await EntitlementService.getEntitlementDetails(companyId, mod.entitlement);
            if (details && !details.enabled) {
                return deny('PLAN_UPGRADE_REQUIRED', {
                    layer: 'ENTITLEMENT', policy, http: {
                        status: 403,
                        message: `Your current subscription plan does not include '${mod.name}'. Please upgrade your subscription.`,
                        errors: { code: 'PLAN_UPGRADE_REQUIRED', featureKey: mod.entitlement, moduleKey },
                    },
                });
            }
        }

        // Company Admin and Admin bypass member-level module restrictions (once subscription check passes)
        if (isAdminRoleName(roleName)) {
            return allow({ layer: 'MODULE', policy });
        }

        if (!userId) {
            return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 403, message: 'User context not found' } });
        }

        // Step 2: Enforce member-specific effective module access
        const memberAccess = await ModuleAccessService.getEffectiveMemberModuleAccess(companyId, userId);

        if (!memberAccess.effectiveModules[moduleKey]) {
            return deny(fromModuleDenial((memberAccess as any).denialReasons?.[moduleKey]), {
                layer: 'MODULE', policy, http: {
                    status: 403,
                    message: `Access to the '${moduleKey}' module has been restricted for your account.`,
                    errors: { code: 'MODULE_ACCESS_RESTRICTED', featureCode: 'FEATURE_ACCESS_DENIED', moduleKey },
                },
            });
        }

        return allow({ layer: 'MODULE', policy });
    } catch (error: any) {
        return deny('LOOKUP_FAILED', { layer: 'MODULE', policy, http: { status: 500, message: error.message || 'Module access verification failed' } });
    }
}

/**
 * Express middleware to enforce Member Module Access.
 * Evaluates Plan Entitlements, Company Feature Flags, Company Global Setting, and Employee Overrides.
 * Super Admins bypass module checks.
 * Company Admins bypass member-level module overrides, but MUST satisfy company subscription entitlements.
 *
 * A thin adapter around the access engine (PR 8F, rule access-engine). In shadow and enforce the
 * engine's decision is reused within the request, so a module checked at mount level and again in
 * the router is evaluated once.
 */
export const requireModuleAccess = (moduleKey: ModuleKey) => {
    return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        if (!req.currentUser && !req.user) {
            return authenticate(req, res, () => {
                return requireModuleAccess(moduleKey)(req, res, next);
            });
        }
        const caller = {
            userId: req.currentUser?.userId || req.user?.userId,
            companyId: req.currentUser?.companyId || req.user?.companyId,
            role: req.currentUser?.role || req.user?.role,
        };
        const decision = await decideThroughEngine(
            'requireModuleAccess',
            caller,
            () => legacyModuleDecision(req, moduleKey),
            () => AccessControlService.decideModule(caller, moduleKey)
        );
        return decision.allowed ? next() : respondRefusal(res, decision);
    };
};
