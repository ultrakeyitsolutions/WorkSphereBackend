/**
 * Approval scheduler (ORG 9F). Runs on the background-job leader, every SWEEP_MS:
 *   1. expire      open requests past expiresAt → EXPIRED (never approved)
 *   2. recover     APPROVED but never executed → executed (claim: once); EXECUTING for too long
 *                  → NEEDS_REVIEW (never re-run blindly)
 *   3. reassign    pending stages re-resolved (positions, delegations, people who left)
 *   4. overdue     noted once; escalated when the workflow says so
 *   5. remind      approvers of pending stages, per the workflow's reminder settings
 *
 * Every change is a conditional update (status + version, or a claimed counter), notifications
 * carry idempotency keys: safe across workers, restarts and missed runs. Companies where rule
 * organization-approvals is not enforced are skipped (nothing changes, nobody is notified).
 */
import { logger } from '../../../config/logger';
import { jobStartupDelayMs } from '../../../utils/background';
import { withHeartbeat } from '../../../utils/heartbeat';
import { ApprovalRequestService } from './approval-request.service';

const SWEEP_MS = 5 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;
let running = false;

export class ApprovalScheduler {
    static async sweep(): Promise<{ expired: number; recovered: number; reassigned: number; overdue: number; reminded: number }> {
        const empty = { expired: 0, recovered: 0, reassigned: 0, overdue: 0, reminded: 0 };
        if (running) return empty;
        running = true;
        try {
            const expired = await ApprovalRequestService.expireDue();
            const recovered = await ApprovalRequestService.recoverExecution();
            const reassigned = await ApprovalRequestService.refreshApprovers();
            const overdue = await ApprovalRequestService.overdueDue();
            const reminded = await ApprovalRequestService.remindDue();
            return { expired, recovered, reassigned, overdue, reminded };
        } finally {
            running = false;
        }
    }

    static start() {
        if (timer) return;
        const run = () => withHeartbeat('APPROVALS', this.sweep()).catch((error: any) => logger.warn({ errorName: error?.name, message: error?.message }, '[Approvals] sweep failed'));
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

export default ApprovalScheduler;
