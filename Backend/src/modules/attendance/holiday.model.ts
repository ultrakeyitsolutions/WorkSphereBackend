import { Schema, model } from 'mongoose';
import { IHolidayDocument, HOLIDAY_TYPES, HOLIDAY_STATUSES } from './attendance.types';

const holidaySchema = new Schema<IHolidayDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            index: true,
        },
        name: {
            type: String,
            required: true,
            trim: true,
            maxlength: 150,
        },
        date: {
            type: String,
            required: true,
            trim: true,
            match: /^\d{4}-\d{2}-\d{2}$/, // "YYYY-MM-DD"
            index: true,
        },
        description: {
            type: String,
            trim: true,
            maxlength: 500,
            default: '',
        },
        /** Same MM-DD every year (fixed-date holidays only; festivals move and need a row per year). */
        isRecurring: {
            type: Boolean,
            default: false,
        },
        /**
         * PUBLIC / FESTIVAL / COMPANY → a day off for everyone in scope.
         * OPTIONAL → a day off only for people who pick it (within the year's quota).
         * WORKING_DAY → a normally-off day that is worked (e.g. a compensatory Saturday).
         */
        type: {
            type: String,
            enum: HOLIDAY_TYPES,
            default: 'PUBLIC',
        },
        /** Half the shift is off; the other half is worked. */
        isHalfDay: {
            type: Boolean,
            default: false,
        },
        halfDayPeriod: {
            type: String,
            enum: ['FIRST_HALF', 'SECOND_HALF', null],
            default: null,
        },
        /** Who it applies to. All lists empty = everyone; otherwise anyone matching any list. */
        scope: {
            shiftIds: [{ type: Schema.Types.ObjectId, ref: 'Shift' }],
            teamIds: [{ type: Schema.Types.ObjectId, ref: 'Team' }],
            designationIds: [{ type: Schema.Types.ObjectId, ref: 'Designation' }],
        },
        /** Drafts are planning only: they do not affect attendance until published. */
        status: {
            type: String,
            enum: HOLIDAY_STATUSES,
            default: 'PUBLISHED',
            index: true,
        },
        publishedAt: { type: Date, default: null },
        createdBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    {
        timestamps: true,
    }
);

// Several holidays may share a date (e.g. different teams or shifts), so this lookup index is not unique.
// The old unique `companyId_1_date_1` index is dropped on startup (database/ensure-indexes.ts).
holidaySchema.index({ companyId: 1, date: 1 }, { name: 'companyId_date_lookup' });
holidaySchema.index({ companyId: 1, isRecurring: 1 });

export const Holiday = model<IHolidayDocument>('Holiday', holidaySchema);
export default Holiday;
