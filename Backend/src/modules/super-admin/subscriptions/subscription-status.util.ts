import { SubscriptionStatus } from './subscription.types';

/** Same grace period the entitlement check uses (services/entitlement.service.ts). */
export const SUBSCRIPTION_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

const cutoff = () => new Date(Date.now() - SUBSCRIPTION_GRACE_MS);

/**
 * Nothing flips a subscription's status to EXPIRED when its period ends, but
 * feature access already stops after the grace period. These filters make the
 * Super Admin counts match what companies actually get.
 */
export const liveSubscriptionFilter = (status: SubscriptionStatus.ACTIVE | SubscriptionStatus.TRIALING) => ({
    status,
    $or: [{ currentPeriodEnd: null }, { currentPeriodEnd: { $gte: cutoff() } }],
});

export const expiredSubscriptionFilter = () => ({
    $or: [
        { status: SubscriptionStatus.EXPIRED },
        {
            // PAST_DUE is what the lifecycle job sets once the grace period is over.
            status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING, SubscriptionStatus.PAST_DUE] },
            currentPeriodEnd: { $ne: null, $lt: cutoff() },
        },
    ],
});
