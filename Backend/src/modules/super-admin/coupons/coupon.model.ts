import { Schema, Types, model } from 'mongoose';

export interface ICoupon {
    code: string;
    /** Exactly one of the two is set. amountOff is in rupees. */
    percentOff: number | null;
    amountOff: number | null;
    /** Payments it can be used for in total; null: no limit. */
    maxUses: number | null;
    maxUsesPerCompany: number;
    startsAt: Date | null;
    expiresAt: Date | null;
    /** Empty: every plan. */
    planIds: Types.ObjectId[];
    isActive: boolean;
    note: string;
    createdBy: Types.ObjectId | null;
    createdAt?: Date;
}

const schema = new Schema<ICoupon>(
    {
        code: { type: String, required: true, unique: true },
        percentOff: { type: Number, default: null },
        amountOff: { type: Number, default: null },
        maxUses: { type: Number, default: null },
        maxUsesPerCompany: { type: Number, default: 1 },
        startsAt: { type: Date, default: null },
        expiresAt: { type: Date, default: null },
        planIds: { type: [Schema.Types.ObjectId], ref: 'Plan', default: [] },
        isActive: { type: Boolean, default: true },
        note: { type: String, default: '' },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);

export const Coupon = model<ICoupon>('Coupon', schema);
