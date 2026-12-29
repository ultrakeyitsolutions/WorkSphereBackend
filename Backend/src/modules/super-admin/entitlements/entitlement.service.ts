import { EntitlementService as CoreEntitlementService } from '../../../services/entitlement.service';
import { PlanFeature } from '../plan-features/plan-features.model';
import { Feature } from '../features/features.model';
import { Subscription } from '../subscriptions/subscription.model';
import { SubscriptionStatus } from '../subscriptions/subscription.types';

/**
 * Adapter over the one implementation (services/entitlement.service.ts), kept for its callers
 * (requireFeature, the access engine, white labeling). PR 10: no logic of its own when rule
 * entitlement-resolution is enforced for the company.
 */
export class EntitlementService {
    public static getFeatureKeyFilter(featureKey: string) {
        return CoreEntitlementService.getFeatureKeyFilter(featureKey);
    }

    /**
     * Check if a company has access to a specific feature key.
     * Evaluates subscription state, plan entitlement, and feature status.
     */
    static async canAccess(companyId: string, featureKey: string): Promise<boolean> {
        return CoreEntitlementService.hasFeature(companyId, featureKey);
    }

    /**
     * Get the limit rule for a specific feature on a company's plan.
     * Returns the limit value if applicable, or null if unlimited/disabled.
     */
    static async getFeatureLimit(
        companyId: string,
        featureKey: string
    ): Promise<{ enabled: boolean; limitType: 'NONE' | 'LIMITED' | 'UNLIMITED'; value: number | null }> {
        const defaultResponse: Awaited<ReturnType<typeof EntitlementService.getFeatureLimit>> = {
            enabled: false,
            limitType: 'NONE',
            value: null,
        };

        // PR 10: the core service decides (exact key, one validity policy incl. the period end).
        if (CoreEntitlementService.mode(companyId) === 'enforce') {
            const details = await CoreEntitlementService.getEntitlementDetails(companyId, featureKey);
            if (!details.enabled) return defaultResponse;
            return { enabled: true, limitType: details.limitType, value: details.value };
        }

        const sub = await Subscription.findOne({
            companyId,
            status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING] },
        });

        if (!sub) return defaultResponse;

        const keyFilter = this.getFeatureKeyFilter(featureKey);
        const feature = await Feature.findOne({ ...keyFilter, isActive: true }).lean();
        if (!feature) return defaultResponse;

        const own = await PlanFeature.findOne({ planId: sub.planId, featureId: feature._id });
        const pf = await CoreEntitlementService.withOverride(companyId, feature, own);
        if (!pf || !pf.enabled) return defaultResponse;

        return {
            enabled: pf.enabled,
            limitType: pf.limitType as 'NONE' | 'LIMITED' | 'UNLIMITED',
            value: pf.value,
        };
    }
}

