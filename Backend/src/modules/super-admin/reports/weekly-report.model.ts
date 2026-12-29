import { Schema, Types, model } from 'mongoose';

export const WEEKLY_REPORT_ID = 'weekly';

export interface IWeeklyReport {
    _id: string;
    enabled: boolean;
    /** 0 = Sunday. */
    weekday: number;
    hour: number;
    timezone: string;
    recipients: string[];
    lastSentAt: Date | null;
    lastError: string | null;
    updatedBy: Types.ObjectId | null;
}

const schema = new Schema<IWeeklyReport>(
    {
        _id: { type: String, default: WEEKLY_REPORT_ID },
        enabled: { type: Boolean, default: false },
        weekday: { type: Number, default: 1 },
        hour: { type: Number, default: 9 },
        timezone: { type: String, default: 'Asia/Kolkata' },
        recipients: { type: [String], default: [] },
        lastSentAt: { type: Date, default: null },
        lastError: { type: String, default: null },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);

export const WeeklyReport = model<IWeeklyReport>('PlatformWeeklyReport', schema);
