import { Schema, model, Document, Types } from 'mongoose';

export const COMP_OFF_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'USED', 'EXPIRED'] as const;
export type CompOffStatus = (typeof COMP_OFF_STATUSES)[number];

/**
 * A comp-off earned by working on a day that was off (holiday or week-off).
 *  - days: 1 (full day worked) or 0.5 (half day worked), from the shift's thresholds.
 *  - PENDING → APPROVED by an admin, then spent through a COMPENSATORY leave (usedDays grows; USED when spent).
 *  - Unspent approved credit expires on `expiresOn`.
 */
export interface ICompOffCreditDocument extends Document {
    companyId: Types.ObjectId;
    employeeId: Types.ObjectId;
    attendanceId: Types.ObjectId | null;
    workDate: string; // "YYYY-MM-DD"
    source: 'HOLIDAY' | 'WEEK_OFF';
    holidayName: string | null;
    workedMinutes: number;
    days: number;
    usedDays: number;
    status: CompOffStatus;
    expiresOn: string | null; // "YYYY-MM-DD"
    reviewedBy: Types.ObjectId | null;
    reviewedAt: Date | null;
    reviewNote: string | null;
    usage: { leaveId: Types.ObjectId; days: number }[];
    createdAt: Date;
    updatedAt: Date;
}

const compOffCreditSchema = new Schema<ICompOffCreditDocument>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        employeeId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        attendanceId: { type: Schema.Types.ObjectId, ref: 'Attendance', default: null },
        workDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
        source: { type: String, enum: ['HOLIDAY', 'WEEK_OFF'], required: true },
        holidayName: { type: String, default: null },
        workedMinutes: { type: Number, default: 0, min: 0 },
        days: { type: Number, required: true, enum: [0.5, 1] },
        usedDays: { type: Number, default: 0, min: 0 },
        status: { type: String, enum: COMP_OFF_STATUSES, default: 'PENDING' },
        expiresOn: { type: String, default: null },
        reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        reviewedAt: { type: Date, default: null },
        reviewNote: { type: String, trim: true, maxlength: 500, default: null },
        usage: [
            {
                _id: false,
                leaveId: { type: Schema.Types.ObjectId, ref: 'LeaveRequest', required: true },
                days: { type: Number, required: true },
            },
        ],
    },
    { timestamps: true }
);

compOffCreditSchema.index({ companyId: 1, employeeId: 1, workDate: 1 }, { unique: true });
compOffCreditSchema.index({ companyId: 1, status: 1, workDate: -1 });

export const CompOffCredit = model<ICompOffCreditDocument>('CompOffCredit', compOffCreditSchema);
export default CompOffCredit;
