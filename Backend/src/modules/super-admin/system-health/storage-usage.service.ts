import { FileModel } from '../../files/file.model';
import { TaskAttachment } from '../../task-attachments/task-attachment.model';
import { Company } from '../companies/company.model';
import { EntitlementService } from '../../../services/entitlement.service';

const UNIT_BYTES: Record<string, number> = { GB: 1024 ** 3, MB: 1024 ** 2 };

/** Storage used by each company (Files + task attachments), biggest first, against its plan limit. */
export async function storageByCompany(limit = 25) {
    const [files, attachments] = await Promise.all([
        FileModel.aggregate([
            { $match: { deletedAt: null } },
            { $group: { _id: '$companyId', bytes: { $sum: '$size' }, count: { $sum: 1 } } },
        ]),
        TaskAttachment.aggregate([
            { $group: { _id: '$companyId', bytes: { $sum: { $ifNull: ['$fileSize', { $ifNull: ['$size', 0] }] } }, count: { $sum: 1 } } },
        ]),
    ]);

    const byCompany = new Map<string, { bytes: number; count: number }>();
    for (const row of [...files, ...attachments]) {
        if (!row._id) continue;
        const key = String(row._id);
        const cur = byCompany.get(key) || { bytes: 0, count: 0 };
        cur.bytes += row.bytes || 0;
        cur.count += row.count || 0;
        byCompany.set(key, cur);
    }

    const totalBytes = [...byCompany.values()].reduce((s, v) => s + v.bytes, 0);
    const top = [...byCompany.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, Math.min(100, limit));
    const companies = await Company.find({ _id: { $in: top.map(([id]) => id) } }).select('name status').lean();

    const items = await Promise.all(
        top.map(async ([companyId, usage]) => {
            const company: any = companies.find((c: any) => String(c._id) === companyId);
            const ent = await EntitlementService.getEntitlementDetails(companyId, 'STORAGE').catch(() => null);
            let limitBytes: number | null = null;
            if (ent?.enabled && ent.limitType === 'LIMITED' && typeof ent.value === 'number') {
                limitBytes = ent.value * (UNIT_BYTES[(ent.unit || 'GB').toUpperCase()] || UNIT_BYTES.GB);
            }
            return {
                companyId,
                name: company?.name || 'Unknown company',
                status: company?.status || null,
                usedBytes: usage.bytes,
                fileCount: usage.count,
                limitBytes,
                unlimited: !!(ent?.enabled && ent.limitType === 'UNLIMITED'),
                percentUsed: limitBytes ? Math.round((usage.bytes / limitBytes) * 1000) / 10 : null,
            };
        })
    );

    return { totalBytes, companiesWithFiles: byCompany.size, items };
}
