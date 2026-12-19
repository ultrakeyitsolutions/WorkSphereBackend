/**
 * Creates the next task for every recurring rule that is due.
 *
 * - Runs every SWEEP_MS. Several API instances can run it at once: each rule occurrence is
 *   claimed atomically (compare-and-set on nextOccurrence), so a task is created exactly once.
 * - Missed occurrences (server was down) produce ONE task, then the schedule jumps to the next
 *   future date, so a restart never floods a project with catch-up tasks.
 * - A rule stops when its end date / max occurrences is reached, its project is archived or
 *   deleted, or the company's plan no longer includes recurring tasks (paused, not deleted).
 */
import { RecurringRule } from './recurring-rule.model';
import { computeNextOccurrence } from './recurrence.util';
import { TaskService } from './task.service';
import { EntitlementService } from '../../services/entitlement.service';
import { withHeartbeat } from '../../utils/heartbeat';

const SWEEP_MS = 60 * 1000;
const BATCH = 100;

let timer: NodeJS.Timeout | null = null;
let running = false;

export class RecurringTaskScheduler {
    /** One sweep. Returns how many tasks were created. */
    static async processDue(now = new Date()): Promise<number> {
        if (running) return 0;
        running = true;
        try {
            await this.backfillMissingSchedules(now);

            const due = await RecurringRule.find({ isActive: true, nextOccurrence: { $ne: null, $lte: now } })
                .sort({ nextOccurrence: 1 })
                .limit(BATCH)
                .lean();

            const planCache = new Map<string, boolean>();
            let created = 0;
            for (const rule of due as any[]) {
                try {
                    if (await this.runRule(rule, now, planCache)) created++;
                } catch (err: any) {
                    console.error(`[RecurringTasks] rule ${rule._id} failed:`, err?.message);
                }
            }
            return created;
        } finally {
            running = false;
        }
    }

    private static async runRule(rule: any, now: Date, planCache: Map<string, boolean>): Promise<boolean> {
        const occurrenceAt = new Date(rule.nextOccurrence);

        const companyId = String(rule.companyId);
        if (!planCache.has(companyId)) {
            planCache.set(companyId, await EntitlementService.hasFeature(companyId, 'RECURRING_TASKS'));
        }
        const planAllows = planCache.get(companyId)!;

        // Count after this run (a skipped occurrence doesn't count towards maxOccurrences).
        const occurrenceCount = (rule.occurrenceCount ?? 0) + (planAllows ? 1 : 0);
        // Next date strictly in the future (skips anything missed while the server was down).
        const next = computeNextOccurrence({ ...rule, occurrenceCount }, new Date(Math.max(now.getTime(), occurrenceAt.getTime())));

        // Claim this occurrence. Only the instance that wins the update creates the task.
        const claim = await RecurringRule.updateOne(
            { _id: rule._id, isActive: true, nextOccurrence: rule.nextOccurrence },
            {
                $set: {
                    nextOccurrence: next ?? null,
                    isActive: !!next,
                    ...(planAllows ? { lastGeneratedAt: now } : {}),
                },
                ...(planAllows ? { $inc: { occurrenceCount: 1 } } : {}),
            }
        );
        if (claim.modifiedCount === 0) return false;

        // Plan no longer includes recurring tasks: skip this occurrence, keep the rule for later.
        if (!planAllows) return false;

        const task = await TaskService.createRecurringInstance(rule, occurrenceAt).catch(async (err) => {
            // Quota reached or similar: the occurrence is skipped, the schedule continues.
            console.warn(`[RecurringTasks] could not create task for rule ${rule._id}:`, err?.message);
            return undefined;
        });

        if (task === null) {
            // Project archived or deleted: stop the rule.
            await RecurringRule.updateOne({ _id: rule._id }, { $set: { isActive: false, nextOccurrence: null } });
            return false;
        }
        return !!task;
    }

    /** Rules created before the scheduler existed have no nextOccurrence: give them one (never in the past). */
    private static async backfillMissingSchedules(now: Date) {
        const rules = await RecurringRule.find({ isActive: true, $or: [{ nextOccurrence: null }, { nextOccurrence: { $exists: false } }] })
            .limit(BATCH)
            .lean();
        for (const rule of rules as any[]) {
            const count = Math.max(1, rule.occurrenceCount ?? 0);
            const from = new Date(Math.max(new Date(rule.startDateTime).getTime(), now.getTime()));
            const next = computeNextOccurrence({ ...rule, occurrenceCount: count }, from);
            await RecurringRule.updateOne(
                { _id: rule._id, $or: [{ nextOccurrence: null }, { nextOccurrence: { $exists: false } }] },
                { $set: { nextOccurrence: next ?? null, isActive: !!next, occurrenceCount: count } }
            );
        }
    }

    static start() {
        if (timer) return;
        const run = () => withHeartbeat('RECURRING_TASKS', this.processDue()).catch((err) => console.error('[RecurringTasks] sweep failed:', err?.message));
        timer = setInterval(run, SWEEP_MS);
        timer.unref?.();
        run();
    }

    static stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }
}
