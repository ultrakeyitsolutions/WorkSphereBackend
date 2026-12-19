/**
 * Run non-critical work (notification emails, etc.) after the response is sent,
 * so a slow SMTP server does not hold up the API request. Errors are logged,
 * never thrown. Not durable: work in flight is lost if the process stops —
 * use only where the response does not depend on the result.
 */
export function runInBackground(label: string, task: () => Promise<unknown>): void {
    setImmediate(() => {
        Promise.resolve()
            .then(task)
            .catch((err) => {
                console.error(`[Background] ${label} failed:`, err?.message || err);
            });
    });
}

/**
 * Delay before background jobs run their first tick (JOB_STARTUP_DELAY_MS,
 * default 30 s). Running every job at the instant of boot made them compete
 * with the first user requests for database connections.
 */
export function jobStartupDelayMs(): number {
    const v = Number(process.env.JOB_STARTUP_DELAY_MS);
    return Number.isFinite(v) && v >= 0 ? v : 30_000;
}

