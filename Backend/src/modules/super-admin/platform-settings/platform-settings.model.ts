import { Schema, model, Types } from 'mongoose';

export interface IMaintenance {
    enabled: boolean;
    message: string;
    /** Expected end, shown to users. It does not switch maintenance off. */
    until: Date | null;
}

export interface IIpRule {
    /** An address or a range, e.g. 203.0.113.7 or 203.0.113.0/24. */
    ip: string;
    note: string;
}
export interface IIpRules {
    /** Only these may use the superadmin area. Empty: no limit. */
    superAdminAllow: IIpRule[];
    /** Refused everywhere. */
    block: IIpRule[];
}

export interface IPlatformSettings {
    _id: string;
    /** Values that replace the .env ones, by env key. A missing key means: use .env. */
    overrides: Record<string, string | number | boolean>;
    /** Invoice numbers are prefix + next, one after the other. Null: no series is set up. */
    invoiceSeries: { prefix: string; next: number; startedAt: Date } | null;
    maintenance: IMaintenance;
    ipRules: IIpRules;
    updatedBy?: Types.ObjectId | null;
    updatedAt?: Date;
}

/** One document for the whole platform. */
export const PLATFORM_SETTINGS_ID = 'platform';

const platformSettingsSchema = new Schema<IPlatformSettings>(
    {
        _id: { type: String, default: PLATFORM_SETTINGS_ID },
        overrides: { type: Schema.Types.Mixed, default: {} },
        invoiceSeries: {
            type: new Schema({ prefix: String, next: Number, startedAt: Date }, { _id: false }),
            default: null,
        },
        maintenance: {
            enabled: { type: Boolean, default: false },
            message: { type: String, default: '' },
            until: { type: Date, default: null },
        },
        ipRules: {
            superAdminAllow: { type: [new Schema({ ip: String, note: String }, { _id: false })], default: [] },
            block: { type: [new Schema({ ip: String, note: String }, { _id: false })], default: [] },
        },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true, minimize: false }
);

export const PlatformSettings = model<IPlatformSettings>('PlatformSettings', platformSettingsSchema);
