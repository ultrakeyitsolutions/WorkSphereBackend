import { Schema, model } from 'mongoose';
import { ISubscriptionDocument, SubscriptionStatus } from './subscription.types';

const subscriptionSchema = new Schema<ISubscriptionDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            unique: true, // One active subscription per company at a time for now, or just index. Actually, let's keep it 1:1 active. We can just index it.
        },
        planId: {
            type: Schema.Types.ObjectId,
            ref: 'Plan',
            required: true,
        },
        status: {
            type: String,
            enum: Object.values(SubscriptionStatus),
            default: SubscriptionStatus.PENDING,
            required: true,
        },
        startedAt: {
            type: Date,
            required: true,
        },
        currentPeriodStart: {
            type: Date,
            required: true,
        },
        currentPeriodEnd: {
            type: Date,
            required: true,
        },
        cancelAtPeriodEnd: {
            type: Boolean,
            default: false,
        },
        scheduledPlanId: {
            type: Schema.Types.ObjectId,
            ref: 'Plan',
            default: null,
        },
        /** Who scheduled the plan change: the company (billing page) or a super admin. */
        scheduledChangeSource: {
            type: String,
            enum: ['COMPANY', 'SUPER_ADMIN'],
            default: null,
        },
        /**
         * true when the company scheduled a cheaper plan: it is NOT switched on for free when the
         * current period ends — the company pays for it then (billing page / renewal), and payment activates it.
         */
        scheduledChangeRequiresPayment: {
            type: Boolean,
            default: false,
        },
        scheduledChangeRequestedAt: {
            type: Date,
            default: null,
        },
        scheduledChangeRequestedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        pausedAt: {
            type: Date,
            default: null,
        },
        resumeAt: {
            type: Date,
            default: null,
        },
        pauseReason: {
            type: String,
        },
        cancellationReason: {
            type: String,
        },
        scheduledCancelAt: {
            type: Date,
            default: null,
        },
        scheduledCancelBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        cancelledAt: {
            type: Date,
            default: null,
        },
        isComplimentary: {
            type: Boolean,
            default: false,
        },
        complimentaryReason: {
            type: String,
            default: null,
        },
        complimentaryGrantedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        complimentaryGrantedAt: {
            type: Date,
            default: null,
        },
        pricingOverride: {
            type: Number,
            default: null,
        },
        autoPay: {
            type: new Schema(
                {
                    enabled: { type: Boolean, default: false },
                    planId: { type: Schema.Types.ObjectId, ref: 'Plan' },
                    method: { type: String, enum: ['card', 'upi'] },
                    maxAmount: { type: Number },
                    customerId: { type: String },
                    tokenId: { type: String, default: null },
                    authPaymentId: { type: String },
                    authorizedBy: { type: Schema.Types.ObjectId, ref: 'User' },
                    authorizedAt: { type: Date },
                    disabledAt: { type: Date, default: null },
                    disabledReason: { type: String, enum: ['COMPANY', 'PLAN_CHANGED', 'MANDATE_ENDED', null], default: null },
                },
                { _id: false }
            ),
            default: undefined,
        },
        lifecycleNotices: {
            d7: { type: Date, default: null },
            d1: { type: Date, default: null },
            ended: { type: Date, default: null },
            expired: { type: Date, default: null },
        },
    },
    {
        timestamps: true,
    }
);

subscriptionSchema.index({ status: 1 });
subscriptionSchema.index({ status: 1, currentPeriodEnd: 1 });
subscriptionSchema.index({ scheduledCancelAt: 1 }, { sparse: true });

export const Subscription = model<ISubscriptionDocument>('Subscription', subscriptionSchema);
export default Subscription;
