import mongoose from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { HeartbeatName, isJobRunning, JobRun, setJobRunListener, withHeartbeat } from '../../../utils/heartbeat';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { EscalationSchedulerJob } from '../../escalation/jobs/escalationScheduler';
import { MeetingSchedulerJob } from '../../meetings/meeting-scheduler.job';
import { ApprovalScheduler } from '../../organization/approvals/approval.scheduler';
import { DelegationScheduler } from '../../organization/delegations/delegation.scheduler';
import { PaymentWebhookRetryJob } from '../../payments/workers/payment-webhook-retry.job';
import { PaymentReconciliationWorker } from '../../payments/workers/payment-reconciliation.worker';
import { StickyNoteReminderService } from '../../sticky-notes/sticky-note-reminder.service';
import { RecurringTaskScheduler } from '../../tasks/recurring-task.scheduler';
import { AnnouncementService } from '../announcements/announcement.service';
import { WebhookDeliveryService } from '../../integrations/webhook-delivery.service';
import { WeeklyReportService } from '../reports/weekly-report.service';
import { AuditRetentionJob } from '../audit/audit-retention.job';
import { CompanyDataService, CompanyPurgeJob } from '../companies/company-data.service';
import { SubscriptionLifecycleJob } from '../subscriptions/subscription-lifecycle.job';
import { SubscriptionScheduledStopService } from '../subscriptions/subscription-scheduled-stop.service';
import { IJobStatus, JobStatus } from './job-status.model';

const MINUTE = 60_000;
/** How often the server that runs the jobs looks for a "Run now". */
const REQUEST_POLL_MS = 5_000;

interface JobInfo {
    name: string;
    description: string;
    everyMs: number;
    run: () => Promise<unknown>;
    /** Why the job does nothing at the moment, if so. */
    off?: () => string | null;
}

export const JOBS: Record<HeartbeatName, JobInfo> = {
    SUBSCRIPTION_LIFECYCLE: {
        name: 'Billing', description: 'Renewal reminders, AutoPay charges, expired plans and automatic suspension', everyMs: 60 * MINUTE,
        run: () => SubscriptionLifecycleJob.tick(),
    },
    SCHEDULED_STOPS: { name: 'Scheduled plan stops', description: 'Stops and resumes subscriptions at the planned time', everyMs: MINUTE / 4, run: () => SubscriptionScheduledStopService.processDue() },
    WEBHOOK_RETRY: { name: 'Payment event retries', description: 'Tries Razorpay events again that could not be processed', everyMs: MINUTE, run: () => PaymentWebhookRetryJob.tick() },
    PAYMENT_FOLLOW_UP: { name: 'Payment follow-up', description: 'Asks Razorpay about unfinished payments, starts paid plans and sends payment messages', everyMs: MINUTE / 2, run: () => PaymentReconciliationWorker.tick() },
    MEETING_REMINDERS: { name: 'Meeting reminders', description: 'Reminders before a meeting starts', everyMs: MINUTE, run: () => MeetingSchedulerJob.processReminders() },
    STICKY_NOTE_REMINDERS: { name: 'Note reminders', description: 'Reminders set on sticky notes', everyMs: MINUTE, run: () => StickyNoteReminderService.processDueReminders() },
    RECURRING_TASKS: { name: 'Recurring tasks', description: 'Creates the next task of each repeating rule', everyMs: MINUTE, run: () => RecurringTaskScheduler.processDue() },
    ESCALATIONS: { name: 'Escalations', description: 'Raises overdue work and sends case reminders', everyMs: MINUTE, run: () => EscalationSchedulerJob.processAll() },
    DELEGATIONS: { name: 'Delegations', description: 'Starts and ends delegated permissions', everyMs: MINUTE, run: () => DelegationScheduler.sweep() },
    APPROVALS: { name: 'Approvals', description: 'Approval reminders, deadlines and escalation', everyMs: 5 * MINUTE, run: () => ApprovalScheduler.sweep() },
    ANNOUNCEMENTS: { name: 'Planned announcements', description: 'Sends announcements at their planned time', everyMs: MINUTE, run: () => AnnouncementService.sendDue() },
    CUSTOMER_WEBHOOKS: { name: 'Company webhooks', description: 'Tells other tools of a company about changes, and tries again when they do not answer', everyMs: MINUTE / 4, run: () => WebhookDeliveryService.sendDue() },
    WEEKLY_REPORT: { name: 'Weekly report', description: 'Emails the revenue and growth figures', everyMs: 5 * MINUTE, run: () => WeeklyReportService.tick() },
    COMPANY_PURGE: {
        name: 'Data erasure', description: 'Permanently erases companies that were deleted long enough ago', everyMs: 24 * 60 * MINUTE,
        run: () => CompanyPurgeJob.tick(),
        off: () => (CompanyDataService.purgeAfterDays() ? null : 'Off: deleted companies are kept'),
    },
    AUDIT_LOG_RETENTION: {
        name: 'Audit log cleanup', description: 'Deletes audit log entries past the time you keep them', everyMs: 24 * 60 * MINUTE,
        run: () => AuditRetentionJob.tick(),
        off: () => (AuditRetentionJob.enabled() ? null : 'Off: logs are kept forever'),
    },
};

