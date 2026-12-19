import { Types } from 'mongoose';
import { Company } from './company.model';
import { Task } from '../../tasks/task.model';
import { Team } from '../../teams/team.model';
import { FileModel } from '../../files/file.model';
import { TaskAttachment } from '../../task-attachments/task-attachment.model';
import { AuditLog } from '../../audit-logs/audit-log.model';
import { EntitlementService } from '../../../services/entitlement.service';
import { AppError } from '../../../utils/AppError';
import { CompanyDataService } from './company-data.service';

const UNIT_BYTES: Record<string, number> = { GB: 1024 ** 3, MB: 1024 ** 2 };

/**
 * Extra company facts for the Super Admin company page that the basic
 * statistics endpoint doesn't cover: storage against the plan limit, teams,
 * task health and recent activity.
 */
export class CompanyOverviewService {
    static async getOverview(companyId: string) {
        if (!Types.ObjectId.isValid(companyId)) throw AppError.badRequest('Invalid company ID');
        const cId = new Types.ObjectId(companyId);
        const company: any = await Company.findById(cId).select('status deletedAt purgedAt').lean();
        if (!company) throw AppError.notFound('Company not found');

        const now = new Date();
        const [files, attachments, storageLimit, teams, teamTotal, taskAgg, overdue, activity] = await Promise.all([
            FileModel.aggregate([
                { $match: { companyId: cId, deletedAt: null } },
                { $group: { _id: null, bytes: { $sum: '$size' }, count: { $sum: 1 } } },
            ]),
            TaskAttachment.aggregate([
                { $match: { companyId: cId } },
                {
                    $group: {
                        _id: null,
                        bytes: { $sum: { $ifNull: ['$fileSize', { $ifNull: ['$size', 0] }] } },
                        count: { $sum: 1 },
                    },
                },
            ]),
            EntitlementService.getEntitlementDetails(companyId, 'STORAGE').catch(() => null),
            Team.find({ companyId: cId, isArchived: { $ne: true } })
                .select('name memberIds isActive')
                .sort({ createdAt: -1 })
                .limit(12)
                .lean(),
            Team.countDocuments({ companyId: cId, isArchived: { $ne: true } }),
            Task.aggregate([
                { $match: { companyId: cId, deletedAt: null, isArchived: { $ne: true } } },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        completed: { $sum: { $cond: [{ $or: ['$isCompleted', { $gte: ['$progress', 100] }] }, 1, 0] } },
                    },
                },
            ]),
            Task.countDocuments({
                companyId: cId,
                deletedAt: null,
                isArchived: { $ne: true },
                isCompleted: { $ne: true },
                progress: { $lt: 100 },
                dueDate: { $lt: now },
            }),
            AuditLog.find({ companyId: cId })
                .sort({ createdAt: -1 })
                .limit(15)
                .select('action description actorEmail success createdAt')
                .lean(),
        ]);

        const fileBytes = files[0]?.bytes || 0;
        const attachmentBytes = attachments[0]?.bytes || 0;
        const usedBytes = fileBytes + attachmentBytes;

        let limitBytes: number | null = null;
        let unlimited = false;
        let limitLabel: string | null = null;
        if (storageLimit?.enabled) {
            if (storageLimit.limitType === 'UNLIMITED') {
                unlimited = true;
                limitLabel = 'Unlimited';
            } else if (typeof storageLimit.value === 'number') {
                const unit = (storageLimit.unit || 'GB').toUpperCase();
                limitBytes = storageLimit.value * (UNIT_BYTES[unit] || UNIT_BYTES.GB);
                limitLabel = `${storageLimit.value} ${UNIT_BYTES[unit] ? unit : 'GB'}`;
            }
        }

        const tasks = taskAgg[0] || { total: 0, completed: 0 };
        const purgeAt = CompanyDataService.purgeDate(company);
        return {
            lifecycle: {
                deletedAt: company.deletedAt || null,
                purgedAt: company.purgedAt || null,
                purgeScheduledFor: purgeAt,
                purgeAfterDays: CompanyDataService.purgeAfterDays() || null,
            },
            storage: {
                usedBytes,
                fileBytes,
                attachmentBytes,
                fileCount: (files[0]?.count || 0) + (attachments[0]?.count || 0),
                limitBytes,
                limitLabel,
                unlimited,
                percentUsed: limitBytes ? Math.min(999, Math.round((usedBytes / limitBytes) * 1000) / 10) : null,
            },
            teams: {
                total: teamTotal,
                items: teams.map((t: any) => ({
                    id: String(t._id),
                    name: t.name,
                    members: Array.isArray(t.memberIds) ? t.memberIds.length : 0,
                    isActive: t.isActive !== false,
                })),
            },
            tasks: {
                total: tasks.total,
                completed: tasks.completed,
                open: Math.max(0, tasks.total - tasks.completed),
                overdue,
            },
            recentActivity: activity.map((a: any) => ({
                id: String(a._id),
                action: a.action,
                description: a.description || null,
                actor: a.actorEmail || null,
                success: a.success !== false,
                createdAt: a.createdAt,
            })),
        };
    }
}
