import { Types } from 'mongoose';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { CompanyRole } from '../../companyadmin/invitations/roles/company-role.model';
import { Designation } from '../../companyadmin/invitations/designation/designation.model';
import { TenantMembership } from '../white-label/tenant-membership.model';
import { Team } from '../../teams/team.model';
import { Task } from '../../tasks/task.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../../companyadmin/projects/project.model';
import { SessionService } from '../../auth/session/session.service';
import { getSocketServer } from '../../../sockets/socket-server';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AppError } from '../../../utils/AppError';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';

const ADMIN_ROLES = ['SUPER_ADMIN', 'COMPANY_ADMIN', 'Admin'];

/**
 * Move a user from their current company to another one (Super Admin).
 * In the old company they leave every team and project and their open tasks
 * are unassigned; their history (time logs, finished tasks) stays. In the new
 * company they become an active member with the role and designation chosen.
 * All sessions end so the next sign-in lands in the new company.
 */
export class UserTransferService {
    /** Roles and designations to choose from in the target company. */
    static async targetOptions(companyId: string) {
        if (!Types.ObjectId.isValid(companyId)) throw AppError.badRequest('Invalid company ID');
        const cId = new Types.ObjectId(companyId);
        const [roles, designations] = await Promise.all([
            CompanyRole.find({ companyId: cId, isActive: { $ne: false } }).select('name').sort({ name: 1 }).lean(),
            Designation.find({ companyId: cId, isActive: { $ne: false } }).select('name').sort({ name: 1 }).lean(),
        ]);
        return {
            roles: roles.map((r: any) => ({ id: String(r._id), name: r.name })),
            designations: designations.map((d: any) => ({ id: String(d._id), name: d.name })),
        };
    }

