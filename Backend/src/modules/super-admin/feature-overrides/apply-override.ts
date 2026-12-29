import mongoose from 'mongoose';
import { FeatureOverride, IFeatureOverride } from './feature-override.model';

export interface FeatureSetting {
    enabled: boolean;
    limitType: 'NONE' | 'LIMITED' | 'UNLIMITED';
    value: number | null;
}
export type CompanyOverrides = Map<string, Pick<IFeatureOverride, 'mode' | 'extra' | 'expiresAt'>>;

const NOT_INCLUDED: FeatureSetting = { enabled: false, limitType: 'NONE', value: null };

export const overrideIsActive = (o: { expiresAt?: Date | null } | null | undefined, now = Date.now()): boolean =>
    Boolean(o) && (!o!.expiresAt || +new Date(o!.expiresAt) > now);

/** A company's setting for one feature: its plan's, changed by the exception made for the company. */
export function applyOverride(plan: any, override: CompanyOverrides extends Map<string, infer V> ? V | undefined : never, featureType?: string): FeatureSetting | null {
    const own: FeatureSetting | null = plan ? { enabled: Boolean(plan.enabled), limitType: plan.limitType, value: plan.value ?? null } : null;
    if (!override || !overrideIsActive(override)) return own;
    switch (override.mode) {
        case 'EXCLUDE':
            return { ...NOT_INCLUDED };
        case 'UNLIMITED':
            return { enabled: true, limitType: 'UNLIMITED', value: null };
        case 'EXTRA':
            if (own?.enabled && own.limitType === 'UNLIMITED') return own;
            return { enabled: true, limitType: 'LIMITED', value: (own?.enabled ? own.value ?? 0 : 0) + override.extra };
        case 'INCLUDE':
            if (own?.enabled) return own;
            return { enabled: true, limitType: featureType === 'LIMIT' ? 'UNLIMITED' : 'NONE', value: null };
    }
}

/** All exceptions of one company, by feature id. Expired ones are included and ignored by applyOverride. */
export async function readCompanyOverrides(companyId: string): Promise<CompanyOverrides> {
    if (mongoose.connection?.readyState !== 1 || !mongoose.Types.ObjectId.isValid(companyId)) return new Map();
    const rows = await FeatureOverride.find({ companyId }).select('featureId mode extra expiresAt').maxTimeMS(3000).lean();
    return new Map(rows.map((r) => [String(r.featureId), { mode: r.mode, extra: r.extra, expiresAt: r.expiresAt }]));
}
