import { env } from '../../../config/env';
import { SignupBilling, SubscriptionStatus } from '../subscriptions/subscription.types';

/**
 * How a company that registered by itself starts. Pure: no database.
 *
 *   PAY_FIRST  a paid plan while "Require payment at signup" is on: locked until it is paid.
 *   PAY_LATER  a paid plan while it is off: the full plan for a number of days, then locked until it is paid.
 *   FREE       a free plan with a day limit: works for those days, then locked until a paid plan is bought.
 *   null       a free plan without a day limit: an ordinary subscription.
 *
 * PAY_FIRST, PAY_LATER and FREE get no renewal grace days (subscription-validity.ts).
 */
export interface SignupTerms {
    signupBilling: SignupBilling | null;
    status: SubscriptionStatus;
    /** Days of access, null when they are not limited here. */
    days: number | null;
}

interface PlanLike {
    price?: number | null;
    trialPeriodDays?: number | null;
}

/** Days before payment: the plan's own number, else the platform default. 0: a free plan without a day limit. */
export function signupDays(plan: PlanLike): number {
    const own = Math.max(0, Math.floor(Number(plan.trialPeriodDays) || 0));
    return own || (Number(plan.price) > 0 ? env.SIGNUP_PAY_LATER_DAYS : 0);
}

/** Whether choosing this plan at signup leads to the payment page first. */
export const paysAtSignup = (plan: PlanLike): boolean => env.SIGNUP_REQUIRE_PAYMENT && Number(plan.price) > 0;

/** `chosen`: the person picked the plan. Someone who only pressed "Start free" is never asked to pay first. */
export function signupTerms(plan: PlanLike, chosen: boolean): SignupTerms {
    const days = signupDays(plan);
    if (chosen && paysAtSignup(plan)) return { signupBilling: 'PAY_FIRST', status: SubscriptionStatus.PENDING, days: 0 };
    if (Number(plan.price) > 0) return { signupBilling: 'PAY_LATER', status: SubscriptionStatus.TRIALING, days };
    if (days > 0) return { signupBilling: 'FREE', status: SubscriptionStatus.ACTIVE, days };
    return { signupBilling: null, status: SubscriptionStatus.ACTIVE, days: null };
}
