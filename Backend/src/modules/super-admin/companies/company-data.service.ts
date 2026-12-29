import mongoose, { Types } from 'mongoose';
import { env } from '../../../config/env';
import { Company } from './company.model';
import { User } from '../../users/user.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AppError } from '../../../utils/AppError';
import { buildZip } from '../../../utils/zip-writer';
import { withHeartbeat } from '../../../utils/heartbeat';

/** Never exported: credentials, secrets and one-time codes. */
const SENSITIVE = /password|secret|token|otp|signature|recoverycode|mfa|apikey|privatekey|hash$/i;
/** Kept after a purge for the legal/audit record. */
const KEEP_ON_PURGE = new Set([
    'Company',
    'AuditLog',
    'PlatformAnnouncement',
    'ServerErrorLog',
    // Financial history is kept for accounting.
    'Subscription',
    'SubscriptionEvent',
    'Payment',
    'PaymentAttempt',
]);
const MAX_ROWS = 100_000;

const csvCell = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    let s: string;
    if (v instanceof Date) s = v.toISOString();
    else if (v instanceof Types.ObjectId) s = String(v);
    else if (typeof v === 'object') s = JSON.stringify(v, (_k, val) => (val instanceof Types.ObjectId ? String(val) : val));
    else s = String(v);
    // Stop spreadsheet formula injection, then quote.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: Record<string, unknown>[]): string {
    const cols: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k) && !SENSITIVE.test(k) && k !== '__v') cols.push(k);
    const lines = [cols.join(',')];
    for (const r of rows) lines.push(cols.map((c) => csvCell(r[c])).join(','));
    return '﻿' + lines.join('\r\n'); // BOM so Excel reads UTF-8
}

/** The platform team's own remarks, and connections that hold secrets: not part of a company's export. */
const INTERNAL_ONLY = new Set(['FeatureOverride', 'ApiKey', 'WebhookEndpoint', 'WebhookDelivery', 'SsoConnection', 'SsoDomain', 'SsoLogin']);
export const withoutInternalNotes = (modelName: string, rows: any[]): any[] =>
    modelName === 'SupportTicket' ? rows.map((t) => ({ ...t, messages: (t.messages || []).filter((m: any) => !m.internal) })) : rows;

/** Every registered model that stores a companyId (i.e. holds tenant data). */
function tenantModels() {
    return mongoose
        .modelNames()
        .map((n) => mongoose.model(n))
        .filter((m) => !!m.schema.path('companyId'));
}

export class CompanyDataService {
    /** ZIP with one CSV per data type plus the company profile, for download before delete. */
    static async exportCompany(companyId: string, actorUserId: string): Promise<{ filename: string; zip: Buffer }> {
        if (!Types.ObjectId.isValid(companyId)) throw AppError.badRequest('Invalid company ID');
        const cId = new Types.ObjectId(companyId);
        const company: any = await Company.findById(cId).lean();
        if (!company) throw AppError.notFound('Company not found');

        const files: { name: string; data: string }[] = [];
        const manifest: { collection: string; rows: number; truncated: boolean }[] = [];

        for (const model of tenantModels()) {
            if (model.modelName === 'Company' || INTERNAL_ONLY.has(model.modelName)) continue;
            // Read deleted rows too: the export should be complete.
            const rows = await model
                .find({ companyId: cId } as any, null, { withDeleted: true } as any)
                .limit(MAX_ROWS + 1)
                .lean();
            if (!rows.length) continue;
            const truncated = rows.length > MAX_ROWS;
            const list = withoutInternalNotes(model.modelName, truncated ? rows.slice(0, MAX_ROWS) : rows) as Record<string, unknown>[];
            files.push({ name: `${model.modelName}.csv`, data: toCsv(list) });
            manifest.push({ collection: model.modelName, rows: list.length, truncated });
        }

        const safeCompany = Object.fromEntries(Object.entries(company).filter(([k]) => !SENSITIVE.test(k)));
        files.unshift({ name: 'company.json', data: JSON.stringify(safeCompany, null, 2) });
        files.unshift({
            name: 'README.txt',
            data:
                `WorkSphere data export\r\nCompany: ${company.name}\r\nExported: ${new Date().toISOString()}\r\n\r\n` +
                manifest.map((m) => `${m.collection}.csv  ${m.rows} rows${m.truncated ? ' (first 100,000 only)' : ''}`).join('\r\n') +
                `\r\n\r\nPasswords, tokens and other secrets are left out. Uploaded files themselves are not included.\r\n`,
        });

        await AuditLogService.log({
            action: AuditAction.COMPANY_DATA_EXPORTED,
            actorId: actorUserId,
            companyId,
            companyName: company.name,
            success: true,
            description: `Data export downloaded for "${company.name}" (${manifest.length} collections)`,
        });

        const slug = String(company.slug || company.name || 'company').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const stamp = new Date().toISOString().slice(0, 10);
        return { filename: `${slug || 'company'}-export-${stamp}.zip`, zip: buildZip(files) };
    }

