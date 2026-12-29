import { Schema, model, Document, Types } from 'mongoose';

export type ShiftChangeStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

/** A person asking to work another shift for some days. Approving it creates a normal shift assignment. */
export interface IShiftChangeRequest extends Document {
    companyId: Types.ObjectId;
    employeeId: Types.ObjectId;
    shiftId: Types.ObjectId;
    /** Calendar days "YYYY-MM-DD", both included. */
    fromDate: string;
    toDate: string;
    reason: string;
    status: ShiftChangeStatus;
    reviewedBy: Types.ObjectId | null;
    reviewedAt: Date | null;
    reviewNote: string | null;
    createdAt: Date;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const schema = new Schema<IShiftChangeRequest>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        employeeId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        shiftId: { type: Schema.Types.ObjectId, ref: 'Shift', required: true },
        fromDate: { type: String, required: true, match: DATE_KEY },
        toDate: { type: String, required: true, match: DATE_KEY },
        reason: { type: String, required: true, trim: true, maxlength: 500 },
        status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', required: true },
        reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        reviewedAt: { type: Date, default: null },
        reviewNote: { type: String, trim: true, maxlength: 500, default: null },
    },
    { timestamps: true }
);

schema.index({ companyId: 1, status: 1, createdAt: -1 });
schema.index({ companyId: 1, employeeId: 1, createdAt: -1 });
// One open request per person, also when two are sent at the same moment.
schema.index({ companyId: 1, employeeId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'one_pending_per_employee' });

export const ShiftChangeRequest = model<IShiftChangeRequest>('ShiftChangeRequest', schema);
export default ShiftChangeRequest;
