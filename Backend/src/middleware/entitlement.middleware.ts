import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { UserService } from '../modules/users/user.service';
import { EntitlementService } from '../modules/super-admin/entitlements/entitlement.service';
import { AccessControlService } from '../modules/access-control/access-control.service';
import { decideThroughEngine, respondRefusal } from '../modules/access-control/access-engine-rollout';
import { allow, deny } from '../modules/access-control/access-decision';
import type { AccessDecision } from '../modules/access-control/access.types';

/** The existing plan-feature decision (unchanged). */
export async function legacyEntitlementDecision(req: AuthenticatedRequest, featureKey: string): Promise<AccessDecision> {
    const policy = 'middleware:requireFeature';
    const authUser = req.currentUser || req.user;
    if (!authUser) {
        return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
    }

    try {
        const role = authUser.role;
        if (role === 'SUPER_ADMIN') {
            return allow({ layer: 'ENTITLEMENT', policy });
        }

        let companyId = authUser.companyId ? String(authUser.companyId) : undefined;

        if (!companyId) {
            const userId = (authUser as any).userId || (authUser as any)._id;
            if (userId) {
                const user = await UserService.findById(String(userId));
                if (user?.companyId) {
                    companyId = String(user.companyId);
                }
            }
        }

        if (!companyId) {
            return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'No company context for this user' } });
        }

        const hasAccess = await EntitlementService.canAccess(companyId, featureKey);

        if (!hasAccess) {
            return deny('PLAN_UPGRADE_REQUIRED', {
                layer: 'ENTITLEMENT', policy, http: {
                    status: 403,
                    message: `Your current subscription plan does not include '${featureKey}'. Please upgrade your subscription.`,
                    errors: { code: 'PLAN_UPGRADE_REQUIRED', featureKey },
                },
            });
        }

        return allow({ layer: 'ENTITLEMENT', policy });
    } catch {
        return deny('LOOKUP_FAILED', { layer: 'ENTITLEMENT', policy, http: { status: 500, message: 'Feature entitlement check failed' } });
    }
}

/**
 * Middleware to enforce feature entitlement for the user's company.
 * Typically used for tenant/company users, not SUPER_ADMINs managing things.
 * Ensure it is placed AFTER authenticate middleware, so req.user exists.
 * A thin adapter around the access engine (PR 8F, rule access-engine).
 */
export const requireFeature = (featureKey: string) => {
    return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        const caller = req.currentUser || req.user;
        const decision = await decideThroughEngine(
            'requireFeature',
            caller,
            () => legacyEntitlementDecision(req, featureKey),
            () => AccessControlService.decideEntitlement(caller as any, featureKey)
        );
        return decision.allowed ? next() : respondRefusal(res, decision);
    };
};
