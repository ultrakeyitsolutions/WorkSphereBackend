/**
 * Delegation scheduler (ORG 8E). Runs on the background-job leader (utils/job-leader.ts), every
 * SWEEP_MS:
 *   1. expire     SCHEDULED / ACTIVE / SUSPENDED past their end → EXPIRED
 *   2. activate   SCHEDULED whose start has come → ACTIVE (validated again; invalid → SUSPENDED)
 *   3. revalidate ACTIVE delegations, oldest check first → SUSPENDED when no longer valid
 *   4. notify     "ending soon" once per delegation
 *
 * Safe across workers and restarts: every change is a conditional update on status and version,
 * notifications are claimed flags with idempotency keys, and sweeps select by time, so missed
 * runs (server down) are caught up on the next sweep without duplicates. Authorization never
 * waits for this job: the time window is checked on every decision (OrgPermissionEngine).
 */
import { logger } from '../../../config/logger';
import { jobStartupDelayMs } from '../../../utils/background';
import { withHeartbeat } from '../../../utils/heartbeat';
import { DelegationService } from './delegation.service';

const SWEEP_MS = 60 * 1000;
let timer: NodeJS.Timeout | null = null;
let running = false;

export class DelegationScheduler {
    static async sweep(now = new Date()): Promise<{ expired: number; activated: number; suspended: number; notified: number }> {
        if (running) return { expired: 0, activated: 0, suspended: 0, notified: 0 };
        running = true;
        try {
            const expired = await DelegationService.expireDue(now);
            const activated = await DelegationService.activateDue(now);
            const suspended = await DelegationService.revalidateActive(now);
            const notified = await DelegationService.notifyExpiring(now);
            return { expired, activated, suspended, notified };
        } finally {
            running = false;
        }
    }

    static start() {
        if (timer) return;
        const run = () => withHeartbeat('DELEGATIONS', this.sweep()).catch((error: any) => logger.warn({ errorName: error?.name, message: error?.message }, '[Delegations] sweep failed'));
        const first = setTimeout(() => {
            run();
            timer = setInterval(run, SWEEP_MS);
            timer.unref?.();
        }, jobStartupDelayMs());
        first.unref?.();
    }

    static stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }
}

export default DelegationScheduler;
