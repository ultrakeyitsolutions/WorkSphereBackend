import crypto from 'crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../../../config/env';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit.store';
import { AppError } from '../../../utils/AppError';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { BackupReport, IBackupReport } from './backup-report.model';

const HOUR = 60 * 60 * 1000;
/** A daily backup with a few hours to spare, and a restore test every quarter. */
const BACKUP_MAX_AGE_MS = 26 * HOUR;
const RESTORE_TEST_MAX_AGE_MS = 92 * 24 * HOUR;

const reportSchema = z
    .object({
        kind: z.enum(['BACKUP', 'RESTORE_TEST']),
        ok: z.boolean().default(true),
        at: z.string().datetime({ offset: true, message: 'Enter a valid date and time' }).optional(),
        sizeBytes: z.number().int().min(0).nullable().default(null),
        note: z.string().trim().max(500, 'Use at most 500 characters in the note').default(''),
    })
    .strict()
    .refine((v) => !v.at || +new Date(v.at) <= Date.now() + 5 * 60 * 1000, 'The time must not be in the future');

const view = (r: IBackupReport | null) => r && { ok: r.ok, at: r.at, sizeBytes: r.sizeBytes, note: r.note, source: r.source };

export async function backupStatus(now = Date.now()) {
    const last = (kind: 'BACKUP' | 'RESTORE_TEST', ok?: boolean) => BackupReport.findOne({ kind, ...(ok === undefined ? {} : { ok }) }).sort({ at: -1 }).lean();
    const [backup, goodBackup, test, goodTest, history] = await Promise.all([
        last('BACKUP'), last('BACKUP', true), last('RESTORE_TEST'), last('RESTORE_TEST', true),
        BackupReport.find({}).sort({ at: -1 }).limit(20).lean(),
    ]);
    const state = (latest: any, good: any, maxAge: number) =>
        !latest ? 'NONE' : !latest.ok ? 'FAILED' : now - +new Date(good.at) > maxAge ? 'OLD' : 'OK';
    return {
        backup: { state: state(backup, goodBackup, BACKUP_MAX_AGE_MS), last: view(backup), lastGood: view(goodBackup) },
        restoreTest: { state: state(test, goodTest, RESTORE_TEST_MAX_AGE_MS), last: view(test), lastGood: view(goodTest) },
        history: history.map((r) => ({ id: String(r._id), kind: r.kind, ...view(r) })),
        automaticReports: Boolean(env.BACKUP_REPORT_TOKEN),
    };
}

/** Mounted at /superadmin/backups. */
export const backupRoutes = Router();
backupRoutes.use(requireSuperAdmin);
backupRoutes.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Backup status', await backupStatus());
}));
backupRoutes.post('/', catchAsync(async (req: any, res) => {
    const input = parseBody(reportSchema, req.body);
    await BackupReport.create({ ...input, at: input.at ? new Date(input.at) : new Date(), source: 'MANUAL', createdBy: actorOf(req) } as any);
    AuditLogService.log({
        action: AuditAction.BACKUP_REPORTED, actorId: actorOf(req), success: true,
        description: `${input.kind === 'BACKUP' ? 'Backup' : 'Restore test'} entered by hand (${input.ok ? 'worked' : 'failed'})`, metadata: { ...input },
    }).catch(() => {});
    sendSuccess(res, 'Saved', await backupStatus(), 201);
}));

const reportLimiter = rateLimit({
    store: new RedisRateLimitStore('backup-report'), passOnStoreError: true, windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { success: false, message: 'Too many reports.' },
});
const sameToken = (a: string, b: string) => {
    const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
    return crypto.timingSafeEqual(digest(a), digest(b));
};

/** Mounted at /public/backup-reports. For the backup job; exists only while BACKUP_REPORT_TOKEN is set. */
export const backupReportRoutes = Router();
backupReportRoutes.post('/', reportLimiter, catchAsync(async (req, res) => {
    if (!env.BACKUP_REPORT_TOKEN) throw AppError.notFound('Not found');
    if (!sameToken(String(req.headers['x-backup-token'] ?? ''), env.BACKUP_REPORT_TOKEN)) throw AppError.unauthorized('The backup token is not correct.');
    const input = parseBody(reportSchema, req.body);
    await BackupReport.create({ ...input, at: input.at ? new Date(input.at) : new Date(), source: 'AUTOMATIC' } as any);
    sendSuccess(res, 'Report saved', null, 201);
}));
