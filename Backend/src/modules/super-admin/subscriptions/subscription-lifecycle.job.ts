import { Subscription } from './subscription.model';
import { SubscriptionEvent } from './subscription-event.model';
import { SubscriptionEventType } from './subscription-event.types';
import { SubscriptionStatus } from './subscription.types';
import { SUBSCRIPTION_GRACE_MS } from './subscription-status.util';
import { Company } from '../companies/company.model';
import { CompanyService } from '../companies/company.service';
import { User } from '../../users/user.model';
import { Role } from '../../roles/role.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { companyRecipients } from '../shared/company-recipients';
import { deliverInAppNotifications, sendPlatformEmail } from '../shared/platform-messaging';
import { withHeartbeat } from '../../../utils/heartbeat';

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 200;
const LIVE = [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING];
const BILLING_URL = '/companyadmin/pages/billing';

type Notice = 'd7' | 'd1' | 'ended' | 'expired';

/**
 * Days after expiry before an unpaid company is suspended. 0 (default) = never.
 * Off by default: a suspended company admin can't sign in to pay.
 */
const autoSuspendDays = () => Math.max(0, Number(process.env.SUBSCRIPTION_AUTO_SUSPEND_DAYS || 0) || 0);

const fmtDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

let timer: NodeJS.Timeout | null = null;
let running = false;

/**
 * Billing lifecycle, run hourly:
 *  - reminders 7 days and 1 day before the period ends,
 *  - a notice when the period ends (3-day grace starts),
 *  - after the grace period: status → PAST_DUE (renewal still updates the same
 *    record) and an "expired" notice,
 *  - optionally, suspend companies unpaid for SUBSCRIPTION_AUTO_SUSPEND_DAYS.
 * Every step claims its notice atomically, so several servers never double-send.
 */
export class SubscriptionLifecycleJob {
    static async tick(now = new Date()): Promise<{ d7: number; d1: number; ended: number; expired: number; suspended: number }> {
        if (running) return { d7: 0, d1: 0, ended: 0, expired: 0, suspended: 0 };
        running = true;
        try {
            const t = now.getTime();
            const d7 = await this.sendNotices('d7', { $gt: new Date(t + DAY), $lte: new Date(t + 7 * DAY) }, LIVE);
            const d1 = await this.sendNotices('d1', { $gt: now, $lte: new Date(t + DAY) }, LIVE);
            const ended = await this.sendNotices('ended', { $gt: new Date(t - SUBSCRIPTION_GRACE_MS), $lte: now }, LIVE);
            const expired = await this.expire(now);
            const suspended = await this.autoSuspend(now);
            return { d7, d1, ended, expired, suspended };
        } finally {
            running = false;
        }
    }

    private static async sendNotices(notice: Notice, periodEnd: Record<string, Date>, statuses: SubscriptionStatus[]) {
        const subs = await Subscription.find({ status: { $in: statuses }, currentPeriodEnd: periodEnd })
            .select('_id companyId planId currentPeriodEnd lifecycleNotices isComplimentary cancelAtPeriodEnd')
            .populate('planId', 'name')
            .limit(BATCH)
            .lean();

        let sent = 0;
        for (const sub of subs as any[]) {
            if (sub.lifecycleNotices?.[notice] && +new Date(sub.lifecycleNotices[notice]) === +new Date(sub.currentPeriodEnd)) continue;
            const claim = await Subscription.updateOne(
                {
                    _id: sub._id,
                    currentPeriodEnd: sub.currentPeriodEnd,
                    [`lifecycleNotices.${notice}`]: { $ne: sub.currentPeriodEnd },
                },
                { $set: { [`lifecycleNotices.${notice}`]: sub.currentPeriodEnd } }
            );
            if (claim.modifiedCount === 0) continue;
            await this.notifyCompany(sub, notice).catch((err) =>
                console.error(`[SubscriptionLifecycle] ${notice} notice failed for company ${sub.companyId}:`, err?.message)
            );
            sent++;
        }
        return sent;
    }

    /** Past the grace period: mark PAST_DUE and tell the company once. */
    private static async expire(now: Date) {
        const cutoff = new Date(now.getTime() - SUBSCRIPTION_GRACE_MS);
        const subs = await Subscription.find({ status: { $in: LIVE }, currentPeriodEnd: { $lte: cutoff } })
            .select('_id companyId planId status currentPeriodEnd isComplimentary')
            .populate('planId', 'name')
            .limit(BATCH)
            .lean();

        let count = 0;
        for (const sub of subs as any[]) {
            const claim = await Subscription.updateOne(
                { _id: sub._id, status: sub.status, currentPeriodEnd: sub.currentPeriodEnd },
                { $set: { status: SubscriptionStatus.PAST_DUE, 'lifecycleNotices.expired': sub.currentPeriodEnd } }
            );
            if (claim.modifiedCount === 0) continue;
            count++;

            await SubscriptionEvent.create({
                subscriptionId: sub._id,
                companyId: sub.companyId,
                type: SubscriptionEventType.SUBSCRIPTION_EXPIRED,
                fromPlanId: sub.planId?._id || sub.planId,
                fromStatus: sub.status,
                toStatus: SubscriptionStatus.PAST_DUE,
                effectiveAt: now,
                metadata: { periodEnd: sub.currentPeriodEnd, automatic: true },
            }).catch(() => {});

            AuditLogService.log({
                action: AuditAction.SUBSCRIPTION_EXPIRED,
                companyId: String(sub.companyId),
                success: true,
                description: `Subscription expired (period ended ${fmtDate(new Date(sub.currentPeriodEnd))}, grace over)`,
                metadata: { subscriptionId: String(sub._id) },
            }).catch(() => {});

            await this.notifyCompany(sub, 'expired').catch((err) =>
                console.error(`[SubscriptionLifecycle] expired notice failed for company ${sub.companyId}:`, err?.message)
            );
        }
        return count;
    }

