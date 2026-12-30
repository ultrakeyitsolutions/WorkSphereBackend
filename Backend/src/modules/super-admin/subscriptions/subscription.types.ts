import { Document, Types } from 'mongoose';

export enum SubscriptionStatus {
    TRIALING = 'TRIALING',
    ACTIVE = 'ACTIVE',
    PAST_DUE = 'PAST_DUE',
    PAUSED = 'PAUSED',
    CANCELLED = 'CANCELLED',
    EXPIRED = 'EXPIRED',
    PENDING = 'PENDING',
}

/** Signed up by itself and not paid yet (signups/signup-terms.ts). Cleared by a payment or a plan given by the platform team. */
export const SIGNUP_BILLINGS = ['PAY_FIRST', 'PAY_LATER', 'FREE'] as const;
export type SignupBilling = (typeof SIGNUP_BILLINGS)[number];

export type AutoPayMethod = 'card' | 'upi';

/** Automatic renewal the company authorised at checkout (payments/services/autopay.service.ts). */
export interface ISubscriptionAutoPay {
    enabled: boolean;
    /** The plan it was authorised for; no other plan is ever charged. */
    planId: Types.ObjectId;
    method: AutoPayMethod;
    /** Highest amount per charge, in minor units. */
    maxAmount: number;
    customerId: string;
    tokenId?: string | null;
    authPaymentId: string;
    authorizedBy: Types.ObjectId;
    authorizedAt: Date;
    disabledAt?: Date | null;
    disabledReason?: 'COMPANY' | 'PLAN_CHANGED' | 'MANDATE_ENDED' | null;
}

export interface ISubscription {
    companyId: Types.ObjectId;
    planId: Types.ObjectId;

    status: SubscriptionStatus;

    startedAt: Date;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;

    cancelAtPeriodEnd: boolean;
    scheduledPlanId?: Types.ObjectId | null;
    scheduledChangeSource?: 'COMPANY' | 'SUPER_ADMIN' | null;
    /** Company-scheduled downgrade: activated by paying for it after the current period, never for free. */
    scheduledChangeRequiresPayment?: boolean;
    scheduledChangeRequestedAt?: Date | null;
    scheduledChangeRequestedBy?: Types.ObjectId | null;

    pausedAt?: Date | null;
    resumeAt?: Date | null;
    pauseReason?: string;

    cancellationReason?: string;
    /** Super admin scheduled stop (exact moment, second precision). */
    scheduledCancelAt?: Date | null;
    scheduledCancelBy?: Types.ObjectId | null;
    cancelledAt?: Date | null;

    isComplimentary?: boolean;
    complimentaryReason?: string | null;
    complimentaryGrantedBy?: Types.ObjectId | null;
    complimentaryGrantedAt?: Date | null;
    pricingOverride?: number | null;
    signupBilling?: SignupBilling | null;
    /** Plan price when the running period was paid; the credit for unused days uses it, not a price edited later. */
    paidPlanPrice?: number | null;
    /** The payment that set the running period, so the same payment never adds time twice. */
    lastPaidAttemptId?: string | null;
    /** When a free plan with a day limit was started: it can be used once. */
    freePlanUsedAt?: Date | null;
    autoPay?: ISubscriptionAutoPay | null;
    /**
     * Which period end each billing notice was sent for. Storing the period end
     * (not a boolean) means a renewal automatically re-arms every notice.
     */
    lifecycleNotices?: {
        d7?: Date | null;
        d1?: Date | null;
        ended?: Date | null;
        expired?: Date | null;
    };
}

export interface ISubscriptionDocument extends ISubscription, Document {
    _id: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}
