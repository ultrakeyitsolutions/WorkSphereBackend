import { CompanyActorService } from '../access-control/actor.service';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { DeletionLog, DeletedEntityType } from './deletion-log.model';
import { Project } from '../companyadmin/projects/project.model';
import { Task } from '../tasks/task.model';
import { User } from '../users/user.model';
import { Role } from '../roles/role.model';
import { Company } from '../super-admin/companies/company.model';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import { NotificationEventBus } from '../notifications/notification.event-bus';

const ADMIN_ROLE_NAMES = ['COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'];
const ENTITY_LABEL: Record<DeletedEntityType, string> = { PROJECT: 'project', TASK: 'task', MEMBER: 'member' };

export const REASON_MIN = 3;
export const REASON_MAX = 500;

export const isCompanyAdminRole = (role?: string | null): boolean =>
    !!role && ADMIN_ROLE_NAMES.some((r) => r.toUpperCase() === role.toUpperCase());

/** Validates and normalises the reason a user gives for a delete. */
export function requireDeleteReason(raw: unknown): string {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (reason.length < REASON_MIN) throw AppError.badRequest('Please give a reason for deleting (at least 3 characters).');
    if (reason.length > REASON_MAX) throw AppError.badRequest(`Reason must be at most ${REASON_MAX} characters.`);
    return reason;
}

export interface DeleteActor {
    userId: string;
    role: string;
}

export class DeletionLogService {
    /** Company admins of a company: the owner plus active members holding an admin role. */
    static async companyAdminIds(companyId: string): Promise<string[]> {
        const cid = new Types.ObjectId(companyId);
        const [company, adminRoles, memberIds] = await Promise.all([
            Company.findById(cid).select('adminId').lean(),
            Role.find({ name: { $in: ADMIN_ROLE_NAMES.filter((r) => r !== 'SUPER_ADMIN') } }).select('_id').lean(),
            CompanyMember.find({ companyId: cid, status: 'ACTIVE' }).distinct('userId'),
        ]);
        const admins = await User.find({
            _id: { $in: memberIds },
            role: { $in: adminRoles.map((r) => r._id) },
            isActive: { $ne: false },
        }).distinct('_id');
        // An admin account of another company may be an ordinary member here (rule: company-role).
        const roles = await Promise.all(
            admins.map((id) => CompanyActorService.roleForId(String(id), companyId, 'COMPANY_ADMIN'))
        );
        const ids = new Set(admins.filter((_, i) => roles[i].allowed && isAdminRoleName(roles[i].role)).map(String));
        if ((company as any)?.adminId) ids.add(String((company as any).adminId));
        return [...ids];
    }

    /** Records a delete and tells the company admins (except the person who deleted). */
    static async record(params: {
        companyId: string;
        entityType: DeletedEntityType;
        entityId: string;
        entityName: string;
        projectId?: string | null;
        projectName?: string | null;
        actor: DeleteActor;
        reason: string;
    }) {
        const actorUser = await User.findById(params.actor.userId).select('name email').lean();
        const actorName = (actorUser as any)?.name || (actorUser as any)?.email || 'A user';

        const log = await DeletionLog.create({
            companyId: new Types.ObjectId(params.companyId),
            entityType: params.entityType,
            entityId: new Types.ObjectId(params.entityId),
            entityName: params.entityName,
            projectId: params.projectId ? new Types.ObjectId(params.projectId) : null,
            projectName: params.projectName ?? null,
            deletedById: new Types.ObjectId(params.actor.userId),
            deletedByName: actorName,
            deletedByRole: params.actor.role,
            reason: params.reason,
        });

        const recipients = (await this.companyAdminIds(params.companyId)).filter((id) => id !== params.actor.userId);
        if (recipients.length) {
            NotificationEventBus.getInstance().publish({
                companyId: params.companyId,
                type: 'ITEM_DELETED',
                actorId: params.actor.userId,
                recipientIds: recipients,
                entityId: params.entityId,
                entityType: params.entityType,
                projectId: params.projectId ?? undefined,
                eventId: `item_deleted_${String(log._id)}`,
                actionUrl: '/companyadmin/pages/settings?tab=deleted-items',
                metadata: {
                    itemType: ENTITY_LABEL[params.entityType],
                    itemName: params.entityName,
                    reason: params.reason,
                },
            });
        }
        return log;
    }

    static async list(companyId: string, query: { type?: string; page?: number; limit?: number }) {
        const page = Math.max(1, query.page || 1);
        const limit = Math.min(100, Math.max(1, query.limit || 20));
        const filter: Record<string, unknown> = { companyId: new Types.ObjectId(companyId) };
        if (query.type && ['PROJECT', 'TASK', 'MEMBER'].includes(query.type)) filter.entityType = query.type;

        const [items, total] = await Promise.all([
            DeletionLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            DeletionLog.countDocuments(filter),
        ]);
        return {
            items: items.map((l) => ({
                id: String(l._id),
                entityType: l.entityType,
                entityId: String(l.entityId),
                entityName: l.entityName,
                projectName: l.projectName ?? null,
                deletedBy: { id: String(l.deletedById), name: l.deletedByName, role: l.deletedByRole },
                reason: l.reason,
                deletedAt: l.createdAt,
                restoredAt: l.restoredAt ?? null,
                restoredByName: l.restoredByName ?? null,
                canRestore: l.entityType !== 'MEMBER' && !l.restoredAt,
            })),
            pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        };
    }

    /** Restores a soft-deleted project or task. Members are re-added by inviting them again. */
    static async restore(companyId: string, logId: string, actorUserId: string) {
        if (!Types.ObjectId.isValid(logId)) throw AppError.badRequest('Invalid id');
        const cid = new Types.ObjectId(companyId);
        const log = await DeletionLog.findOne({ _id: logId, companyId: cid });
        if (!log) throw AppError.notFound('Deletion record not found');
        if (log.restoredAt) throw AppError.badRequest('Already restored');
        if (log.entityType === 'MEMBER') throw AppError.badRequest('Removed members come back by inviting them again.');

        if (log.entityType === 'PROJECT') {
            const project = await Project.findOne({ _id: log.entityId, companyId: cid, deletedAt: { $ne: null } })
                .select('deletedAt')
                .lean();
            if (!project) throw AppError.notFound('Project is no longer deleted or does not exist');
            await Project.updateOne(
                { _id: log.entityId, companyId: cid },
                { $set: { deletedAt: null, deletedById: null, deleteReason: null, isActive: true } }
            );
            // Bring back the tasks that were hidden together with the project.
            await Task.updateMany(
                { companyId: cid, projectId: log.entityId, deletedAt: (project as any).deletedAt },
                { $set: { deletedAt: null, deletedById: null, deleteReason: null } }
            );
        } else {
            if (log.projectId && !(await Project.exists({ _id: log.projectId, companyId: cid }))) {
                throw AppError.badRequest(`Restore the project "${log.projectName ?? ''}" first.`);
            }
            const res = await Task.updateOne(
                { _id: log.entityId, companyId: cid, deletedAt: { $ne: null } },
                { $set: { deletedAt: null, deletedById: null, deleteReason: null, isArchived: false, isActive: true } }
            );
            if (!res.matchedCount) throw AppError.notFound('Task is no longer deleted or does not exist');
        }

        const actor = await User.findById(actorUserId).select('name email').lean();
        log.restoredAt = new Date();
        log.restoredById = new Types.ObjectId(actorUserId);
        log.restoredByName = (actor as any)?.name || (actor as any)?.email || 'Admin';
        await log.save();
        return { id: String(log._id), restoredAt: log.restoredAt };
    }
}
