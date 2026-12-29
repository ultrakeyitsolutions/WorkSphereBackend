import { Types } from 'mongoose';
import { z } from 'zod';
import { EntitlementService } from '../../../services/entitlement.service';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { CompanyEmailEntitlementService } from '../../companyadmin/settings/company-email-entitlement.service';
import { CompanyThemeEntitlementService } from '../../companyadmin/settings/company-theme-entitlement.service';
import { Company } from '../companies/company.model';
import { Feature } from '../features/features.model';
import { PlanFeature } from '../plan-features/plan-features.model';
import { objectId } from '../shared/parse-body';
import { overrideIsActive } from './apply-override';
import { FeatureOverride, OVERRIDE_MODES } from './feature-override.model';

export const overrideSchema = z
    .object({
        mode: z.enum(OVERRIDE_MODES),
        extra: z.number().int('Enter a whole number').min(0).max(1_000_000).default(0),
        note: z.string().trim().max(300, 'Use at most 300 characters in the note').default(''),
        expiresAt: z.string().datetime({ offset: true }).nullable().default(null),
    })
    .strict()
    .refine((v) => v.mode !== 'EXTRA' || v.extra > 0, 'Enter how much to add')
    .refine((v) => !v.expiresAt || new Date(v.expiresAt) > new Date(), 'The end date must be in the future');
type OverrideInput = z.infer<typeof overrideSchema>;

export class FeatureOverrideService {
    static async list(companyId: string) {
        await this.company(companyId);
        const effective = await EntitlementService.getEffectiveEntitlements(companyId);
        const planId = effective.subscription?.planId;
        const [features, planFeatures, overrides] = await Promise.all([
            Feature.find({ isActive: true }).sort({ category: 1, name: 1 }).lean(),
            planId && Types.ObjectId.isValid(planId) ? PlanFeature.find({ planId }).lean() : Promise.resolve([]),
            FeatureOverride.find({ companyId }).lean(),
        ]);
        const plan = new Map((planFeatures as any[]).map((p) => [String(p.featureId), p]));
        const own = new Map(overrides.map((o) => [String(o.featureId), o]));
        return {
            planName: effective.subscription?.planName ?? null,
            /** Exceptions only count while the company has a running plan. */
            planRunning: Object.values(effective.features).some((f) => f.source !== 'SUBSCRIPTION_INACTIVE') && Boolean(effective.subscription),
            features: features.map((f: any) => {
                const p = plan.get(String(f._id));
                const o = own.get(String(f._id));
                const e = effective.features[f.key];
                return {
                    featureId: String(f._id), key: f.key, name: f.name, category: f.category, type: f.type, unit: f.unit,
                    plan: p?.enabled ? { enabled: true, limitType: p.limitType, value: p.value ?? null } : { enabled: false, limitType: 'NONE', value: null },
                    now: { enabled: Boolean(e?.enabled), limitType: e?.limitType ?? 'NONE', value: e?.value ?? null },
                    override: o ? { mode: o.mode, extra: o.extra, note: o.note, expiresAt: o.expiresAt, expired: !overrideIsActive(o), updatedAt: o.updatedAt } : null,
                };
            }),
        };
    }

    static async set(companyId: string, featureId: string, input: OverrideInput, actorId: string) {
        const company = await this.company(companyId);
        const feature: any = await Feature.findOne({ _id: objectId(featureId, 'Feature'), isActive: true }).lean();
        if (!feature) throw AppError.notFound('Feature not found');
        if (feature.type !== 'LIMIT' && (input.mode === 'EXTRA' || input.mode === 'UNLIMITED')) {
            throw AppError.badRequest(`${feature.name} has no limit: include it or leave it out.`);
        }
        await FeatureOverride.updateOne(
            { companyId, featureId },
            {
                $set: {
                    mode: input.mode, extra: input.mode === 'EXTRA' ? input.extra : 0, note: input.note,
                    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null, updatedBy: new Types.ObjectId(actorId),
                },
            },
            { upsert: true }
        );
        await this.changed(company, actorId, `${feature.name}: ${input.mode === 'EXTRA' ? `${input.extra} extra` : input.mode.toLowerCase()} for "${company.name}"`, { feature: feature.key, ...input });
        return this.list(companyId);
    }

    static async remove(companyId: string, featureId: string, actorId: string) {
        const company = await this.company(companyId);
        const removed = await FeatureOverride.findOneAndDelete({ companyId, featureId: objectId(featureId, 'Feature') });
        if (removed) {
            const feature: any = await Feature.findById(featureId).select('name key').lean();
            await this.changed(company, actorId, `${feature?.name || 'Feature'}: exception for "${company.name}" removed`, { feature: feature?.key });
        }
        return this.list(companyId);
    }

    private static async company(companyId: string) {
        const company = await Company.findOne({ _id: objectId(companyId, 'Company'), status: { $ne: 'DELETED' } }).select('name').lean();
        if (!company) throw AppError.notFound('Company not found');
        return company;
    }

    private static async changed(company: any, actorId: string, description: string, metadata: Record<string, unknown>) {
        const companyId = String(company._id);
        // Both also clear the general entitlement caches, on every server.
        CompanyThemeEntitlementService.invalidateCache(companyId);
        CompanyEmailEntitlementService.invalidateCache(companyId);
        await AuditLogService.log({ action: AuditAction.FEATURE_OVERRIDE_CHANGED, actorId, companyId, companyName: company.name, success: true, description, metadata });
    }
}
