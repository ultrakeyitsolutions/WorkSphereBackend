import { Schema, Types, model } from 'mongoose';

/** INCLUDE / EXCLUDE: on or off whatever the plan says. EXTRA: added to the plan's limit. UNLIMITED: no limit. */
export const OVERRIDE_MODES = ['INCLUDE', 'EXCLUDE', 'EXTRA', 'UNLIMITED'] as const;
export type OverrideMode = (typeof OVERRIDE_MODES)[number];

/** An exception for one company, on top of its plan. It stays when the plan changes. */
export interface IFeatureOverride {
    companyId: Types.ObjectId;
    featureId: Types.ObjectId;
    mode: OverrideMode;
    extra: number;
    note: string;
    /** After this the plan applies again. */
    expiresAt: Date | null;
    updatedBy: Types.ObjectId | null;
    updatedAt?: Date;
}

const schema = new Schema<IFeatureOverride>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        featureId: { type: Schema.Types.ObjectId, ref: 'Feature', required: true },
        mode: { type: String, enum: OVERRIDE_MODES, required: true },
        extra: { type: Number, default: 0, min: 0 },
        note: { type: String, default: '' },
        expiresAt: { type: Date, default: null },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);
schema.index({ companyId: 1, featureId: 1 }, { unique: true });
schema.index({ featureId: 1 });

export const FeatureOverride = model<IFeatureOverride>('FeatureOverride', schema);
