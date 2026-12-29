import { Types } from 'mongoose';
import CompanyMember from '../invitations/company-member.model';
import Invitation from '../invitations/invitation.model';
import User from '../../users/user.model';
import CompanyRole from '../invitations/roles/company-role.model';
import Designation from '../invitations/designation/designation.model';
import { getRedisClient } from '../../../config/redis';
import { getSocketServer } from '../../../sockets/socket-server';
import { SubscriptionQuotaService } from '../../../services/subscription-quota.service';
import { SessionService } from '../../auth/session/session.service';
import { MemberResolutionService } from './member-resolution.service';
import { MemberDeletionService } from './member-deletion.service';
import { Company } from '../../super-admin/companies/company.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { Department } from '../../organization/department.model';
import { DepartmentMembership } from '../../organization/department-membership.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';
import { AppError } from '../../../utils/AppError';
import {
    buildWorkLocation,
    formatCompanyProfileRef,
    resolveMemberOrganizationContext,
    validateAvatarUrl,
    validatePhoneNumber,
    validateProfileName,
} from '../../users/profile-enrichment.util';

export interface GetMembersQuery {
    companyId: string;
    memberType: 'EMPLOYEE' | 'CLIENT' | 'MANAGER';
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
    roleId?: string;
    designationId?: string;
    /** PR 7: only people of this team (members, lead, managers); pending invitations excluded. */
    teamId?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
}