    private static async autoSuspend(now: Date) {
        const days = autoSuspendDays();
        if (!days) return 0;
        const cutoff = new Date(now.getTime() - SUBSCRIPTION_GRACE_MS - days * DAY);
        const subs = await Subscription.find({
            status: SubscriptionStatus.PAST_DUE,
            isComplimentary: { $ne: true },
            currentPeriodEnd: { $lte: cutoff },
        })
            .select('companyId currentPeriodEnd')
            .limit(BATCH)
            .lean();
        if (!subs.length) return 0;

        const actorId = await this.systemActorId();
        if (!actorId) return 0;

        let count = 0;
        for (const sub of subs as any[]) {
            const company = await Company.findOne({ _id: sub.companyId, status: 'ACTIVE' }).select('_id name').lean();
            if (!company) continue;
            const reason = `Automatic: unpaid since ${fmtDate(new Date(sub.currentPeriodEnd))}`;
            try {
                await CompanyService.suspendCompany(String(company._id), reason, actorId);
                count++;
                AuditLogService.log({
                    action: AuditAction.COMPANY_AUTO_SUSPENDED,
                    companyId: String(company._id),
                    companyName: (company as any).name,
                    success: true,
                    description: reason,
                }).catch(() => {});
            } catch (err) {
                console.error(`[SubscriptionLifecycle] auto-suspend failed for ${company._id}:`, (err as Error)?.message);
            }
        }
        return count;
    }

    /** Suspension records need an actor: use the oldest Super Admin account. */
    private static async systemActorId(): Promise<string | null> {
        const role = await Role.findOne({ name: 'SUPER_ADMIN' }).select('_id').lean();
        if (!role) return null;
        const sa = await User.findOne({ role: role._id }).sort({ createdAt: 1 }).select('_id').lean();
        return sa ? String(sa._id) : null;
    }

    private static copy(notice: Notice, planName: string, periodEnd: Date) {
        const date = fmtDate(periodEnd);
        const graceEnd = fmtDate(new Date(periodEnd.getTime() + SUBSCRIPTION_GRACE_MS));
        switch (notice) {
            case 'd7':
                return {
                    title: 'Your plan ends in 7 days',
                    message: `Your ${planName} plan ends on ${date}. Renew before then to keep every feature running.`,
                    style: 'WARNING' as const,
                };
            case 'd1':
                return {
                    title: 'Your plan ends tomorrow',
                    message: `Your ${planName} plan ends on ${date}. Renew today to avoid any interruption.`,
                    style: 'WARNING' as const,
                };
            case 'ended':
                return {
                    title: 'Your plan has ended',
                    message: `Your ${planName} plan ended on ${date}. You have until ${graceEnd} to renew before paid features are switched off.`,
                    style: 'ERROR' as const,
                };
            case 'expired':
                return {
                    title: 'Your subscription has expired',
                    message: `The grace period for your ${planName} plan is over and paid features are now off. Renew any time to switch them back on.`,
                    style: 'ERROR' as const,
                };
        }
    }

    private static async notifyCompany(sub: any, notice: Notice) {
        const companyId = String(sub.companyId);
        const admins = await companyRecipients(companyId, 'ADMINS');
        if (!admins.length) return;
        const planName = sub.planId?.name || 'current';
        const periodEnd = new Date(sub.currentPeriodEnd);
        const { title, message, style } = this.copy(notice, planName, periodEnd);
        const eventId = `billing_${notice}_${String(sub._id)}_${periodEnd.getTime()}`;

        await deliverInAppNotifications({
            companyId,
            recipientIds: admins.map((a) => a.id),
            type: notice === 'expired' ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_EXPIRING',
            category: 'SUBSCRIPTION',
            title,
            message,
            style,
            icon: 'alert-circle',
            actionUrl: BILLING_URL,
            eventId,
            metadata: { planName, periodEnd: periodEnd.toISOString(), notice },
        });

        const emails = [...new Set(admins.map((a) => a.email).filter((e): e is string => !!e))];
        if (emails.length) {
            await sendPlatformEmail({
                to: emails,
                subject: title,
                title,
                message,
                actionUrl: BILLING_URL,
                actionLabel: 'Renew plan',
                companyId,
                category: `billing-${notice}`,
                footer: 'You receive this because you are an administrator of this WorkSphere workspace.',
            });
        }
    }

    static start(intervalMs = 60 * 60 * 1000) {
        if (timer) return;
        const run = () => withHeartbeat('SUBSCRIPTION_LIFECYCLE', this.tick()).catch((err) => console.error('[SubscriptionLifecycle] tick failed:', err));
        // First pass shortly after boot, not during it.
        setTimeout(run, 60 * 1000).unref?.();
        timer = setInterval(run, intervalMs);
        timer.unref?.();
    }

    static stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }
}
