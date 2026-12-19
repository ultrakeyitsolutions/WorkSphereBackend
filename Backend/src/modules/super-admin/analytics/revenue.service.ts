import { Subscription } from '../subscriptions/subscription.model';
import { SubscriptionEvent } from '../subscriptions/subscription-event.model';
import { SubscriptionEventType } from '../subscriptions/subscription-event.types';
import { SubscriptionStatus } from '../subscriptions/subscription.types';
import { SUBSCRIPTION_GRACE_MS } from '../subscriptions/subscription-status.util';
import { PaymentAttempt } from '../../payments/models/payment-attempt.model';
import { PaymentAttemptState } from '../../payments/models/payment-attempt.types';
import { Company } from '../companies/company.model';

const CYCLE_MONTHS: Record<string, number> = { MONTHLY: 1, QUARTERLY: 3, SEMI_ANNUAL: 6, YEARLY: 12 };
const round2 = (n: number) => Math.round(n * 100) / 100;

const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const monthStart = (d: Date, offset = 0) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));

/**
 * Revenue figures for the Super Admin. Money comes from PaymentAttempt (the
 * gateway's source of truth, stored in minor units); MRR comes from the
 * subscriptions that are paying right now.
 */
export class RevenueAnalyticsService {
    static async getRevenue(monthsBack = 12) {
        const months = Math.min(24, Math.max(3, monthsBack));
        const now = new Date();
        const from = monthStart(now, -(months - 1));
        const thisMonth = monthStart(now);
        const lastMonth = monthStart(now, -1);

        const [mrrInfo, payments, failed, events, top, recentFailed] = await Promise.all([
            this.mrr(now),
            // Net collected per month (refunds subtracted in the month they were collected).
            PaymentAttempt.aggregate([
                {
                    $match: {
                        state: { $in: [PaymentAttemptState.SUCCEEDED, PaymentAttemptState.REFUNDED] },
                        confirmedAt: { $gte: from },
                    },
                },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m', date: '$confirmedAt' } },
                        gross: { $sum: '$amount' },
                        refunds: { $sum: { $ifNull: ['$refundAmount', 0] } },
                        count: { $sum: 1 },
                    },
                },
            ]),
            PaymentAttempt.aggregate([
                { $match: { state: PaymentAttemptState.FAILED, createdAt: { $gte: from } } },
                { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, count: { $sum: 1 } } },
            ]),
            SubscriptionEvent.aggregate([
                {
                    $match: {
                        createdAt: { $gte: from },
                        type: {
                            $in: [
                                SubscriptionEventType.SUBSCRIPTION_CREATED,
                                SubscriptionEventType.SUBSCRIPTION_CANCELLED,
                                SubscriptionEventType.SUBSCRIPTION_EXPIRED,
                            ],
                        },
                    },
                },
                {
                    $group: {
                        _id: { m: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, t: '$type' },
                        count: { $sum: 1 },
                    },
                },
            ]),
            PaymentAttempt.aggregate([
                { $match: { state: { $in: [PaymentAttemptState.SUCCEEDED, PaymentAttemptState.REFUNDED] } } },
                {
                    $group: {
                        _id: '$companyId',
                        total: { $sum: { $subtract: ['$amount', { $ifNull: ['$refundAmount', 0] }] } },
                        payments: { $sum: 1 },
                        lastPaidAt: { $max: '$confirmedAt' },
                    },
                },
                { $sort: { total: -1 } },
                { $limit: 10 },
            ]),
            PaymentAttempt.find({ state: PaymentAttemptState.FAILED })
                .sort({ createdAt: -1 })
                .limit(10)
                .select('companyId amount currency errorMessage errorReason createdAt planSnapshot')
                .lean(),
        ]);

        // Monthly series, oldest first, with empty months filled in.
        const series = Array.from({ length: months }, (_, i) => {
            const key = monthKey(monthStart(now, -(months - 1) + i));
            const pay = payments.find((p: any) => p._id === key);
            const ev = (t: string) => events.find((e: any) => e._id.m === key && e._id.t === t)?.count || 0;
            return {
                month: key,
                revenue: round2(((pay?.gross || 0) - (pay?.refunds || 0)) / 100),
                payments: pay?.count || 0,
                failedPayments: failed.find((f: any) => f._id === key)?.count || 0,
                newSubscriptions: ev(SubscriptionEventType.SUBSCRIPTION_CREATED),
                cancellations: ev(SubscriptionEventType.SUBSCRIPTION_CANCELLED) + ev(SubscriptionEventType.SUBSCRIPTION_EXPIRED),
            };
        });

        const pick = (d: Date) => series.find((s) => s.month === monthKey(d)) || null;
        const cur = pick(thisMonth);
        const prev = pick(lastMonth);

        const companyIds = [
            ...top.map((t: any) => t._id),
            ...recentFailed.map((f: any) => f.companyId),
        ].filter(Boolean);
        const companies = await Company.find({ _id: { $in: companyIds } }).select('name').lean();
        const nameOf = (id: unknown) => (companies.find((c: any) => String(c._id) === String(id)) as any)?.name || 'Unknown company';

        return {
            currency: mrrInfo.currency,
            mrr: mrrInfo.mrr,
            arr: round2(mrrInfo.mrr * 12),
            payingCompanies: mrrInfo.payingCompanies,
            complimentaryCompanies: mrrInfo.complimentary,
            thisMonth: {
                revenue: cur?.revenue || 0,
                newSubscriptions: cur?.newSubscriptions || 0,
                cancellations: cur?.cancellations || 0,
                failedPayments: cur?.failedPayments || 0,
            },
            lastMonth: {
                revenue: prev?.revenue || 0,
                newSubscriptions: prev?.newSubscriptions || 0,
                cancellations: prev?.cancellations || 0,
                failedPayments: prev?.failedPayments || 0,
            },
            series,
            topCompanies: top.map((t: any) => ({
                companyId: String(t._id),
                name: nameOf(t._id),
                total: round2(t.total / 100),
                payments: t.payments,
                lastPaidAt: t.lastPaidAt,
            })),
            recentFailedPayments: recentFailed.map((f: any) => ({
                id: String(f._id),
                companyId: String(f.companyId),
                companyName: nameOf(f.companyId),
                amount: round2((f.amount || 0) / 100),
                currency: f.currency,
                plan: f.planSnapshot?.name || null,
                reason: f.errorMessage || f.errorReason || null,
                createdAt: f.createdAt,
            })),
            generatedAt: now.toISOString(),
        };
    }

    /** Monthly value of every subscription that is paying right now. */
    private static async mrr(now: Date) {
        const cutoff = new Date(now.getTime() - SUBSCRIPTION_GRACE_MS);
        const subs = await Subscription.find({
            status: SubscriptionStatus.ACTIVE,
            $or: [{ currentPeriodEnd: null }, { currentPeriodEnd: { $gte: cutoff } }],
        })
            .select('planId pricingOverride isComplimentary')
            .populate('planId', 'price billingCycle currency')
            .lean();

        let mrr = 0;
        let paying = 0;
        let complimentary = 0;
        const currencies: Record<string, number> = {};
        for (const s of subs as any[]) {
            if (s.isComplimentary) {
                complimentary++;
                continue;
            }
            const plan = s.planId;
            const price = typeof s.pricingOverride === 'number' ? s.pricingOverride : plan?.price || 0;
            if (price <= 0) continue;
            mrr += price / (CYCLE_MONTHS[plan?.billingCycle] || 1);
            paying++;
            const cur = plan?.currency || 'INR';
            currencies[cur] = (currencies[cur] || 0) + 1;
        }
        const currency = Object.entries(currencies).sort((a, b) => b[1] - a[1])[0]?.[0] || 'INR';
        return { mrr: round2(mrr), payingCompanies: paying, complimentary, currency };
    }
}
