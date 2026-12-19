/**
 * Better Stack heartbeats for background jobs.
 *
 * Each job pings its heartbeat URL after a successful run, and `<url>/fail` when
 * the run throws. Better Stack alerts if pings stop (job dead / process down) or
 * a failure is reported. A job without BETTERSTACK_HEARTBEAT_<NAME> set is skipped.
 * Fire-and-forget with a 5 s timeout: never slows or breaks a job.
 */
export type HeartbeatName =
    | 'MEETING_REMINDERS'
    | 'STICKY_NOTE_REMINDERS'
    | 'ESCALATIONS'
    | 'SUBSCRIPTION_LIFECYCLE'
    | 'SCHEDULED_STOPS'
    | 'RECURRING_TASKS'
    | 'COMPANY_PURGE';

/** Success pings are sent at most once a minute per job (some jobs run every 15 s); failures always go out. */
const SUCCESS_PING_MIN_GAP_MS = 60 * 1000;
const lastSuccessPing = new Map<HeartbeatName, number>();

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
    return run.then(
        (value) => {
            pingHeartbeat(name);
            return value;
        },
        (err) => {
            pingHeartbeat(name, true);
            throw err;
        }
    );
}
