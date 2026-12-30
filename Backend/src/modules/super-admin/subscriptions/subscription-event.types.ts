import { Document, Types } from 'mongoose';
import { SubscriptionStatus } from './subscription.types';

export enum SubscriptionEventType {
    SUBSCRIPTION_CREATED = 'SUBSCRIPTION_CREATED',
    PLAN_UPGRADED = 'PLAN_UPGRADED',
    PLAN_DOWNGRADED = 'PLAN_DOWNGRADED',
    SUBSCRIPTION_PAUSED = 'SUBSCRIPTION_PAUSED',
    SUBSCRIPTION_RESUMED = 'SUBSCRIPTION_RESUMED',
    SUBSCRIPTION_CANCELLED = 'SUBSCRIPTION_CANCELLED',
    SUBSCRIPTION_REACTIVATED = 'SUBSCRIPTION_REACTIVATED',
    PLAN_RENEWED = 'PLAN_RENEWED',
    PAYMENT_SUCCEEDED = 'PAYMENT_SUCCEEDED',
    PAYMENT_FAILED = 'PAYMENT_FAILED',
    COMPLIMENTARY_PLAN_GRANTED = 'COMPLIMENTARY_PLAN_GRANTED',
    SUBSCRIPTION_EXPIRED = 'SUBSCRIPTION_EXPIRED',
    /** A scheduled (future) plan change was withdrawn before it took effect. */
    SCHEDULED_CHANGE_CANCELLED = 'SCHEDULED_CHANGE_CANCELLED',
    /** The company asked to change plan (e.g. downgrade now) and gave a reason; awaits super admin review. */
    PLAN_CHANGE_REQUESTED = 'PLAN_CHANGE_REQUESTED',
    PLAN_CHANGE_REQUEST_APPROVED = 'PLAN_CHANGE_REQUEST_APPROVED',
    PLAN_CHANGE_REQUEST_REJECTED = 'PLAN_CHANGE_REQUEST_REJECTED',
    PLAN_CHANGE_REQUEST_WITHDRAWN = 'PLAN_CHANGE_REQUEST_WITHDRAWN',
    TRIAL_STARTED = 'TRIAL_STARTED',
    TRIAL_EXTENDED = 'TRIAL_EXTENDED',
    /** The days of the plan were changed, for companies already using them too. */
    TRIAL_DAYS_CHANGED = 'TRIAL_DAYS_CHANGED',
    TRIAL_ENDED = 'TRIAL_ENDED',
    TRIAL_CONVERTED = 'TRIAL_CONVERTED',
}

export interface ISubscriptionEvent {
    subscriptionId: Types.ObjectId;
    companyId: Types.ObjectId;
    type: SubscriptionEventType;

    fromPlanId?: Types.ObjectId;
    toPlanId?: Types.ObjectId;

    fromStatus?: SubscriptionStatus;
    toStatus?: SubscriptionStatus;

    effectiveAt: Date;
    performedBy?: Types.ObjectId; // User ID
    metadata?: Record<string, any>;
}

export interface ISubscriptionEventDocument extends ISubscriptionEvent, Document {
    _id: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}