/** Escape user input before building a RegExp (prevents regex injection / ReDoS). */
const escapeRegex = (value: string) => value.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class MemberService {
    /**
     * Get Members (Combines actual members and pending invitations)
     */
    static async getMembers(query: GetMembersQuery) {
        const {
            companyId,
            memberType,
            page = 1,
            limit = 20,
            search,
            status,
            roleId,
            designationId,
            teamId,
            sortBy = 'createdAt',
            sortOrder = 'desc',
        } = query;

        const skip = (page - 1) * limit;

        // 1. Build match phase for actual members
        const memberMatch: any = {
            companyId: new Types.ObjectId(companyId),
            memberType,
        };

        if (status && status.toUpperCase() !== 'PENDING' && status.toUpperCase() !== 'ALL') {
            memberMatch.status = status.toUpperCase();
        } else if (status && status.toUpperCase() === 'PENDING') {
            // Cannot match actual members if asking only for pending
            memberMatch._id = null; // Forces empty result for this branch
        }

        if (roleId) memberMatch.roleId = new Types.ObjectId(roleId);
        if (designationId) memberMatch.designationId = new Types.ObjectId(designationId);

        // 2. Build match phase for pending invitations
        const invMatch: any = {
            companyId: new Types.ObjectId(companyId),
            memberType,
            status: 'PENDING',
            expiresAt: { $gt: new Date() }, // expired invites are not "pending members"
        };

        if (status && status.toUpperCase() !== 'PENDING' && status.toUpperCase() !== 'ALL') {
            invMatch._id = null; // Forces empty result if looking for active/inactive/suspended but examining invites
        }

        if (roleId) invMatch.roleId = new Types.ObjectId(roleId);
        if (designationId) invMatch.designationId = new Types.ObjectId(designationId);

        if (teamId) {
            const team: any = Types.ObjectId.isValid(teamId)
                ? await Team.findOne({ _id: new Types.ObjectId(teamId), companyId: new Types.ObjectId(companyId) }, 'memberIds leadId managerIds', { lean: true })
                : null;
            const people = team ? [...(team.memberIds || []), ...(team.managerIds || []), ...(team.leadId ? [team.leadId] : [])] : [];
            memberMatch.userId = { $in: people };
            invMatch._id = null; // invitations belong to no team yet
        }

        // 3. User search criteria (if search exists, must match name or email)
        const userMatch: any = {};
        if (search) {
            const searchRegex = new RegExp(escapeRegex(String(search).trim()), 'i');
            // Applied after the $project below, where the user's name and email (and an
            // invitation's email) are the top-level `name` / `email` fields. ORG 12.1J: this
            // matched 'user.name' before, which no longer exists at that stage, so searching by
            // name found nobody (only e-mail matched).
            userMatch.$or = [
                { name: searchRegex },
                { email: searchRegex },
            ];
        }

        // We use aggregation framework to combine them
        const pipeline = [
            // Look up User for company member
            {
                $lookup: {
                    from: 'users',
                    localField: 'userId',
                    foreignField: '_id',
                    as: 'user',
                },
            },
            { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
            // Add invitation data manually if they are actual members, or we can look it up
            {
                $lookup: {
                    from: 'invitations',
                    localField: 'userId',
                    foreignField: 'acceptedUserId',
                    as: 'invitationData'
                }
            },
            {
                $addFields: {
                    invitationRecord: {
                        $filter: {
                            input: "$invitationData",
                            as: "inv",
                            cond: {
                                $and: [
                                    { $eq: ["$$inv.companyId", new Types.ObjectId(companyId)] },
                                    { $eq: ["$$inv.status", 'ACCEPTED'] },
                                ]
                            }
                        }
                    }
                }
            },
            {
                $addFields: {
                    invitation: { $arrayElemAt: ["$invitationRecord", 0] }
                }
            },
            // Lookup permissions to convert ObjectIds to string names
            {
                $lookup: {
                    from: 'permissions',
                    localField: 'user.grantedPermissions',
                    foreignField: '_id',
                    as: 'grantedPermDocs'
                }
            },
            {
                $lookup: {
                    from: 'permissions',
                    localField: 'user.revokedPermissions',
                    foreignField: '_id',
                    as: 'revokedPermDocs'
                }
            },
            // Format actual members
            {
                $project: {
                    _id: 1,
                    userId: '$userId',
                    email: '$user.email',
                    phoneNumber: '$user.phoneNumber',
                    avatar: '$user.avatar',
                    name: '$user.name',
                    memberType: 1,
                    roleId: 1,
                    designationId: 1,
                    biometricId: 1,
                    status: 1,
                    sentDate: '$invitation.createdAt',
                    acceptedDate: '$invitation.acceptedAt',
                    userStatus: '$user.status',
                    lastLoginAt: '$user.lastLoginAt',
                    lastLoginStatus: '$user.lastLoginStatus',
                    grantedPermissions: { $ifNull: ['$grantedPermDocs.name', []] },
                    revokedPermissions: { $ifNull: ['$revokedPermDocs.name', []] },
                    // PR 9: the membership's own lists, resolved below (company-member-permissions).
                    membershipGranted: '$grantedPermissions',
                    membershipRevoked: '$revokedPermissions',
                    permissionVersion: '$permissionVersion',
                    homeCompanyId: '$user.companyId',
                    accountMarked: { $toBool: { $ifNull: ['$user.membershipPermissionsSince', false] } },
                    createdAt: 1,
                    isInvitation: { $literal: false }
                }
            },
            // Union with Pending Invitations
            {
                $unionWith: {
                    coll: 'invitations',
                    pipeline: [
                        { $match: invMatch },
                        {
                            $project: {
                                _id: 1,
                                userId: { $literal: null },
                                email: '$email',
                                phoneNumber: '$phoneNumber',
                                avatar: { $literal: null },
                                name: { $literal: null },
                                memberType: 1,
                                roleId: 1,
                                designationId: 1,
                                biometricId: { $literal: null },
                                status: '$status', // 'PENDING'
                                sentDate: '$createdAt',
                                acceptedDate: { $literal: null },
                                userStatus: { $literal: 'NOT_REGISTERED' },
                                lastLoginAt: { $literal: null },
                                lastLoginStatus: { $literal: 'NEVER_LOGGED_IN' },
                                grantedPermissions: { $literal: [] },
                                revokedPermissions: { $literal: [] },
                                membershipGranted: { $literal: null },
                                membershipRevoked: { $literal: null },
                                permissionVersion: { $literal: null },
                                homeCompanyId: { $literal: null },
                                createdAt: 1,
                                isInvitation: { $literal: true }
                            }
                        }
                    ]
                }
            },
            // Apply search filter
            { $match: userMatch },
            // Lookup Role
            {
                $lookup: {
                    from: 'companyroles',
                    localField: 'roleId',
                    foreignField: '_id',
                    as: 'role'
                }
            },
            { $unwind: { path: '$role', preserveNullAndEmptyArrays: true } },
            // Lookup Designation
            {
                $lookup: {
                    from: 'designations',
                    localField: 'designationId',
                    foreignField: '_id',
                    as: 'designation'
                }
            },
            { $unwind: { path: '$designation', preserveNullAndEmptyArrays: true } },
            // Final projection for output
            {
                $project: {
                    id: '$_id',
                    // ORG 7A: explicit identities (id is an invitation id for pending invitations).
                    memberType: 1,
                    companyMemberId: { $cond: [{ $eq: ['$isInvitation', true] }, null, '$_id'] },
                    userId: 1,
                    email: 1,
                    phoneNumber: 1,
                    avatar: 1,
                    designation: {
                        id: '$designation._id',
                        name: '$designation.name'
                    },
                    name: 1,
                    role: {
                        id: '$role._id',
                        name: '$role.name'
                    },
                    biometricId: 1,
                    status: 1,
                    sentDate: 1,
                    acceptedDate: 1,
                    userStatus: 1,
                    lastLoginStatus: 1,
                    lastLoginAt: 1,
                    grantedPermissions: 1,
                    revokedPermissions: 1,
                    membershipGranted: 1,
                    membershipRevoked: 1,
                    permissionVersion: 1,
                    homeCompanyId: 1,
                    accountMarked: 1,
                    createdAt: 1,
                    isInvitation: 1
                }
            },
            // Remove the internal _id
            { $unset: ['_id'] }
        ];

        // Apply sorts, skips, limits using facet for total count
        const sortObj: any = {};
        sortObj[sortBy] = sortOrder === 'asc' ? 1 : -1;

        const paginatedPipeline = [
            { $match: memberMatch },
            ...pipeline,
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [
                        { $sort: sortObj },
                        { $skip: skip },
                        { $limit: limit }
                    ]
                }
            }
        ];

        const [result] = await CompanyMember.aggregate(paginatedPipeline);
        const total = result.metadata[0]?.total || 0;
        // PR 9: the grants and revocations that apply in THIS company (account lists until the
        // membership holds its own, per rule company-member-permissions). Internal fields removed.
        const data = (result.data || []).map((row: any) => {
            const { membershipGranted, membershipRevoked, permissionVersion, homeCompanyId, accountMarked, ...rest } = row;
            if (row.isInvitation) return rest;
            const applied = MembershipPermissionService.listedOverrides(String(companyId), {
                homeCompanyId, accountGranted: row.grantedPermissions, accountRevoked: row.revokedPermissions,
                membershipGranted, membershipRevoked, permissionVersion, accountMarked,
            });
            return { ...rest, grantedPermissions: applied.granted, revokedPermissions: applied.revoked, permissionSource: applied.source };
        });

        return {
            data,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            }
        };
    }

    /**
     * Get Member by ID (strictly scoped to companyId)
     */
    static async getMemberById(companyId: string, memberId: string) {
        if (!companyId || !Types.ObjectId.isValid(String(companyId))) {
            throw AppError.badRequest('Invalid company ID');
        }
        if (!memberId || !Types.ObjectId.isValid(String(memberId))) {
            throw AppError.badRequest('Invalid member ID');
        }

        const member = await CompanyMember.findOne({
            _id: memberId,
            companyId
        })
            .populate({
                path: 'userId',
                select: 'name email phoneNumber avatar status accountStatus isActive mfaEnabled lastLoginAt lastLoginStatus grantedPermissions revokedPermissions companyId membershipPermissionsSince createdAt updatedAt',
                populate: [
                    { path: 'grantedPermissions', select: 'name' },
                    { path: 'revokedPermissions', select: 'name' },
                ],
            })
            .populate('roleId', 'name')
            .populate('designationId', 'name');

        if (!member) {
            throw AppError.notFound('Member not found');
        }

        const user: any = member.userId;
        const role: any = member.roleId;
        const designation: any = member.designationId;

        const [invitation, companyDoc, orgContext] = await Promise.all([
            Invitation.findOne({
                acceptedUserId: user?._id || member.userId,
                companyId,
            }) as Promise<any>,
            Company.findById(companyId)
                .select('name slug logoUrl size industry domain status address city state postalCode country timezone companyEmail companyPhone website')
                .lean(),
            resolveMemberOrganizationContext(companyId, user?._id || member.userId, member._id),
        ]);

        // PR 9: the grants and revocations that apply in this company.
        const applied = MembershipPermissionService.listedOverrides(String(companyId), {
            homeCompanyId: user?.companyId,
            accountGranted: (user?.grantedPermissions || []).map((p: any) => p?.name || p).filter((p: unknown) => typeof p === 'string'),
            accountRevoked: (user?.revokedPermissions || []).map((p: any) => p?.name || p).filter((p: unknown) => typeof p === 'string'),
            membershipGranted: (member as any).grantedPermissions,
            membershipRevoked: (member as any).revokedPermissions,
            permissionVersion: (member as any).permissionVersion,
            accountMarked: !!user?.membershipPermissionsSince,
        });

        const formattedCompany = formatCompanyProfileRef(companyDoc);
        const workLocation = buildWorkLocation(companyDoc);

        return {
            id: member._id,
            user: {
                id: user?._id,
                name: user?.name,
                email: user?.email,
                phoneNumber: user?.phoneNumber || null,
                avatar: user?.avatar || null,
                status: user?.status,
                accountStatus: user?.accountStatus || user?.status,
                isActive: Boolean(user?.isActive),
                mfaEnabled: Boolean(user?.mfaEnabled),
                lastLoginAt: user?.lastLoginAt || null,
                createdAt: user?.createdAt || null,
                updatedAt: user?.updatedAt || null,
                grantedPermissions: applied.granted,
                revokedPermissions: applied.revoked
            },
            company: formattedCompany || { id: companyId },
            role: {
                id: role?._id,
                name: role?.name
            },
            designation: {
                id: designation?._id,
                name: designation?.name
            },
            memberType: member.memberType,
            biometricId: member.biometricId || null,
            status: member.status,
            joinedAt: member.joinedAt || null,
            leftAt: (member as any).leftAt || null,
            createdAt: (member as any).createdAt || null,
            updatedAt: (member as any).updatedAt || null,
            workLocation,
            departments: orgContext.departments,
            primaryDepartment: orgContext.primaryDepartment,
            teams: orgContext.teams,
            reportingManager: orgContext.reportingManager,
            invitation: invitation ? {
                status: invitation.status,
                sentAt: invitation.createdAt,
                acceptedAt: invitation.acceptedAt
            } : null,
            lastLoginStatus: user?.lastLoginStatus || 'NEVER_LOGGED_IN'
        };
    }

    /**
     * Update Member (strictly scoped to companyId)
     */
    static async updateMember(companyId: string, memberId: string, data: any, actorUserId?: string) {
        if (!companyId || !Types.ObjectId.isValid(String(companyId))) {
            throw AppError.badRequest('Invalid company ID');
        }
        if (!memberId || !Types.ObjectId.isValid(String(memberId))) {
            throw AppError.badRequest('Invalid member ID');
        }

        const member = await CompanyMember.findOne({ _id: memberId, companyId });
        if (!member) {
            throw AppError.notFound('Member not found');
        }

        const cObjId = new Types.ObjectId(String(companyId));
        const userIdStr = String(member.userId);
        const changedFields: string[] = [];

        // Validate Role (must belong to same company)
        if (data.roleId !== undefined && data.roleId !== '') {
            if (!Types.ObjectId.isValid(String(data.roleId))) {
                throw AppError.badRequest('Invalid role ID');
            }
            const role = await CompanyRole.findOne({ _id: data.roleId, companyId });
            if (!role || !role.isActive) {
                throw AppError.badRequest('Invalid or inactive role for this company');
            }
            member.roleId = new Types.ObjectId(String(data.roleId));
            changedFields.push('roleId');
        }

        // Validate Designation (must belong to same company)
        if (data.designationId !== undefined && data.designationId !== '') {
            if (!Types.ObjectId.isValid(String(data.designationId))) {
                throw AppError.badRequest('Invalid designation ID');
            }
            const desig = await Designation.findOne({ _id: data.designationId, companyId });
            if (!desig || !desig.isActive) {
                throw AppError.badRequest('Invalid or inactive designation for this company');
            }
            member.designationId = new Types.ObjectId(String(data.designationId));
            changedFields.push('designationId');
        }

        // Validate Member Type
        let managerChange: string | null = null;
        if (data.memberType !== undefined && data.memberType !== '') {
            const validTypes = ['EMPLOYEE', 'CLIENT', 'MANAGER'];
            const normalizedType = String(data.memberType).trim().toUpperCase();
            if (!validTypes.includes(normalizedType)) {
                throw AppError.badRequest(`Invalid member type. Must be one of: ${validTypes.join(', ')}`);
            }
            // Becoming or no longer being a manager is more than the type (see below).
            managerChange = member.status === 'ACTIVE' && (normalizedType === 'MANAGER') !== (member.memberType === 'MANAGER') ? normalizedType : null;
            if (!managerChange) member.memberType = normalizedType as any;
            changedFields.push('memberType');
        }

        // Validate Joining Date
        if (data.joinedAt !== undefined && data.joinedAt !== null && data.joinedAt !== '') {
            const parsedDate = new Date(data.joinedAt);
            if (Number.isNaN(parsedDate.getTime())) {
                throw AppError.badRequest('Invalid joining date');
            }
            member.joinedAt = parsedDate;
            changedFields.push('joinedAt');
        }

        // Validate Biometric ID (unique within company)
        if (data.biometricId !== undefined) {
            const cleanBio = typeof data.biometricId === 'string' ? data.biometricId.trim() : '';
            if (cleanBio) {
                if (cleanBio.length > 50) {
                    throw AppError.badRequest('Biometric ID must be 50 characters or fewer');
                }
                const existing = await CompanyMember.findOne({
                    companyId,
                    biometricId: cleanBio,
                    _id: { $ne: memberId }
                });
                if (existing) {
                    throw AppError.conflict('Biometric ID is already in use by another member');
                }
                member.biometricId = cleanBio;
            } else {
                member.biometricId = null;
            }
            changedFields.push('biometricId');
        }

        await member.save();

        // Update linked User personal details
        const updateFields: Record<string, any> = {};
        if (data.name !== undefined) {
            updateFields.name = validateProfileName(data.name);
            changedFields.push('name');
        }
        if (data.email !== undefined && data.email !== '') {
            const normalizedEmail = String(data.email).trim().toLowerCase();
            const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail);
            if (!isValidEmail) {
                throw AppError.badRequest('Invalid email format');
            }

            const existingUser = await User.findOne({ email: normalizedEmail, _id: { $ne: member.userId } });
            if (existingUser) {
                throw AppError.conflict('Email is already used by another user or member');
            }
            updateFields.email = normalizedEmail;
            changedFields.push('email');
        }
        if (data.phoneNumber !== undefined) {
            updateFields.phoneNumber = validatePhoneNumber(data.phoneNumber);
            changedFields.push('phoneNumber');
        }
        if (data.avatar !== undefined) {
            updateFields.avatar = validateAvatarUrl(data.avatar);
            changedFields.push('avatar');
        }

        if (Object.keys(updateFields).length > 0) {
            await User.updateOne({ _id: member.userId }, { $set: updateFields });
        }

        // The same steps as Promote / Demote in the members menu: account role, permissions,
        // assignments and the Manager Workspace change with the type.
        if (managerChange) {
            const { ManagerLifecycleService } = await import('../../manager/services/manager-lifecycle.service.js');
            const { MANAGER_BASELINE_PERMISSIONS } = await import('../../access-control/manager-identity.js');
            const account: any = await User.findById(member.userId).select('role').populate('role', 'name').lean();
            // An admin keeps the admin role, whatever their member type.
            const updateAccountRole = !/ADMIN/i.test(String(account?.role?.name || ''));
            const actor = String(actorUserId || member.userId);
            if (managerChange === 'MANAGER') {
                await ManagerLifecycleService.promote(companyId, userIdStr, actor, { workspaceAccess: true, permissions: [...MANAGER_BASELINE_PERMISSIONS], updateAccountRole });
            } else {
                await ManagerLifecycleService.demote(companyId, userIdStr, actor, 'Member type changed', { updateAccountRole });
                if (managerChange !== 'EMPLOYEE') await CompanyMember.updateOne({ _id: member._id }, { $set: { memberType: managerChange } });
            }
            member.memberType = managerChange as any;
        }

        // Update primary Department (reuses DepartmentMembership without deleting history)
        if (data.departmentId !== undefined) {
            const targetDeptId = data.departmentId ? String(data.departmentId).trim() : '';
            const actorObjId =
                actorUserId && Types.ObjectId.isValid(String(actorUserId))
                    ? new Types.ObjectId(String(actorUserId))
                    : member.userId;

            if (!targetDeptId) {
                await DepartmentMembership.updateMany(
                    { companyId: cObjId, companyMemberId: member._id, status: 'ACTIVE', isPrimary: true },
                    { $set: { status: 'ENDED', endDate: new Date(), endedBy: actorObjId, endReason: 'Removed via member profile update' } }
                );
                changedFields.push('departmentId');
            } else {
                if (!Types.ObjectId.isValid(targetDeptId)) {
                    throw AppError.badRequest('Invalid department ID');
                }
                const dept = await Department.findOne({ _id: targetDeptId, companyId: cObjId, status: { $ne: 'ARCHIVED' } }).lean();
                if (!dept) {
                    throw AppError.badRequest('Department not found in this company');
                }
                const dObjId = new Types.ObjectId(targetDeptId);
                const existingTarget = await DepartmentMembership.findOne({
                    companyId: cObjId,
                    companyMemberId: member._id,
                    departmentId: dObjId,
                    status: 'ACTIVE',
                });

                if (!existingTarget || !existingTarget.isPrimary) {
                    await DepartmentMembership.updateMany(
                        {
                            companyId: cObjId,
                            companyMemberId: member._id,
                            status: 'ACTIVE',
                            isPrimary: true,
                            departmentId: { $ne: dObjId },
                        },
                        { $set: { isPrimary: false, updatedBy: actorObjId } }
                    );

                    if (existingTarget) {
                        existingTarget.isPrimary = true;
                        existingTarget.updatedBy = actorObjId as any;
                        await existingTarget.save();
                    } else {
                        await DepartmentMembership.create({
                            companyId: cObjId,
                            departmentId: dObjId,
                            companyMemberId: member._id,
                            organizationalPosition: 'MEMBER',
                            isPrimary: true,
                            status: 'ACTIVE',
                            assignmentKind: 'PERMANENT',
                            startDate: new Date(),
                            assignedBy: actorObjId,
                        });
                    }
                    changedFields.push('departmentId');
                }
            }
        }

        // Update Team assignments (strictly scoped to companyId)
        if (Array.isArray(data.teamIds)) {
            const cleanTeamIds: string[] = Array.from(
                new Set<string>(data.teamIds.map((id: any) => String(id).trim()).filter(Boolean))
            );
            for (const tid of cleanTeamIds) {
                if (!Types.ObjectId.isValid(tid)) {
                    throw AppError.badRequest(`Invalid team ID: ${tid}`);
                }
            }
            const targetObjIds = cleanTeamIds.map((tid) => new Types.ObjectId(tid));
            if (targetObjIds.length > 0) {
                const validCount = await Team.countDocuments({
                    _id: { $in: targetObjIds },
                    companyId: cObjId,
                    isArchived: { $ne: true },
                });
                if (validCount !== targetObjIds.length) {
                    throw AppError.badRequest('One or more selected teams do not belong to this company');
                }
            }

            // Remove user from teams no longer selected (only memberIds; leaves lead/manager roles explicit)
            await Team.updateMany(
                {
                    companyId: cObjId,
                    memberIds: member.userId,
                    _id: { $nin: targetObjIds },
                },
                { $pull: { memberIds: member.userId } }
            );
            // Add user to newly selected teams
            if (targetObjIds.length > 0) {
                await Team.updateMany(
                    {
                        companyId: cObjId,
                        _id: { $in: targetObjIds },
                    },
                    { $addToSet: { memberIds: member.userId } }
                );
            }
            changedFields.push('teamIds');
        }

        // Update Reporting Manager (via existing TeamMembership.reportsToCompanyMemberId)
        if (data.reportingManagerId !== undefined) {
            const mgrId = data.reportingManagerId ? String(data.reportingManagerId).trim() : '';
            let managerMemberObjId: Types.ObjectId | null = null;

            if (mgrId) {
                if (!Types.ObjectId.isValid(mgrId)) {
                    throw AppError.badRequest('Invalid reporting manager ID');
                }
                const mgrMember = await CompanyMember.findOne({
                    companyId: cObjId,
                    $or: [{ _id: new Types.ObjectId(mgrId) }, { userId: new Types.ObjectId(mgrId) }],
                }).lean();
                if (!mgrMember) {
                    throw AppError.badRequest('Reporting manager not found in this company');
                }
                if (String(mgrMember._id) === String(member._id)) {
                    throw AppError.badRequest('A member cannot report to themselves');
                }
                managerMemberObjId = new Types.ObjectId(String(mgrMember._id));
            }

            // Update existing active TeamMembership record(s) or create one for primary team
            const activeTeamMembership = await TeamMembership.findOne({
                companyId: cObjId,
                companyMemberId: member._id,
                status: 'ACTIVE',
            });

            if (activeTeamMembership) {
                activeTeamMembership.reportsToCompanyMemberId = managerMemberObjId;
                await activeTeamMembership.save();
                changedFields.push('reportingManagerId');
            } else if (managerMemberObjId) {
                const firstTeam: any = await Team.findOne({
                    companyId: cObjId,
                    isArchived: { $ne: true },
                    $or: [{ memberIds: member.userId }, { leadId: member.userId }, { managerIds: member.userId }],
                })
                    .select('_id')
                    .lean();
                if (firstTeam) {
                    await TeamMembership.create({
                        companyId: cObjId,
                        teamId: firstTeam._id,
                        companyMemberId: member._id,
                        userId: member.userId,
                        position: 'TEAM_MEMBER',
                        status: 'ACTIVE',
                        assignedAt: new Date(),
                        assignedBy: actorUserId && Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : null,
                        startDate: new Date(),
                        reportsToCompanyMemberId: managerMemberObjId,
                    });
                    changedFields.push('reportingManagerId');
                } else {
                    throw AppError.badRequest('Assign the member to a team before setting a reporting manager');
                }
            }
        }

        // Update status if provided (reusing updateMemberStatus guards)
        if (data.status !== undefined && data.status !== '') {
            const normalizedStatus = String(data.status).trim().toUpperCase();
            if (normalizedStatus !== member.status) {
                await this.updateMemberStatus(String(companyId), String(memberId), normalizedStatus, actorUserId);
                changedFields.push('status');
            }
        }

        // Invalidate caches so changes reflect everywhere immediately
        try {
            const redis = getRedisClient();
            if (redis) {
                await redis.del(
                    `user:${userIdStr}`,
                    `worksphere:cache:member:${companyId}:${userIdStr}`,
                    `worksphere:cache:module_access:${companyId}:${userIdStr}`
                ).catch(() => {});
            }
        } catch {}

        if (actorUserId && changedFields.length > 0) {
            AuditLogService.log({
                action: AuditAction.COMPANY_UPDATED,
                actorId: actorUserId,
                targetUserId: userIdStr,
                companyId: String(companyId),
                success: true,
                description: `Updated member profile fields: ${changedFields.join(', ')}`,
                metadata: { memberId: String(memberId), changedFields },
            }).catch(() => {});
        }

        return this.getMemberById(companyId, memberId);
    }

    /**
     * Update member status
     */
    static async updateMemberStatus(companyId: string, memberId: string, status: string, actorUserId?: string) {
        const member = await CompanyMember.findOne({ _id: memberId, companyId });
        if (!member) {
            throw AppError.notFound('Member not found');
        }

        // Guards for admin-initiated changes (controllers always pass the acting user).
        if (actorUserId) {
            if (String(member.userId) === String(actorUserId)) {
                throw AppError.forbidden('You cannot change your own account status');
            }
            const ownerCompany = await Company.findById(companyId).select('adminId').lean();
            if (ownerCompany?.adminId && String(ownerCompany.adminId) === String(member.userId)) {
                throw AppError.forbidden('The company owner account status cannot be changed');
            }
        }

        const validStatuses = ['ACTIVE', 'INACTIVE', 'SUSPENDED'];
        const normalizedStatus = status ? status.toUpperCase() : 'ACTIVE';
        if (!validStatuses.includes(normalizedStatus)) {
            throw AppError.badRequest(`Invalid status: ${status}. Must be one of ${validStatuses.join(', ')}`);
        }

        // If reactivating a non-active member to ACTIVE, enforce user quota
        if (normalizedStatus === 'ACTIVE' && member.status !== 'ACTIVE') {
            await SubscriptionQuotaService.assertQuota(companyId, 'users', 1);
        }

        const previousStatus = member.status;
        // Record the leaving date (reports run joining date → leaving date); clear it on return.
        if (normalizedStatus === 'ACTIVE') (member as any).leftAt = null;
        else if (member.status === 'ACTIVE' || !(member as any).leftAt) (member as any).leftAt = new Date();
        member.status = normalizedStatus as any;
        await member.save();

        // PR 9: coming back after leaving (not after a suspension) drops earlier grants in this
        // company and keeps its revocations: no obsolete privilege returns.
        if (normalizedStatus === 'ACTIVE' && previousStatus === 'INACTIVE') {
            const returningUserId = (member.userId as any)?._id || member.userId;
            await MembershipPermissionService.onRejoin(String(companyId), String(returningUserId));
        }

        const isActive = normalizedStatus === 'ACTIVE';
        const userStatus = isActive ? 'ACTIVE' : (normalizedStatus === 'SUSPENDED' ? 'SUSPENDED' : 'INACTIVE');
        const userRawId = (member.userId as any)?._id || member.userId;

        if (userRawId) {
            const userUpdate: any = {
                status: userStatus,
                isActive,
            };
            if (isActive) {
                userUpdate.isDeleted = false;
                userUpdate.accountStatus = 'ACTIVE';
                userUpdate.deletedAt = null;
                userUpdate.deletedBy = null;
                userUpdate.deletionReason = null;
            } else if (normalizedStatus === 'SUSPENDED') {
                userUpdate.accountStatus = 'SUSPENDED';
            }
            await User.updateOne(
                { _id: userRawId },
                { $set: userUpdate }
            );

            if (!isActive) {
                await SessionService.revokeAllUserSessions(String(userRawId)).catch(() => {});
            }

            try {
                const redis = getRedisClient();
                if (redis) {
                    const uId = String(userRawId);
                    await redis.del(
                        `session:${uId}`,
                        `user:${uId}`,
                        `worksphere:cache:member:${companyId}:${uId}`,
                        `worksphere:cache:module_access:${companyId}:${uId}`
                    ).catch(() => {});
                }
            } catch {}

            try {
                const io = getSocketServer();
                if (io) {
                    const uId = String(userRawId);
                    io.to(`user:${uId}`).emit('member:status_updated', {
                        companyId,
                        memberId,
                        userId: uId,
                        status: normalizedStatus,
                        isActive,
                        timestamp: Date.now(),
                    });
                    io.to(`company:${companyId}`).emit('company:member_status_updated', {
                        companyId,
                        memberId,
                        userId: uId,
                        status: normalizedStatus,
                        timestamp: Date.now(),
                    });
                    if (!isActive) {
                        io.in(`user:${uId}`).disconnectSockets(true);
                    }
                }
            } catch {}
        }

        return this.getMemberById(companyId, memberId);
    }

    /**
     * Legacy DELETE /{employees|clients|managers}/:id — same behaviour as
     * "Remove from company" (MEMBER_ONLY) so every delete path is consistent
     * (membership unlinked, invitations revoked, history preserved).
     */
    static async deleteMember(companyId: string, memberId: string, initiatorId?: string, reason?: unknown, initiatorRole?: string) {
        if (!Types.ObjectId.isValid(memberId)) throw new Error('Valid member ID is required');
        if (!initiatorId || !Types.ObjectId.isValid(initiatorId)) throw new Error('User context not found in token');
        await MemberDeletionService.deleteMember(
            new Types.ObjectId(companyId),
            new Types.ObjectId(memberId),
            'MEMBER_ONLY',
            new Types.ObjectId(initiatorId),
            reason,
            initiatorRole || ''
        );
        return { message: 'Member removed from company' };
    }

    /**
     * Search all company users across all roles (Employee, Manager, Company Admin, etc.)
     * Returns actual role, department, assigned teams, account status
     */
    static async searchAllUsers(companyId: string, search?: string) {
        const compId = new Types.ObjectId(companyId);

        // Fetch all active company members
        const members = await CompanyMember.find({ companyId: compId })
            .populate({
                path: 'userId',
                select: 'name email avatar status accountStatus role employeeId',
                populate: { path: 'role', select: 'name' }
            })
            .populate('roleId', 'name')
            .populate('designationId', 'name')
            .lean();

        // Also fetch all teams in this company to attach assigned team info
        const { Team } = await import('../../teams/team.model.js');
        const allTeams = await Team.find({ companyId: compId, isArchived: false })
            .select('name leadId managerIds memberIds')
            .lean();

        const searchRegex = search && search.trim() ? new RegExp(escapeRegex(search.trim()), 'i') : null;
        const results: any[] = [];

        for (const m of members) {
            const u = m.userId as any;
            if (!u) continue;

            const name = u.name || '';
            const email = u.email || '';
            const empId = u.employeeId || (m as any).employeeId || '';
            const deptName = (m.designationId as any)?.name || (m as any).departmentName || '';

            if (searchRegex) {
                const matches = searchRegex.test(name) || searchRegex.test(email) || searchRegex.test(empId);
                if (!matches) continue;
            }

            // Determine current effective role
            let roleName = 'EMPLOYEE';
            if (u.role?.name) {
                roleName = u.role.name;
            } else if (typeof u.role === 'string') {
                roleName = u.role;
            } else if (m.roleId && (m.roleId as any).name) {
                roleName = (m.roleId as any).name;
            } else if (m.memberType) {
                roleName = m.memberType;
            }

            // Find assigned teams
            const uIdStr = String(u._id);
            const assignedTeams = allTeams.filter((t: any) => {
                const isLead = t.leadId && String(t.leadId) === uIdStr;
                const isManager = (t.managerIds || []).some((mid: any) => String(mid) === uIdStr);
                const isMember = (t.memberIds || []).some((mid: any) => String(mid) === uIdStr);
                return isLead || isManager || isMember;
            }).map((t: any) => ({
                id: t._id,
                name: t.name,
                isLead: Boolean(t.leadId && String(t.leadId) === uIdStr),
                isManager: Boolean((t.managerIds || []).some((mid: any) => String(mid) === uIdStr)),
            }));

            results.push({
                memberId: m._id,
                userId: u._id,
                name,
                email,
                avatar: u.avatar || null,
                employeeId: empId,
                role: roleName.toUpperCase(),
                memberType: m.memberType,
                department: deptName,
                assignedTeams,
                accountStatus: u.accountStatus || u.status || m.status || 'ACTIVE',
                status: m.status || 'ACTIVE',
            });
        }

        return results;
    }

    /**
     * Change user role between EMPLOYEE and MANAGER (or other supported company roles)
     * Keeps user accounts unified - no duplicate accounts created!
     */
    static async changeUserRole(
        companyId: string,
        targetUserId: string,
        newRole: string,
        actorId: string,
        options: import('../../manager/services/manager-lifecycle.service').PromoteOptions = {}
    ) {
        // Centralized member resolution: accepts either User _id or CompanyMember _id.
        const resolved = await MemberResolutionService.resolveActiveMember(companyId, targetUserId);

        const targetRoleUpper = newRole.trim().toUpperCase();
        if (!['EMPLOYEE', 'MANAGER'].includes(targetRoleUpper)) {
            throw new Error('Unsupported role assignment. Supported roles: EMPLOYEE, MANAGER');
        }

        const user = await User.findById(new Types.ObjectId(resolved.userId));
        if (!user) {
            throw new Error('User record not found');
        }

        const oldMemberType = resolved.member.memberType;

        // One implementation for every entry point (PR 6C): memberType, the account role,
        // permissions, assignments and the audit entry change together or not at all.
        const { ManagerLifecycleService } = await import('../../manager/services/manager-lifecycle.service.js');
        if (targetRoleUpper === 'MANAGER') {
            await ManagerLifecycleService.promote(companyId, resolved.userId, actorId, { ...options, updateAccountRole: true });
        } else {
            await ManagerLifecycleService.demote(companyId, resolved.userId, actorId, 'Role changed to Employee', { updateAccountRole: true });
        }

        try {
            const redis = getRedisClient();
            if (redis) {
                await redis.del(
                    `session:${resolved.userId}`,
                    `user:${resolved.userId}`,
                    `worksphere:cache:member:${companyId}:${resolved.userId}`,
                    `worksphere:cache:module_access:${companyId}:${resolved.userId}`
                ).catch(() => {});
            }
        } catch {}

        try {
            const io = getSocketServer();
            if (io) {
                io.to(`user:${resolved.userId}`).emit('user:role_updated', {
                    companyId,
                    userId: resolved.userId,
                    oldRole: oldMemberType,
                    newRole: targetRoleUpper,
                    timestamp: Date.now(),
                });
                io.to(`company:${companyId}`).emit('company:user_role_updated', {
                    companyId,
                    userId: resolved.userId,
                    oldRole: oldMemberType,
                    newRole: targetRoleUpper,
                    timestamp: Date.now(),
                });
            }
        } catch {}

        return {
            success: true,
            userId: resolved.userId,
            newRole: targetRoleUpper,
            message: `User role successfully updated to ${targetRoleUpper}`,
        };
    }
}
