import mongoose, { Schema, model } from 'mongoose';
import { ProductAnalytics } from '../../../services/product-analytics.service';
import { ISubscriptionEventDocument, SubscriptionEventType } from './subscription-event.types';
import { SubscriptionStatus } from './subscription.types';

const subscriptionEventSchema = new Schema<ISubscriptionEventDocument>(
    {
        subscriptionId: {
            type: Schema.Types.ObjectId,
            ref: 'Subscription',
            required: true,
        },
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
        },
        type: {
            type: String,
            enum: Object.values(SubscriptionEventType),
            required: true,
        },
        fromPlanId: {
            type: Schema.Types.ObjectId,
            ref: 'Plan',
        },
        toPlanId: {
            type: Schema.Types.ObjectId,
            ref: 'Plan',
        },
        fromStatus: {
            type: String,
            enum: Object.values(SubscriptionStatus),
        },
        toStatus: {
            type: String,
            enum: Object.values(SubscriptionStatus),
        },
        effectiveAt: {
            type: Date,
            required: true,
        },
        performedBy: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },
        metadata: {
            type: Schema.Types.Mixed,
        },
    },
    {
        timestamps: true,
    }
);

subscriptionEventSchema.index({ subscriptionId: 1 });
subscriptionEventSchema.index({ companyId: 1 });
subscriptionEventSchema.index({ type: 1 });

// Product analytics: every subscription change (created, upgraded, paused, cancelled,
// expired, renewed…) is recorded through this model, so one hook covers them all.
// Fire-and-forget: never delays or fails the save.
subscriptionEventSchema.post('save', function (doc: any) {
    void (async () => {
        try {
            const Plan: any = mongoose.models.Plan;
            const plan = doc.toPlanId && Plan ? await Plan.findById(doc.toPlanId, 'name code', { lean: true }) : null;
            ProductAnalytics.capture({
                event: 'subscription_changed',
                userId: doc.performedBy ? String(doc.performedBy) : null,
                companyId: String(doc.companyId),
                properties: {
                    change: String(doc.type || '').toLowerCase(),
                    from_status: doc.fromStatus,
                    to_status: doc.toStatus,
                    plan: plan?.code || plan?.name,
                },
            });
        } catch {
            /* ignore */
        }
    })();
});

export const SubscriptionEvent = model<ISubscriptionEventDocument>('SubscriptionEvent', subscriptionEventSchema);
export default SubscriptionEvent;