    /** Days after deletion before data is erased. 0 (default) = never purge automatically. */
    static purgeAfterDays() {
        return env.COMPANY_PURGE_AFTER_DAYS;
    }

    /** When this deleted company's data will be erased, or null if purge is off / not deleted. */
    static purgeDate(company: { status?: string; deletedAt?: Date | null; purgedAt?: Date | null }) {
        const days = this.purgeAfterDays();
        if (!days || company.status !== 'DELETED' || !company.deletedAt || company.purgedAt) return null;
        return new Date(new Date(company.deletedAt).getTime() + days * 24 * 60 * 60 * 1000);
    }

    /**
     * Permanently erase a deleted company's data. Users who also belong to
     * another company keep their account (moved to that company); everyone
     * else is removed. The company record and audit logs are kept, marked purged.
     */
    static async purgeCompany(companyId: string) {
        const cId = new Types.ObjectId(companyId);
        const company: any = await Company.findById(cId).lean();
        if (!company || company.status !== 'DELETED') throw AppError.badRequest('Only deleted companies can be purged.');

        const removed: Record<string, number> = {};

        // Users first, while memberships still exist to tell who belongs elsewhere.
        const users = await User.find({ companyId: cId }).select('_id').lean();
        let usersDeleted = 0;
        for (const u of users as any[]) {
            const other = await CompanyMember.findOne({ userId: u._id, companyId: { $ne: cId }, status: 'ACTIVE' }).select('companyId').lean();
            if (other) await User.updateOne({ _id: u._id }, { $set: { companyId: (other as any).companyId } });
            else {
                await User.deleteOne({ _id: u._id });
                usersDeleted++;
            }
        }
        removed.User = usersDeleted;

        for (const model of tenantModels()) {
            if (KEEP_ON_PURGE.has(model.modelName) || model.modelName === 'User') continue;
            const res = await model.deleteMany({ companyId: cId } as any);
            if (res.deletedCount) removed[model.modelName] = res.deletedCount;
        }

        await Company.updateOne({ _id: cId }, { $set: { purgedAt: new Date() } });
        await AuditLogService.log({
            action: AuditAction.COMPANY_DELETED,
            companyId,
            companyName: company.name,
            success: true,
            description: `Company data purged automatically after ${this.purgeAfterDays()} days`,
            metadata: { purged: true, removed },
        });
        return removed;
    }
}

let timer: NodeJS.Timeout | null = null;

/** Daily: purge companies deleted more than COMPANY_PURGE_AFTER_DAYS ago. Off at 0 days. */
export const CompanyPurgeJob = {
    async tick(now = new Date()) {
        const days = CompanyDataService.purgeAfterDays();
        if (!days) return 0;
        const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
        const due = await Company.find({ status: 'DELETED', deletedAt: { $lte: cutoff }, purgedAt: null }).select('_id name').limit(5).lean();
        let n = 0;
        for (const c of due as any[]) {
            try {
                await CompanyDataService.purgeCompany(String(c._id));
                n++;
            } catch (err) {
                console.error(`[CompanyPurge] failed for ${c._id}:`, (err as Error)?.message);
            }
        }
        return n;
    },
    start(intervalMs = 24 * 60 * 60 * 1000) {
        if (timer) return;
        // Always started: the number of days can change at any time.
        const run = () => {
            if (CompanyDataService.purgeAfterDays()) withHeartbeat('COMPANY_PURGE', this.tick()).catch((e) => console.error('[CompanyPurge] tick failed:', e));
        };
        setTimeout(run, 5 * 60 * 1000).unref?.();
        timer = setInterval(run, intervalMs);
        timer.unref?.();
    },
};
