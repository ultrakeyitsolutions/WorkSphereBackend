import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../../utils/AppError';
import { withHeartbeat } from '../../../utils/heartbeat';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { PaymentAttempt } from '../../payments/models/payment-attempt.model';
import { PaymentAttemptState } from '../../payments/models/payment-attempt.types';
import { User } from '../../users/user.model';
import { RevenueAnalyticsService } from '../analytics/revenue.service';
import { Company } from '../companies/company.model';
import { CompanyHealthService } from '../health-score/health-score.service';
import { sendPlatformEmail } from '../shared/platform-messaging';
import { SubscriptionEvent } from '../subscriptions/subscription-event.model';
import { SubscriptionEventType } from '../subscriptions/subscription-event.types';
import { IWeeklyReport, WEEKLY_REPORT_ID, WeeklyReport } from './weekly-report.model';

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
/** A report the server missed is still sent within this time. */
const CATCH_UP_HOURS = 24;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
let timer: NodeJS.Timeout | null = null;

const validZone = (zone: string) => {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
};

export const weeklyReportSchema = z
    .object({
        enabled: z.boolean(),
        weekday: z.number().int().min(0).max(6),
        hour: z.number().int().min(0).max(23),
        timezone: z.string().max(60).refine(validZone, 'Unknown time zone'),
        recipients: z.array(z.string().trim().toLowerCase().email('Enter valid email addresses, one per line')).max(20, 'Use at most 20 addresses').transform((list) => [...new Set(list)]),
    })
    .strict()
    .refine((v) => !v.enabled || v.recipients.length > 0, 'Enter at least one email address');

