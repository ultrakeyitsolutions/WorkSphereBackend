/**
 * Better Stack heartbeats for background jobs.
 *
 * Each job pings its heartbeat URL after a successful run, and `<url>/fail` when
 * the run throws. Better Stack alerts if pings stop (job dead / process down) or
 * a failure is reported. A job without BETTERSTACK_HEARTBEAT_<NAME> set is skipped.
 * Fire-and-forget with a 5 s timeout: never slows or breaks a job.
 *
 * Every run is also passed to the job monitor (Super Admin → Background jobs).
 */
export type HeartbeatName =
    | 'MEETING_REMINDERS'
    | 'STICKY_NOTE_REMINDERS'
    | 'ESCALATIONS'
    | 'SUBSCRIPTION_LIFECYCLE'
    | 'SCHEDULED_STOPS'
    | 'RECURRING_TASKS'
    | 'COMPANY_PURGE'
    | 'DELEGATIONS'
    | 'APPROVALS'
    | 'WEBHOOK_RETRY'
    | 'PAYMENT_FOLLOW_UP'
    | 'AUDIT_LOG_RETENTION'
    | 'ANNOUNCEMENTS'
    | 'WEEKLY_REPORT'
    | 'CUSTOMER_WEBHOOKS';

export interface JobRun {
    name: HeartbeatName;
    startedAt: Date;
    finishedAt: Date;
    error: string | null;
}

/** Success pings are sent at most once a minute per job (some jobs run every 15 s); failures always go out. */
const SUCCESS_PING_MIN_GAP_MS = 60 * 1000;
const lastSuccessPing = new Map<HeartbeatName, number>();
const running = new Map<HeartbeatName, number>();
const problems = new Map<HeartbeatName, string>();
let onRun: ((run: JobRun) => void) | null = null;

const messageOf = (err: unknown) => String((err as Error)?.message || err || 'Unknown error').slice(0, 500);

export function setJobRunListener(listener: (run: JobRun) => void): void {
    onRun = listener;
}

export const isJobRunning = (name: HeartbeatName): boolean => (running.get(name) ?? 0) > 0;

/** For jobs that handle their own errors and carry on: the run still counts as failed. */
export function noteJobProblem(name: HeartbeatName, err: unknown): void {
    problems.set(name, messageOf(err));
}

export function pingHeartbeat(name: HeartbeatName, failed = false): void {
    const url = process.env[`BETTERSTACK_HEARTBEAT_${name}`]?.trim();
    if (!url || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    if (!failed) {
        const now = Date.now();
        if (now - (lastSuccessPing.get(name) ?? 0) < SUCCESS_PING_MIN_GAP_MS) return;
        lastSuccessPing.set(name, now);
    }
    try {
        fetch(failed ? `${url.replace(/\/+$/, '')}/fail` : url, { method: 'GET', signal: AbortSignal.timeout(5000) }).catch(() => {});
    } catch {
        /* ignore */
    }
}

/** Pings on success, pings /fail on error, and passes the result or error through unchanged. */
export function withHeartbeat<T>(name: HeartbeatName, run: Promise<T>): Promise<T> {
    const startedAt = new Date();
    running.set(name, (running.get(name) ?? 0) + 1);
    const done = (thrown: string | null) => {
        running.set(name, Math.max(0, (running.get(name) ?? 1) - 1));
        const error = thrown ?? problems.get(name) ?? null;
        problems.delete(name);
        pingHeartbeat(name, Boolean(error));
        onRun?.({ name, startedAt, finishedAt: new Date(), error });
    };
    return run.then(
        (value) => {
            done(null);
            return value;
        },
        (err) => {
            done(messageOf(err));
            throw err;
        }
    );
}
