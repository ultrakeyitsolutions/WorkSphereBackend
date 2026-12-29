import mongoose, { Types, ClientSession } from 'mongoose';
import { Company } from '../../super-admin/companies/company.model';
import CompanyMember from '../invitations/company-member.model';
import { User } from '../../users/user.model';
import { Invitation } from '../invitations/invitation.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../projects/project.model';
import { Task } from '../../tasks/task.model';
import { Team } from '../../teams/team.model';
import { DeletionLogService, requireDeleteReason } from '../../deletion-log/deletion-log.service';
import { Attendance } from '../../attendance/attendance.model';
import { LeaveRequest } from '../../attendance/leave.model';
import { SessionService } from '../../auth/session/session.service';
import { getSocketServer } from '../../../sockets/socket-server';
import { getRedisClient } from '../../../config/redis';
import { AppError } from '../../../utils/AppError';
import { v2 as cloudinary } from 'cloudinary';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';

/**
 * Member deletion.
 *
 * MEMBER_ONLY ("Remove from company")
 *   - Unlinks the member from THIS company (membership row deleted).
 *   - Projects, tasks, attendance and leave history are preserved.
 *   - Their pending/accepted invitations to this company are REVOKED, so they
 *     disappear from the invitation list and old links stop working.
 *   - The global user account is only deactivated when they belong to no other
 *     company (users can be members of several companies).
 *   - The email can be invited again later; accepting reactivates the account.
 *
 * ENTIRE_RECORD ("Delete permanently")
 *   - Everything above, plus company-scoped data owned by the member is deleted:
 *     projects they exclusively own (and those projects' tasks), their
 *     attendance and leave records in this company.
 *   - If they belong to no other company, the global account is anonymised
 *     (email freed, name/password cleared) and their uploaded files are removed.
 *
 * Safety: an admin can never delete themselves or the company owner.
 */

export type DeletionMode = 'MEMBER_ONLY' | 'ENTIRE_RECORD';

export interface MemberDetails {
    companyMember: any;
    user: any;
    company: any;
}

const REMOVED_FROM_COMPANY = 'REMOVED_FROM_COMPANY';
const PURGED_BY_COMPANY_ADMIN = 'PURGED_BY_COMPANY_ADMIN';

// ─── Lookups ─────────────────────────────────────────────────────────────────

async function resolveMemberDetails(
    companyId: Types.ObjectId,
    memberId: Types.ObjectId,
    session?: ClientSession
): Promise<MemberDetails> {
    const companyMember = await CompanyMember.findOne({ _id: memberId, companyId })
        .session(session ?? null)
        .lean();
    if (!companyMember) throw AppError.notFound('Member not found');

    const [user, company] = await Promise.all([
        User.findById(companyMember.userId)
            .select('name email status isActive accountStatus companyId')
            .session(session ?? null)
            .lean(),
        Company.findById(companyId).select('name status isActive adminId').session(session ?? null).lean(),
    ]);

    if (!user) throw AppError.notFound('User account for this member was not found');
    if (!company) throw AppError.notFound('Company not found');

    return { companyMember, user, company };
}

/**
 * Projects in this company created by the user, split by whether anyone else
 * is attached to them. Only `exclusivelyOwned` projects are deleted on purge.
 * (Project.createdById references the User, not the CompanyMember row.)
 */
async function identifyMemberProjects(companyId: Types.ObjectId, userId: Types.ObjectId) {
    const createdByProjects = await Project.find({ companyId, createdById: userId, deletedAt: null })
        .select('_id name')
        .lean();

    const exclusivelyOwned: any[] = [];
    const shared: any[] = [];
    if (createdByProjects.length === 0) return { exclusivelyOwned, shared };

    const projectIds = createdByProjects.map((p) => p._id);
    const [inCharges, teamMembers] = await Promise.all([
        ProjectInCharge.find({ projectId: { $in: projectIds } }).select('projectId userId').lean(),
        ProjectTeamMember.find({ projectId: { $in: projectIds } }).select('projectId userId').lean(),
    ]);

    const othersByProject = new Set<string>();
    for (const row of [...inCharges, ...teamMembers] as any[]) {
        if (String(row.userId) !== String(userId)) othersByProject.add(String(row.projectId));
    }

    for (const project of createdByProjects) {
        if (othersByProject.has(String(project._id))) shared.push(project);
        else exclusivelyOwned.push(project);
    }
    return { exclusivelyOwned, shared };
}

