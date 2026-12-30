/**
 * Subscription validity (PR 10F): one policy, in one place, for every check that asks "may this
 * company use its plan right now?". Pure: no database.
 *
 * The approved policy is the one EntitlementService already applied (unchanged):
 *   - ACTIVE and TRIALING are valid until the period end, plus a grace period (3 days
 *     unless changed in the platform settings: graceMs) for renewals and timing differences;
 *   - inside the grace period the state is GRACE (still valid);
 *   - a company that signed up and has not paid yet (signupBilling) gets no grace period;
 *   - after it the state is EXPIRED even before the hourly lifecycle job sets PAST_DUE;
 *   - PAST_DUE, PAUSED, CANCELLED, EXPIRED and PENDING are not valid;
 *   - no subscription at all is not valid.
 * All comparisons are on UTC milliseconds (Date.getTime()), so the server's time zone never matters.
 */

import { env } from '../../config/env';

/** The built-in grace period. What applies now is `graceMs()`: it can be changed in the platform settings. */
export const SUBSCRIPTION_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
export const graceMs = (): number => env.SUBSCRIPTION_GRACE_DAYS * 24 * 60 * 60 * 1000;

/** The statuses the Subscription model stores (subscription.types.ts). */
export const SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'PAUSED', 'CANCELLED', 'EXPIRED', 'PENDING'] as const;
export const VALID_STATUSES = ['ACTIVE', 'TRIALING'] as const;

export type SubscriptionState = 'NONE' | 'ACTIVE' | 'TRIALING' | 'GRACE' | 'EXPIRED' | 'PAST_DUE' | 'PAUSED' | 'CANCELLED' | 'PENDING' | 'UNKNOWN';
export type SubscriptionInvalidReason =
    | 'NO_SUBSCRIPTION'
    | 'SUBSCRIPTION_EXPIRED'
    | 'SUBSCRIPTION_PAST_DUE'
    | 'SUBSCRIPTION_PAUSED'
    | 'SUBSCRIPTION_CANCELLED'
    | 'SUBSCRIPTION_PENDING'
    | 'SUBSCRIPTION_STATUS_UNKNOWN';

export interface SubscriptionValidity {
    valid: boolean;
    state: SubscriptionState;
    /** The stored status, as is. */
    status: string | null;
    reason: SubscriptionInvalidReason | null;
    periodEnd: Date | null;
    /** When access stops (period end + grace); null when there is no period end. */
    accessEndsAt: Date | null;
    inGrace: boolean;
}

interface SubscriptionLike {
    status?: string | null;
    currentPeriodEnd?: Date | string | null;
    signupBilling?: string | null;
}

/** Grace that applies to this subscription. */
export const graceMsOf = (sub: { signupBilling?: string | null } | null | undefined): number => (sub?.signupBilling ? 0 : graceMs());

const asDate = (value: Date | string | null | undefined): Date | null => {
    if (value === null || value === undefined || value === '') return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

export function evaluateSubscription(sub: SubscriptionLike | null | undefined, now: Date | number = Date.now()): SubscriptionValidity {
    const nowMs = typeof now === 'number' ? now : now.getTime();
    if (!sub) {
        return { valid: false, state: 'NONE', status: null, reason: 'NO_SUBSCRIPTION', periodEnd: null, accessEndsAt: null, inGrace: false };
    }
    const status = String(sub.status || '').toUpperCase();
    const periodEnd = asDate(sub.currentPeriodEnd);
    const accessEndsAt = periodEnd ? new Date(periodEnd.getTime() + graceMsOf(sub)) : null;
    const base = { status: sub.status ?? null, periodEnd, accessEndsAt };

    if (status === 'ACTIVE' || status === 'TRIALING') {
        if (!periodEnd || nowMs <= periodEnd.getTime()) {
            return { ...base, valid: true, state: status as 'ACTIVE' | 'TRIALING', reason: null, inGrace: false };
        }
        if (nowMs <= accessEndsAt!.getTime()) return { ...base, valid: true, state: 'GRACE', reason: null, inGrace: true };
        return { ...base, valid: false, state: 'EXPIRED', reason: 'SUBSCRIPTION_EXPIRED', inGrace: false };
    }
    const invalid: Record<string, [SubscriptionState, SubscriptionInvalidReason]> = {
        PAST_DUE: ['PAST_DUE', 'SUBSCRIPTION_PAST_DUE'],
        PAUSED: ['PAUSED', 'SUBSCRIPTION_PAUSED'],
        CANCELLED: ['CANCELLED', 'SUBSCRIPTION_CANCELLED'],
        EXPIRED: ['EXPIRED', 'SUBSCRIPTION_EXPIRED'],
        PENDING: ['PENDING', 'SUBSCRIPTION_PENDING'],
    };
    const [state, reason] = invalid[status] ?? ['UNKNOWN', 'SUBSCRIPTION_STATUS_UNKNOWN'];
    return { ...base, valid: false, state, reason, inGrace: false };
}

/**
 * The record that decides, among a company's subscriptions (unchanged selection): the ACTIVE or
 * TRIALING one with the latest period end (then the latest created); otherwise the latest created.
 */
export function selectSubscription<T extends SubscriptionLike & { createdAt?: Date | string | null }>(subs: T[]): T | null {
    const time = (d: Date | string | null | undefined, fallback: number) => asDate(d)?.getTime() ?? fallback;
    const live = subs.filter((s) => VALID_STATUSES.includes(String(s.status || '').toUpperCase() as any));
    if (live.length > 0) {
        return [...live].sort((a, b) =>
            time(b.currentPeriodEnd, -Infinity) - time(a.currentPeriodEnd, -Infinity) || time(b.createdAt, 0) - time(a.createdAt, 0))[0];
    }
    return [...subs].sort((a, b) => time(b.createdAt, 0) - time(a.createdAt, 0))[0] ?? null;
}
