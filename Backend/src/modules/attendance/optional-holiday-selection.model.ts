import { Schema, model, Document, Types } from 'mongoose';

/** An employee's pick of an OPTIONAL holiday on a given date (date matters for repeating holidays). */
export interface IOptionalHolidaySelectionDocument extends Document {
    companyId: Types.ObjectId;
    employeeId: Types.ObjectId;
    holidayId: Types.ObjectId;
    date: string; // "YYYY-MM-DD"
    year: number;
    createdAt: Date;
}

const optionalHolidaySelectionSchema = new Schema<IOptionalHolidaySelectionDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        employeeId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        holidayId: { type: Schema.Types.ObjectId, ref: 'Holiday', required: true },
        date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
        year: { type: Number, required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

optionalHolidaySelectionSchema.index({ companyId: 1, employeeId: 1, holidayId: 1, date: 1 }, { unique: true });
optionalHolidaySelectionSchema.index({ companyId: 1, employeeId: 1, year: 1 });
optionalHolidaySelectionSchema.index({ companyId: 1, holidayId: 1 });

export const OptionalHolidaySelection = model<IOptionalHolidaySelectionDocument>(
    'OptionalHolidaySelection',
    optionalHolidaySelectionSchema
);
export default OptionalHolidaySelection;