async function countTasksCreatedBy(companyId: Types.ObjectId, userId: Types.ObjectId) {
    return Task.countDocuments({ companyId, createdBy: userId });
}

async function findUserCloudinaryAssets(userId: Types.ObjectId) {
    const assets = await cloudinary.search
        .expression(`user_id:${userId.toString()}`)
        .max_results(500)
        .execute();
    return (assets.resources || []) as Array<{ public_id: string; resource_type: string }>;
}

async function clearUserCaches(companyId: Types.ObjectId, userId: Types.ObjectId) {
    try {
        const redis = getRedisClient();
        if (redis) {
            await redis.del(
                `session:${userId}`,
                `user:${userId}`,
                `worksphere:cache:member:${String(companyId)}:${String(userId)}`,
                `worksphere:cache:module_access:${String(companyId)}:${String(userId)}`
            );
        }
    } catch {
        /* cache cleanup is best-effort */
    }
}

// ─── Service ────────────────────────────────────────────────────────────────

export class MemberDeletionService {

    static async resolveMemberDetails(companyId: Types.ObjectId, memberId: Types.ObjectId): Promise<MemberDetails> {
        return resolveMemberDetails(companyId, memberId);
    }

    /**
     * Preview of what each deletion mode will do — shown in the delete dialog
     * before the admin confirms.
     */
    static async getDeletionPlan(companyId: Types.ObjectId, memberId: Types.ObjectId, initiatedBy?: Types.ObjectId) {
        const { companyMember, user, company } = await resolveMemberDetails(companyId, memberId);
        const userId = new Types.ObjectId(String(user._id));

        const [{ exclusivelyOwned, shared }, tasksCreated, attendanceRecords, leaveRecords, otherMemberships] =
            await Promise.all([
                identifyMemberProjects(companyId, userId),
                countTasksCreatedBy(companyId, userId),
                Attendance.countDocuments({ companyId, employeeId: userId }),
                LeaveRequest.countDocuments({ companyId, employeeId: userId }),
                CompanyMember.countDocuments({ userId, companyId: { $ne: companyId } }),
            ]);

        const blockedReason = MemberDeletionService.getBlockedReason(company, user, initiatedBy);

        return {
            memberId: String(companyMember._id),
            memberName: user.name,
            memberEmail: user.email,
            companyName: company.name,
            canDelete: !blockedReason,
            blockedReason,
            belongsToOtherCompanies: otherMemberships > 0,
            counts: {
                projectsExclusivelyOwned: exclusivelyOwned.length,
                projectsShared: shared.length,
                tasksCreated,
                attendanceRecords,
                leaveRecords,
            },
        };
    }

    private static getBlockedReason(company: any, user: any, initiatedBy?: Types.ObjectId): string | null {
        if (initiatedBy && String(user._id) === String(initiatedBy)) {
            return 'You cannot delete your own account from the members list.';
        }
        if (company?.adminId && String(company.adminId) === String(user._id)) {
            return 'The company owner cannot be deleted.';
        }
        return null;
    }

