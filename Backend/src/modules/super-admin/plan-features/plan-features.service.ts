import mongoose from 'mongoose';
import { PlanFeature } from './plan-features.model';
import { Feature } from '../features/features.model';
import { PlanFeatureInput } from './plan-features.types';
import { storageUnitBytes, MIN_LIMIT_BYTES } from '../../../utils/file-size';
import { WHITE_LABELING_FEATURE_KEY, isWhiteLabelBillingCycle } from '../white-label/white-label.entitlement';

export class PlanFeatureService {

    /**
     * Validates and creates PlanFeature records inside an existing session.
     * Must be called within a transaction.
     */
    static async createEntitlements(
        planId: string,
        features: PlanFeatureInput[],
        session: mongoose.ClientSession,
        billingCycle?: string
    ) {
        const featureIds = features.map((f) => f.featureId);

        // 1. Verify all feature IDs exist
        const existingFeatures = await Feature.find({
            _id: { $in: featureIds },
        }).session(session);

        if (existingFeatures.length !== featureIds.length) {
            throw new Error('One or more feature IDs do not exist.');
        }

        // 2. Verify all features are active
        const inactive = existingFeatures.filter((f) => !f.isActive);
        if (inactive.length > 0) {
            throw new Error(
                `Inactive features cannot be assigned to a plan: ${inactive.map((f) => f.key).join(', ')}`
            );
        }

        // 3. Cross-validate type vs limitType
        const featureMap = new Map(existingFeatures.map((f) => [String(f._id), f]));

        for (const input of features) {
            const feature = featureMap.get(input.featureId);
            if (!feature) continue;

            if (feature.type === 'BOOLEAN' && input.limitType !== 'NONE') {
                throw new Error(
                    `Feature "${feature.key}" is a BOOLEAN feature and cannot have a limitType of ${input.limitType}.`
                );
            }

            if (feature.type === 'LIMIT' && input.limitType === 'NONE') {
                throw new Error(
                    `Feature "${feature.key}" is a LIMIT feature and must have limitType LIMITED or UNLIMITED.`
                );
            }

            // White-labeling is only sold on semi-annual and yearly plans.
            if (feature.key === WHITE_LABELING_FEATURE_KEY && input.enabled && billingCycle && !isWhiteLabelBillingCycle(billingCycle)) {
                throw new Error('White-Labeling can only be included in semi-annual or yearly plans.');
            }

            // Plan storage: any amount Super Admin chooses, from 1 KB up.
            if (feature.key === 'STORAGE' && input.limitType === 'LIMITED') {
                const bytes = Number(input.value) * storageUnitBytes((feature as any).unit);
                if (!Number.isFinite(bytes) || bytes < MIN_LIMIT_BYTES) {
                    throw new Error(
                        `Plan storage must be at least 1 KB (got ${input.value} ${(feature as any).unit || 'GB'}).`
                    );
                }
            }
        }

        // 4. Build PlanFeature documents
        const docs = features.map((input) => ({
            planId,
            featureId: input.featureId,
            enabled: input.enabled,
            limitType: input.limitType,
            value: input.limitType === 'LIMITED' ? (input.value ?? null) : null,
        }));

        return PlanFeature.insertMany(docs, { session });
    }

    /**
     * Replaces all PlanFeature entries for a plan with new ones.
     * Must be called within a transaction.
     */
    static async replaceEntitlements(
        planId: string,
        features: PlanFeatureInput[],
        session: mongoose.ClientSession,
        billingCycle?: string
    ) {
        // Remove all existing entries for this plan
        await PlanFeature.deleteMany({ planId }, { session });
        // Create the new ones
        return this.createEntitlements(planId, features, session, billingCycle);
    }

    /**
     * Returns all entitlements for a plan, with Feature populated.
     */
    static async getEntitlementsByPlan(planId: string) {
        return PlanFeature.find({ planId })
            .populate('featureId', 'key name description category type unit isActive')
            .lean();
    }

    /**
     * Returns the entitlement for a specific feature key on a plan.
     */
    static async getEntitlementByKey(planId: string, featureKey: string) {
        const feature = await Feature.findOne({ key: featureKey.toUpperCase() });
        if (!feature) return null;

        return PlanFeature.findOne({ planId, featureId: feature._id })
            .populate('featureId', 'key name type unit');
    }
}
