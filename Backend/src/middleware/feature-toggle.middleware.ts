import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../modules/auth/auth.types';
import { FeatureAccessService, FeatureFlagKey } from '../modules/companyadmin/settings/feature-access.service';
import { AccessControlService, FEATURE_DISPLAY_NAMES } from '../modules/access-control/access-control.service';
import { decideThroughEngine, respondRefusal } from '../modules/access-control/access-engine-rollout';
import { allow, deny, fromFeatureDenial } from '../modules/access-control/access-decision';
import type { AccessDecision } from '../modules/access-control/access.types';

/** The existing company-feature decision (unchanged). */
export async function legacyCompanyFeatureDecision(req: AuthenticatedRequest, featureKey: FeatureFlagKey): Promise<AccessDecision> {
    const policy = 'middleware:requireCompanyFeature';
    try {
        const companyId = req.currentUser?.companyId || req.user?.companyId;

        // If SUPER_ADMIN without company context is managing system, allow bypass if not in company tenant route
        if (!companyId && req.user?.role === 'SUPER_ADMIN') {
            return allow({ layer: 'COMPANY_FEATURE', policy });
        }

        if (!companyId) {
            return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'Company context required for this feature' } });
        }

        const result = await FeatureAccessService.checkAccess(companyId, featureKey);

        if (!result.allowed) {
            const isCompanyDisabled = result.reason === 'FEATURE_DISABLED_BY_COMPANY';
            const displayName = FEATURE_DISPLAY_NAMES[featureKey] || `Feature '${featureKey}'`;
            const message = isCompanyDisabled
                ? `${displayName} is currently disabled by your organization administrator.`
                : result.message || `Feature '${featureKey}' is disabled or not entitled`;

            return deny(fromFeatureDenial(result.reason), {
                layer: isCompanyDisabled ? 'COMPANY_FEATURE' : 'ENTITLEMENT', policy, http: {
                    status: 403, message,
                    body: {
                        success: false,
                        code: isCompanyDisabled
                            ? 'FEATURE_DISABLED'
                            : result.reason || 'FEATURE_ACCESS_DENIED',
                        message,
                        errors: { code: result.reason },
                    },
                },
            });
        }

        return allow({ layer: 'COMPANY_FEATURE', policy });
    } catch (error: any) {
        return deny('LOOKUP_FAILED', { layer: 'COMPANY_FEATURE', policy, http: { status: 500, message: error.message || 'Feature access check failed' } });
    }
}

/**
 * Middleware to enforce Company Feature Flag and Subscription Entitlement.
 * Usage: router.use(requireCompanyFeature('enableLiveMonitoring'));
 * A thin adapter around the access engine (PR 8F, rule access-engine).
 */
export const requireCompanyFeature = (featureKey: FeatureFlagKey) => {
    return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        const caller = { userId: req.currentUser?.userId || req.user?.userId, companyId: req.currentUser?.companyId || req.user?.companyId };
        const decision = await decideThroughEngine(
            'requireCompanyFeature',
            caller,
            () => legacyCompanyFeatureDecision(req, featureKey),
            () => AccessControlService.decideCompanyFeature(caller, featureKey, req.user?.role)
        );
        return decision.allowed ? next() : respondRefusal(res, decision);
    };
};