    static async deleteMember(
        companyId: Types.ObjectId,
        memberId: Types.ObjectId,
        deletionMode: DeletionMode,
        initiatedBy: Types.ObjectId,
        rawReason: unknown,
        initiatorRole: string,
        confirmation?: boolean
    ) {
        if (deletionMode === 'ENTIRE_RECORD' && !confirmation) {
            throw AppError.badRequest('Confirmation required for entire record deletion');
        }
        const reason = requireDeleteReason(rawReason);

        const session = await mongoose.startSession();
        let result: any;
        let purgeAssetsForUser: Types.ObjectId | null = null;
        let userId: Types.ObjectId;
        let memberName = '';
        let softDeletedProjects: { _id: Types.ObjectId; name: string }[] = [];

        try {
            session.startTransaction();

            const { companyMember, user, company } = await resolveMemberDetails(companyId, memberId, session);
            const blockedReason = MemberDeletionService.getBlockedReason(company, user, initiatedBy);
            if (blockedReason) throw AppError.forbidden(blockedReason);

            userId = new Types.ObjectId(String(user._id));
            memberName = user.name;

            const otherMemberships = await CompanyMember.find({ userId, companyId: { $ne: companyId } })
                .select('companyId')
                .session(session)
                .lean();

            // ── Common to both modes: unlink + revoke invitations ─────────────
            await CompanyMember.deleteOne({ _id: companyMember._id }, { session });

            const revoked = await Invitation.updateMany(
                {
                    companyId,
                    status: { $in: ['PENDING', 'ACCEPTED'] },
                    $or: [{ acceptedUserId: userId }, ...(user.email ? [{ email: String(user.email).toLowerCase() }] : [])],
                },
                {
                    $set: {
                        status: 'REVOKED',
                        revokedAt: new Date(),
                        revokedReason: deletionMode === 'ENTIRE_RECORD' ? 'MEMBER_DELETED' : 'MEMBER_REMOVED',
                    },
                },
                { session }
            );

            const affected: Record<string, number> = {
                membership: 1,
                invitationsRevoked: revoked.modifiedCount ?? 0,
            };

            // ── Both modes: take them out of every team, free their open tasks ─
            const teamPull = await Team.updateMany(
                { companyId, $or: [{ memberIds: userId }, { managerIds: userId }] },
                { $pull: { memberIds: userId, managerIds: userId } },
                { session }
            );
            await Team.updateMany({ companyId, leadId: userId }, { $set: { leadId: null } }, { session });
            affected.teamsUpdated = teamPull.modifiedCount ?? 0;

            const unassigned = await Task.updateMany(
                { companyId, assignedToId: userId, completedDate: null, isArchived: { $ne: true } },
                { $unset: { assignedToId: 1 } },
                { session }
            );
            affected.openTasksUnassigned = unassigned.modifiedCount ?? 0;

            // ── ENTIRE_RECORD: company-scoped data owned by the member ────────
            // Projects only they worked on (and those projects' tasks) are soft
            // deleted, so a company admin can still restore them.
            if (deletionMode === 'ENTIRE_RECORD') {
                const { exclusivelyOwned } = await identifyMemberProjects(companyId, userId);
                const ownedIds = exclusivelyOwned.map((p) => p._id);
                if (ownedIds.length > 0) {
                    const now = new Date();
                    const ownerReason = `Owner removed from company. ${reason}`.slice(0, 500);
                    const tasks = await Task.updateMany(
                        { companyId, projectId: { $in: ownedIds } },
                        { $set: { deletedAt: now, deletedById: initiatedBy, deleteReason: ownerReason, isArchived: true, isActive: false } },
                        { session }
                    );
                    const projects = await Project.updateMany(
                        { _id: { $in: ownedIds }, companyId },
                        { $set: { deletedAt: now, deletedById: initiatedBy, deleteReason: ownerReason, isActive: false } },
                        { session }
                    );
                    softDeletedProjects = exclusivelyOwned.map((p: any) => ({ _id: p._id, name: p.name }));
                    affected.projectsDeleted = projects.modifiedCount ?? 0;
                    affected.tasksDeleted = tasks.modifiedCount ?? 0;
                }

                // Detach from projects that are kept (other people work on them)
                const companyProjectIds = await Project.find({ companyId }).distinct('_id').session(session);
                await ProjectTeamMember.deleteMany({ userId, projectId: { $in: companyProjectIds } }, { session });
                await ProjectInCharge.deleteMany({ userId, projectId: { $in: companyProjectIds } }, { session });

                const att = await Attendance.deleteMany({ companyId, employeeId: userId }, { session });
                const leaves = await LeaveRequest.deleteMany({ companyId, employeeId: userId }, { session });
                affected.attendanceRecordsDeleted = att.deletedCount ?? 0;
                affected.leaveRecordsDeleted = leaves.deletedCount ?? 0;
            }

            // ── Global account handling ───────────────────────────────────────
            if (otherMemberships.length > 0) {
                // Still belongs elsewhere: never touch the global account,
                // just move their default company off this one.
                if (String(user.companyId) === String(companyId)) {
                    // PR 9: account-level grants belong to the company being left; pin the new
                    // home membership to what applied there so they are not carried over.
                    await MembershipPermissionService.beforeHomeChange(String(otherMemberships[0].companyId), String(userId), session);
                    await User.updateOne(
                        { _id: userId },
                        { $set: { companyId: otherMemberships[0].companyId } },
                        { session }
                    );
                }
            } else if (deletionMode === 'MEMBER_ONLY') {
                // No other company: block login. Marked so a future invitation
                // to any company can safely reactivate this exact account.
                await User.updateOne(
                    { _id: userId },
                    {
                        $set: {
                            status: 'SUSPENDED',
                            isActive: false,
                            accountStatus: 'SUSPENDED',
                            deletionReason: REMOVED_FROM_COMPANY,
                            deletedBy: initiatedBy,
                        },
                    },
                    { session }
                );
                affected.userAccountDeactivated = 1;
            } else {
                // Permanent: anonymise so the email is freed and no PII remains.
                await User.updateOne(
                    { _id: userId },
                    {
                        $set: {
                            name: 'Deleted User',
                            email: `deleted.${String(userId)}@deleted.invalid`,
                            password: '',
                            phoneNumber: null,
                            avatar: null,
                            status: 'DEACTIVATED',
                            isActive: false,
                            isDeleted: true,
                            accountStatus: 'DELETED',
                            deletedAt: new Date(),
                            deletedBy: initiatedBy,
                            deletionReason: PURGED_BY_COMPANY_ADMIN,
                            companyId: null,
                        },
                    },
                    { session }
                );
                affected.userAccountDeleted = 1;
                purgeAssetsForUser = userId;
            }

            await SessionService.revokeAllUserSessions(String(userId), session);

            await session.commitTransaction();

            result = {
                memberId: String(memberId),
                deletionMode,
                memberName,
                affectedRecords: affected,
                status: 'COMPLETED',
            };
        } catch (err) {
            if (session.inTransaction()) await session.abortTransaction();
            throw err;
        } finally {
            session.endSession();
        }

        // ── Side effects after a successful commit ───────────────────────────
        await clearUserCaches(companyId, userId!);

        // Deleted Items log (Settings) + admin notification with the reason.
        const actor = { userId: String(initiatedBy), role: initiatorRole };
        await DeletionLogService.record({
            companyId: String(companyId),
            entityType: 'MEMBER',
            entityId: String(userId!),
            entityName: memberName || 'Member',
            actor,
            reason,
        });
        for (const p of softDeletedProjects) {
            await DeletionLogService.record({
                companyId: String(companyId),
                entityType: 'PROJECT',
                entityId: String(p._id),
                entityName: p.name,
                projectId: String(p._id),
                projectName: p.name,
                actor,
                reason: `Owner ${memberName || ''} removed from company. ${reason}`.slice(0, 500),
            });
        }

        const io = getSocketServer();
        if (io) {
            const payload = { memberId: String(memberId), userId: String(userId!), deletionMode, timestamp: Date.now() };
            io.to(`company:${companyId}`).emit('company:member_deleted', { ...payload, memberName });
            io.to(`user:${userId!}`).emit('user:member_deleted', payload);
        }

        if (purgeAssetsForUser) {
            try {
                const assets = await findUserCloudinaryAssets(purgeAssetsForUser);
                await Promise.allSettled(
                    assets.map((a) => cloudinary.uploader.destroy(a.public_id, { resource_type: a.resource_type }))
                );
            } catch {
                /* asset cleanup is best-effort */
            }
        }

        return {
            success: true,
            message:
                deletionMode === 'ENTIRE_RECORD'
                    ? 'Member deleted. Projects only they worked on were moved to Settings → Deleted Items.'
                    : 'Member removed from company',
            data: result,
        };
    }
}

export { REMOVED_FROM_COMPANY };
