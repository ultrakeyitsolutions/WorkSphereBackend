import { env } from '../../../config/env';
import { withHeartbeat } from '../../../utils/heartbeat';
import { AuditLog } from '../../audit-logs/audit-log.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 5000;
let timer: NodeJS.Timeout | null = null;

/** Daily: deletes audit log entries older than the time chosen on the settings page. Off at 0 days. */
export const AuditRetentionJob = {
    enabled: () => env.AUDIT_LOG_RETENTION_DAYS > 0,

    async tick(now = new Date()): Promise<number> {
        const days = env.AUDIT_LOG_RETENTION_DAYS;
        if (!(days > 0)) return 0;
        const before = new Date(+now - days * DAY);
        let deleted = 0;
        // In parts, so a first cleanup of years of entries does not hold up the database.
        for (;;) {
            const ids = await AuditLog.find({ createdAt: { $lt: before } }).select('_id').limit(BATCH).lean();
            if (!ids.length) break;
            deleted += (await AuditLog.deleteMany({ _id: { $in: ids.map((d) => d._id) } })).deletedCount || 0;
            if (ids.length < BATCH) break;
        }
        if (deleted) {
            await AuditLogService.log({
                action: AuditAction.AUDIT_LOG_TRIMMED, success: true,
                description: `${deleted} audit log entries older than ${days} days deleted`, metadata: { deleted, days, before },
            });
        }
        return deleted;
    },

    /** Always started: the number of days can change at any time. */
    start(intervalMs = DAY) {
        if (timer) return;
        const run = () => {
            if (this.enabled()) withHeartbeat('AUDIT_LOG_RETENTION', this.tick()).catch((e) => console.error('[AuditRetention] failed:', e?.message));
        };
        setTimeout(run, 10 * 60 * 1000).unref?.();
        timer = setInterval(run, intervalMs);
        timer.unref?.();
    },
};