/** The latest planned moment that has come, at most a day back. */
export function lastDue(plan: Pick<IWeeklyReport, 'weekday' | 'hour' | 'timezone'>, now = Date.now()): Date | null {
    const local = new Intl.DateTimeFormat('en-US', { timeZone: plan.timezone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
    // Time zones with a half hour: look at quarter hours, and take the first one of the matching hour.
    let start: number | null = null;
    const step = HOUR / 4;
    for (let t = Math.floor(now / step) * step; t > now - (CATCH_UP_HOURS + 1) * HOUR; t -= step) {
        const parts = Object.fromEntries(local.formatToParts(t).map((p) => [p.type, p.value]));
        const matches = WEEKDAYS.indexOf(parts.weekday) === plan.weekday && Number(parts.hour) === plan.hour;
        if (matches) start = t;
        else if (start !== null) break;
    }
    return start === null || now - start > CATCH_UP_HOURS * HOUR ? null : new Date(start);
}

export class WeeklyReportService {
    static async get() {
        const doc = (await WeeklyReport.findById(WEEKLY_REPORT_ID).lean()) ?? new WeeklyReport().toObject();
        const { enabled, weekday, hour, timezone, recipients, lastSentAt, lastError } = doc;
        return { enabled, weekday, hour, timezone, recipients, lastSentAt, lastError };
    }

    static async save(input: z.infer<typeof weeklyReportSchema>, actorId: string) {
        await WeeklyReport.updateOne(
            { _id: WEEKLY_REPORT_ID },
            { $set: { ...input, updatedBy: new Types.ObjectId(actorId) } },
            { upsert: true }
        );
        AuditLogService.log({ action: AuditAction.PLATFORM_SETTINGS_UPDATED, actorId, success: true, description: input.enabled ? 'Weekly report turned on or changed' : 'Weekly report turned off', metadata: { ...input } }).catch(() => {});
        return this.get();
    }

    /** Figures of the seven days before `now`, next to the seven days before those. */
    static async figures(now = Date.now()) {
        const week = async (to: number) => {
            const range = { $gte: new Date(to - WEEK), $lt: new Date(to) };
            const count = (types: SubscriptionEventType[]) => SubscriptionEvent.countDocuments({ type: { $in: types }, createdAt: range });
            const [money, refunds, failed, companies, users, started, ended] = await Promise.all([
                PaymentAttempt.aggregate([
                    { $match: { state: { $in: [PaymentAttemptState.SUCCEEDED, PaymentAttemptState.REFUNDED] }, confirmedAt: range } },
                    { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
                ]),
                PaymentAttempt.aggregate([{ $match: { refundedAt: range } }, { $group: { _id: null, total: { $sum: '$refundAmount' } } }]),
                PaymentAttempt.countDocuments({ state: PaymentAttemptState.FAILED, createdAt: range }),
                Company.countDocuments({ createdAt: range }),
                User.countDocuments({ createdAt: range, companyId: { $ne: null } }),
                count([SubscriptionEventType.SUBSCRIPTION_CREATED]),
                count([SubscriptionEventType.SUBSCRIPTION_CANCELLED, SubscriptionEventType.SUBSCRIPTION_EXPIRED]),
            ]);
            return {
                revenue: ((money[0]?.total ?? 0) - (refunds[0]?.total ?? 0)) / 100, payments: money[0]?.count ?? 0, failedPayments: failed,
                newCompanies: companies, newUsers: users, newSubscriptions: started, endedSubscriptions: ended,
            };
        };
        const [current, previous, revenue, health] = await Promise.all([week(now), week(now - WEEK), RevenueAnalyticsService.getRevenue(3), CompanyHealthService.all()]);
        return {
            from: new Date(now - WEEK), to: new Date(now), current, previous, currency: revenue.currency, mrr: revenue.mrr, payingCompanies: revenue.payingCompanies,
            atRisk: health.filter((h) => h.level === 'AT_RISK').slice(0, 5).map((h) => ({ name: h.name, score: h.score, reason: h.reasons[0] ?? '' })),
            atRiskCount: health.filter((h) => h.level === 'AT_RISK').length,
        };
    }

    static async send(to: string[], timezone: string) {
        const f = await this.figures();
        const date = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: timezone });
        const money = (n: number) => `${f.currency === 'INR' ? '₹' : `${f.currency} `}${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
        const line = (label: string, key: keyof typeof f.current, show: (n: number) => string = String) => `${label}: ${show(f.current[key])} (week before: ${show(f.previous[key])})`;
        const period = `${date(f.from)} to ${date(f.to)}`;
        const message = [
            period, '',
            line('Money collected, after refunds', 'revenue', money), line('Payments', 'payments'), line('Failed payments', 'failedPayments'),
            `Monthly recurring revenue: ${money(f.mrr)} from ${f.payingCompanies} paying compan${f.payingCompanies === 1 ? 'y' : 'ies'}`, '',
            line('New companies', 'newCompanies'), line('New people', 'newUsers'), line('New subscriptions', 'newSubscriptions'), line('Ended subscriptions', 'endedSubscriptions'),
            ...(f.atRiskCount ? ['', `Companies at risk of leaving: ${f.atRiskCount}`, ...f.atRisk.map((c) => `- ${c.name} (${c.score}/100): ${c.reason}`)] : []),
        ].join('\n');
        return sendPlatformEmail({
            to, subject: `Weekly report: ${period}`, title: 'Weekly report', message, actionUrl: '/superadmin/pages/revenue', actionLabel: 'Open revenue',
            category: 'weekly-report', footer: 'You receive this because your address is on the list for the weekly report.',
        });
    }

    static async sendTest(actorId: string) {
        const me = await User.findById(actorId).select('email').lean();
        if (!me?.email) throw AppError.badRequest('Your account has no email address.');
        const { sent } = await this.send([me.email], (await this.get()).timezone);
        if (!sent) throw new AppError('The mail server did not accept the email. See the email log.', 502);
        return me.email;
    }

    static async tick(now = Date.now()): Promise<number> {
        const plan = await WeeklyReport.findOne({ _id: WEEKLY_REPORT_ID, enabled: true }).lean<IWeeklyReport & { updatedAt: Date }>();
        const due = plan && lastDue(plan, now);
        // A time that had already passed when the plan was saved waits for next week.
        if (!plan || !due || due < plan.updatedAt || (plan.lastSentAt && plan.lastSentAt >= due)) return 0;
        const claimed = await WeeklyReport.updateOne(
            { _id: WEEKLY_REPORT_ID, enabled: true, $or: [{ lastSentAt: null }, { lastSentAt: { $lt: due } }] },
            { $set: { lastSentAt: new Date(now) } },
            { timestamps: false }
        );
        if (!claimed.modifiedCount) return 0;
        const { sent, failed } = await this.send(plan.recipients, plan.timezone);
        const lastError = failed ? `${failed} of ${sent + failed} emails were not accepted by the mail server` : null;
        await WeeklyReport.updateOne({ _id: WEEKLY_REPORT_ID }, { $set: { lastError } }, { timestamps: false });
        return sent;
    }

    static start(intervalMs = 5 * 60_000) {
        if (timer) return;
        timer = setInterval(() => {
            withHeartbeat('WEEKLY_REPORT', this.tick()).catch((e) => console.error('[WeeklyReport] failed:', e?.message));
        }, intervalMs);
        timer.unref?.();
    }
}