let poll: NodeJS.Timeout | null = null;

export class JobMonitorService {
    /** Every server records the runs it makes. */
    static listen(): void {
        setJobRunListener((run) => void this.record(run));
    }

    static async record(run: JobRun): Promise<void> {
        if (mongoose.connection.readyState !== 1) return;
        const failed = run.error !== null;
        try {
            await JobStatus.updateOne(
                { _id: run.name },
                {
                    $set: {
                        lastStartedAt: run.startedAt,
                        lastFinishedAt: run.finishedAt,
                        lastDurationMs: +run.finishedAt - +run.startedAt,
                        lastOk: !failed,
                        // The last problem stays readable after the job recovered.
                        ...(failed ? { lastError: run.error, lastErrorAt: run.finishedAt } : { failuresInARow: 0 }),
                    },
                    $inc: { runs: 1, ...(failed ? { failures: 1, failuresInARow: 1 } : {}) },
                },
                { upsert: true }
            );
        } catch (err: any) {
            console.error('[JobMonitor] could not save a run:', err?.message);
        }
    }

    /** On the server that runs the background jobs: carry out "Run now". */
    static start(): void {
        if (poll) return;
        poll = setInterval(() => void this.runRequested().catch((err) => console.error('[JobMonitor] run now failed:', err?.message)), REQUEST_POLL_MS);
        poll.unref?.();
    }

    static async runRequested(): Promise<number> {
        const requests = await JobStatus.find({ requestedAt: { $ne: null } }).select('_id').lean();
        let started = 0;
        for (const { _id } of requests) {
            const job = JOBS[_id as HeartbeatName];
            // Busy with its normal run: the request waits for the next look.
            if (!job || isJobRunning(_id as HeartbeatName)) continue;
            const claimed = await JobStatus.updateOne({ _id, requestedAt: { $ne: null } }, { $set: { requestedAt: null } });
            if (!claimed.modifiedCount) continue;
            started++;
            await withHeartbeat(_id as HeartbeatName, job.run()).catch((err) => console.error(`[JobMonitor] ${_id} failed:`, err?.message));
        }
        return started;
    }

    static async request(name: string, actorId: string) {
        const job = JOBS[name as HeartbeatName];
        if (!job) throw AppError.notFound('Job not found');
        const off = job.off?.();
        if (off) throw AppError.badRequest(off);
        await JobStatus.updateOne({ _id: name }, { $set: { requestedAt: new Date(), requestedBy: actorId } }, { upsert: true });
        AuditLogService.log({ action: AuditAction.BACKGROUND_JOB_REQUESTED, actorId, success: true, description: `Background job "${job.name}" started by hand`, metadata: { job: name } }).catch(() => {});
        return this.list();
    }

    static async list(now = Date.now()) {
        const byName = new Map((await JobStatus.find({}).lean<IJobStatus[]>()).map((d) => [d._id, d]));
        return Object.entries(JOBS).map(([key, job]) => {
            const s = byName.get(key);
            const off = job.off?.() ?? null;
            // Two runs in a row did not happen (plus time for a restart): nothing is running this job.
            const late = !off && (!s?.lastFinishedAt || now - +new Date(s.lastFinishedAt) > 2 * job.everyMs + 10 * MINUTE);
            const status = off ? 'OFF' : s?.requestedAt ? 'REQUESTED' : !s?.lastFinishedAt ? 'NEVER_RAN' : s.lastOk === false ? 'FAILED' : late ? 'LATE' : 'OK';
            return {
                key,
                name: job.name,
                description: job.description,
                everyMinutes: job.everyMs / MINUTE,
                status,
                offReason: off,
                lastRunAt: s?.lastFinishedAt ?? null,
                lastDurationMs: s?.lastDurationMs ?? null,
                lastError: s?.lastError ?? null,
                lastErrorAt: s?.lastErrorAt ?? null,
                failuresInARow: s?.failuresInARow ?? 0,
                runs: s?.runs ?? 0,
                failures: s?.failures ?? 0,
            };
        });
    }
}