    static async moveUser(
        userId: string,
        actorUserId: string,
        input: { targetCompanyId: string; companyRoleId: string; designationId: string; memberType?: string; reason: string }
    ) {
        for (const [label, id] of [
            ['user', userId],
            ['company', input.targetCompanyId],
            ['role', input.companyRoleId],
            ['designation', input.designationId],
        ]) {
            if (!Types.ObjectId.isValid(id)) throw AppError.badRequest(`Invalid ${label} ID`);
        }
        const reason = (input.reason || '').trim();
        if (reason.length < 5) throw AppError.badRequest('Give a reason (at least 5 characters).');
        const memberType = ['EMPLOYEE', 'MANAGER', 'CLIENT'].includes(String(input.memberType)) ? String(input.memberType) : 'EMPLOYEE';

        const uId = new Types.ObjectId(userId);
        const toId = new Types.ObjectId(input.targetCompanyId);

        const user: any = await User.findById(uId).populate('role');
        if (!user) throw AppError.notFound('User not found');
        const globalRole = user.role?.name || '';
        if (ADMIN_ROLES.includes(globalRole)) {
            throw AppError.forbidden('Admins can’t be moved. Change their role first, or invite them to the other company.');
        }
        const fromId = user.companyId ? new Types.ObjectId(String(user.companyId)) : null;
        if (fromId && fromId.equals(toId)) throw AppError.badRequest('The user is already in that company.');

        const [fromCompany, toCompany, role, designation] = await Promise.all([
            fromId ? Company.findById(fromId).select('name adminId').lean() : null,
            Company.findById(toId).select('name status tenantId').lean(),
            CompanyRole.findOne({ _id: input.companyRoleId, companyId: toId }).select('name').lean(),
            Designation.findOne({ _id: input.designationId, companyId: toId }).select('name').lean(),
        ]);
        if (!toCompany || (toCompany as any).status !== 'ACTIVE') throw AppError.badRequest('The target company must exist and be active.');
        if (!role) throw AppError.badRequest('That role doesn’t belong to the target company.');
        if (!designation) throw AppError.badRequest('That designation doesn’t belong to the target company.');
        if (fromCompany && String((fromCompany as any).adminId) === userId) {
            throw AppError.forbidden('This user owns their company. Transfer ownership before moving them.');
        }

        // 1. Join the new company first, so a failure later never leaves them nowhere.
        const priorMembership: any = await CompanyMember.findOne({ companyId: toId, userId: uId }, 'status', { lean: true });
        await CompanyMember.updateOne(
            { companyId: toId, userId: uId },
            {
                $set: { roleId: role._id, designationId: designation._id, memberType, status: 'ACTIVE' },
                // PR 9: a new membership starts with company-specific permissions, nothing overridden.
                $setOnInsert: { joinedAt: new Date(), ...MembershipPermissionService.newMembershipFields() },
            },
            { upsert: true }
        );
        // PR 9: the target becomes the home company. Account-level grants were set for the old one,
        // so this membership is pinned to what applied there (coming back: grants dropped).
        if (priorMembership) {
            if (String(priorMembership.status ?? 'ACTIVE') !== 'ACTIVE') await MembershipPermissionService.onRejoin(String(toId), userId);
            else await MembershipPermissionService.beforeHomeChange(String(toId), userId);
        }
        const tenantId = (toCompany as any).tenantId || String(toId);
        await TenantMembership.updateOne(
            { companyId: toId, userId: uId },
            { $set: { tenantId, role: globalRole || 'EMPLOYEE', status: 'ACTIVE' }, $setOnInsert: { joinedAt: new Date() } },
            { upsert: true }
        ).catch(() => {
            /* tenant membership is optional for legacy companies */
        });

        await User.updateOne({ _id: uId }, { $set: { companyId: toId } });

        // 2. Leave the old company: teams, projects, open tasks, membership.
        const affected: Record<string, number> = {};
        if (fromId) {
            const teams = await Team.updateMany(
                { companyId: fromId, $or: [{ memberIds: uId }, { managerIds: uId }] },
                { $pull: { memberIds: uId, managerIds: uId } }
            );
            await Team.updateMany({ companyId: fromId, leadId: uId }, { $set: { leadId: null } });
            const projectIds = await Project.find({ companyId: fromId }).distinct('_id');
            const projects = await ProjectTeamMember.deleteMany({ userId: uId, projectId: { $in: projectIds } });
            await ProjectInCharge.deleteMany({ userId: uId, projectId: { $in: projectIds } });
            const tasks = await Task.updateMany(
                { companyId: fromId, assignedToId: uId, completedDate: null, isArchived: { $ne: true } },
                { $unset: { assignedToId: 1 } }
            );
            await CompanyMember.updateOne({ companyId: fromId, userId: uId }, { $set: { status: 'INACTIVE', leftAt: new Date() } });
            await TenantMembership.updateOne({ companyId: fromId, userId: uId }, { $set: { status: 'INACTIVE' } }).catch(() => {});
            affected.teamsLeft = teams.modifiedCount ?? 0;
            affected.projectsLeft = projects.deletedCount ?? 0;
            affected.openTasksUnassigned = tasks.modifiedCount ?? 0;
        }

        // 3. Fresh sign-in in the new company.
        const revoked = await SessionService.revokeAllUserSessions(userId);
        getSocketServer()?.in(`user:${userId}`).disconnectSockets(true);

        const description =
            `Moved ${user.email} from ${(fromCompany as any)?.name || 'no company'} to ${(toCompany as any).name} ` +
            `as ${role.name} / ${designation.name}. Reason: ${reason}`;
        for (const companyId of [fromId ? String(fromId) : null, String(toId)]) {
            if (!companyId) continue;
            await AuditLogService.log({
                action: AuditAction.USER_MOVED_COMPANY,
                actorId: actorUserId,
                targetUserId: userId,
                targetEmail: user.email,
                companyId,
                success: true,
                description,
                metadata: { fromCompanyId: fromId ? String(fromId) : null, toCompanyId: String(toId), reason, ...affected },
            });
        }

        return {
            fromCompany: fromCompany ? { id: String(fromId), name: (fromCompany as any).name } : null,
            toCompany: { id: String(toId), name: (toCompany as any).name },
            role: role.name,
            designation: designation.name,
            revokedSessions: revoked,
            ...affected,
        };
    }
}
