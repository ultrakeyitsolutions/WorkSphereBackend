/**
 * Super admin "stop subscription" — immediately or at an exact date-time (second precision).
 *
 * Precision: when a stop is scheduled we arm an in-process timer for that exact second.
 * A sweep every SWEEP_MS also stops anything that is due, which covers server restarts,
 * several API instances, and stops scheduled further ahead than a single timer can hold.
 * Every stop claims the subscription atomically, so it only ever runs once.
 */
import { Types } from 'mongoose';
import { Subscription } from './subscription.model';
import { SubscriptionEvent } from './subscription-event.model';
import { SubscriptionEventType } from './subscription-event.types';
import { SubscriptionStatus } from './subscription.types';
import { SubscriptionEntitlementSyncService } from '../../../services/subscription-entitlement-sync.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { companyRecipients } from '../shared/company-recipients';
import { deliverInAppNotifications, sendPlatformEmail } from '../shared/platform-messaging';
import { withHeartbeat } from '../../../utils/heartbeat';

const STOPPABLE = [
    SubscriptionStatus.ACTIVE,
    SubscriptionStatus.TRIALING,
    SubscriptionStatus.PAUSED,
    SubscriptionStatus.PAST_DUE,
];
const SWEEP_MS = 15 * 1000;
/** setTimeout overflows past ~24.8 days; later stops are picked up by the sweep. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const BILLING_URL = '/companyadmin/pages/billing';

const timers = new Map<string, NodeJS.Timeout>();
let sweepTimer: NodeJS.Timeout | null = null;
let sweeping = false;

const fmtDateTime = (d: Date) =>
    d.toLocaleString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: 'UTC',
        timeZoneName: 'short',
    });

export class SubscriptionScheduledStopService {
    /**
     * Stops a subscription now. When `onlyIfDue` is set (scheduled path) it only stops
     * if the stored scheduledCancelAt has been reached. Returns true if this call stopped it.
     */
    static async executeStop(
        subscriptionId: string | Types.ObjectId,
        opts: { actorId?: string | null; reason?: string | null; onlyIfDue?: boolean; now?: Date } = {}
    ): Promise<boolean> {
        const now = opts.now ?? new Date();
        const filter: Record<string, unknown> = { _id: new Types.ObjectId(String(subscriptionId)), status: { $in: STOPPABLE } };
        if (opts.onlyIfDue) filter.scheduledCancelAt = { $ne: null, $lte: now };

        const before = await Subscription.findOne(filter).select('companyId planId status scheduledCancelBy cancellationReason').lean();
        if (!before) return false;

        const reason = opts.reason ?? (before as any).cancellationReason ?? undefined;
        const claim = await Subscription.updateOne(
            { ...filter, status: (before as any).status },
            {
                $set: {
                    status: SubscriptionStatus.CANCELLED,
                    cancelAtPeriodEnd: false,
                    scheduledCancelAt: null,
                    cancelledAt: now,
                    ...(reason ? { cancellationReason: reason } : {}),
                },
            }
        );
        if (claim.modifiedCount === 0) return false;
        this.clearTimer(String(subscriptionId));

        const companyId = String((before as any).companyId);
        const actorId = opts.actorId || ((before as any).scheduledCancelBy ? String((before as any).scheduledCancelBy) : null);

        await SubscriptionEvent.create({
            subscriptionId: (before as any)._id,
            companyId,
            type: SubscriptionEventType.SUBSCRIPTION_CANCELLED,
            fromStatus: (before as any).status,
            toStatus: SubscriptionStatus.CANCELLED,
            effectiveAt: now,
            ...(actorId ? { performedBy: actorId } : {}),
            metadata: { immediate: !opts.onlyIfDue, scheduled: !!opts.onlyIfDue, reason },
        }).catch((err) => console.error('[ScheduledStop] event log failed:', err?.message));

        if (actorId) {
            await SubscriptionEntitlementSyncService.sync({
                companyId,
                toPlanId: (before as any).planId,
                actorId,
                action: AuditAction.SUBSCRIPTION_CANCELLED,
                reason: reason || undefined,
                effectiveDate: now,
                metadata: { scheduled: !!opts.onlyIfDue },
            } as any).catch((err) => console.error('[ScheduledStop] entitlement sync failed:', err?.message));
        } else {
            // No actor to record: still invalidate every cache (PR 10L).
            SubscriptionEntitlementSyncService.invalidate(companyId, 'SUBSCRIPTION_CANCELLED');
        }

        await this.notify(companyId, 'stopped', now).catch((err) =>
            console.error(`[ScheduledStop] stop notice failed for company ${companyId}:`, err?.message)
        );
        return true;
    }

    /** Stops everything whose scheduled time has passed. */
    static async processDue(now = new Date()): Promise<number> {
        if (sweeping) return 0;
        sweeping = true;
        try {
            const due = await Subscription.find({ status: { $in: STOPPABLE }, scheduledCancelAt: { $ne: null, $lte: now } })
                .select('_id')
                .limit(200)
                .lean();
            let stopped = 0;
            for (const sub of due) {
                if (await this.executeStop(sub._id, { onlyIfDue: true, now })) stopped++;
            }
            return stopped;
        } finally {
            sweeping = false;
        }
    }

    /** Arms a timer that fires at the scheduled second (best effort; the sweep is the safety net). */
    static armTimer(subscriptionId: string, at: Date) {
        this.clearTimer(subscriptionId);
        const delay = at.getTime() - Date.now();
        if (delay > MAX_TIMER_MS) return;
        const timer = setTimeout(() => {
            timers.delete(subscriptionId);
            this.executeStop(subscriptionId, { onlyIfDue: true }).catch((err) =>
                console.error('[ScheduledStop] timed stop failed:', err?.message)
            );
        }, Math.max(0, delay));
        timer.unref?.();
        timers.set(subscriptionId, timer);
    }

    static clearTimer(subscriptionId: string) {
        const t = timers.get(subscriptionId);
        if (t) clearTimeout(t);
        timers.delete(subscriptionId);
    }

    /** Tell company admins (in-app + email) that a stop was scheduled, removed, or happened. */
    static async notify(companyId: string, kind: 'scheduled' | 'unscheduled' | 'stopped' | 'reactivated' | 'payment_required', when: Date) {
        const admins = await companyRecipients(companyId, 'ADMINS');
        if (!admins.length) return;

        const copy = {
            scheduled: {
                title: 'Your subscription is scheduled to stop',
                message: `Your WorkSphere subscription will stop on ${fmtDateTime(when)}. Your team keeps full access until then. Contact support or renew from Billing if this is unexpected.`,
                style: 'WARNING' as const,
            },
            unscheduled: {
                title: 'Scheduled subscription stop removed',
                message: 'The scheduled stop for your WorkSphere subscription has been removed. Your plan continues as normal.',
                style: 'INFO' as const,
            },
            reactivated: {
                title: 'Your subscription is active again',
                message: `Your WorkSphere subscription has been reactivated and continues until ${fmtDateTime(when)}. All paid features are back on for your team.`,
                style: 'SUCCESS' as const,
            },
            payment_required: {
                title: 'Renew your plan to continue',
                message: `Your paid period ended on ${fmtDateTime(when)}. Please complete the renewal payment from Billing to switch your paid features back on.`,
                style: 'WARNING' as const,
            },
            stopped: {
                title: 'Your subscription has been stopped',
                message: `Your WorkSphere subscription was stopped on ${fmtDateTime(when)}. Paid features are now off for your organization. Your data is safe — renew any time from Billing to switch them back on.`,
                style: 'ERROR' as const,
            },
        }[kind];

        await deliverInAppNotifications({
            companyId,
            recipientIds: admins.map((a) => a.id),
            type: kind === 'stopped' ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_EXPIRING',
            category: 'SUBSCRIPTION',
            title: copy.title,
            message: copy.message,
            style: copy.style as any,
            icon: 'alert-circle',
            actionUrl: BILLING_URL,
            eventId: `subscription_${kind}_${companyId}_${when.getTime()}`,
            metadata: { kind, at: when.toISOString() },
        } as any);

        const emails = [...new Set(admins.map((a) => a.email).filter((e): e is string => !!e))];
        if (emails.length) {
            await sendPlatformEmail({
                to: emails,
                subject: copy.title,
                title: copy.title,
                message: copy.message,
                actionUrl: BILLING_URL,
                actionLabel: kind === 'stopped' || kind === 'payment_required' ? 'Renew plan' : 'Open billing',
                companyId,
                category: `subscription-${kind}`,
                footer: 'You receive this because you are an administrator of this WorkSphere workspace.',
            } as any);
        }
    }

    /** Start the sweep and re-arm timers for stops already scheduled (e.g. after a restart). */
    static async start() {
        if (sweepTimer) return;
        const run = () => withHeartbeat('SCHEDULED_STOPS', this.processDue()).catch((err) => console.error('[ScheduledStop] sweep failed:', err?.message));
        sweepTimer = setInterval(run, SWEEP_MS);
        sweepTimer.unref?.();
        run();

        try {
            const pending = await Subscription.find({
                status: { $in: STOPPABLE },
                scheduledCancelAt: { $ne: null, $gt: new Date() },
            })
                .select('_id scheduledCancelAt')
                .lean();
            for (const sub of pending as any[]) this.armTimer(String(sub._id), new Date(sub.scheduledCancelAt));
        } catch (err: any) {
            console.error('[ScheduledStop] could not re-arm timers:', err?.message);
        }
    }

    static stop() {
        if (sweepTimer) clearInterval(sweepTimer);
        sweepTimer = null;
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
    }
}
