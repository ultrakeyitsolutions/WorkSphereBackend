import { Schema, model, Document, Types } from 'mongoose';

/**
 * One row per company and year: the yearly holiday list's settings.
 *  - optionalQuota: how many OPTIONAL holidays each person may pick that year.
 *  - isLocked: the list is final (e.g. after payroll); holidays in that year can't be added, changed or removed.
 */
export interface IHolidayCalendarDocument extends Document {
    companyId: Types.ObjectId;
    year: number;
    optionalQuota: number;
    isLocked: boolean;
    lockedAt: Date | null;
    lockedBy: Types.ObjectId | null;
    publishedAt: Date | null;
    publishedBy: Types.ObjectId | null;
    createdAt: Date;
    updatedAt: Date;
}

const holidayCalendarSchema = new Schema<IHolidayCalendarDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        year: { type: Number, required: true, min: 2000, max: 2100 },
        optionalQuota: { type: Number, default: 2, min: 0, max: 30 },
        isLocked: { type: Boolean, default: false },
        lockedAt: { type: Date, default: null },
        lockedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        publishedAt: { type: Date, default: null },
        publishedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);

holidayCalendarSchema.index({ companyId: 1, year: 1 }, { unique: true });

export const HolidayCalendar = model<IHolidayCalendarDocument>('HolidayCalendar', holidayCalendarSchema);
export default HolidayCalendar;
