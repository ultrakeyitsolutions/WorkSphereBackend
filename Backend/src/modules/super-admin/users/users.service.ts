import { Types } from 'mongoose';
import mongoose from 'mongoose';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import CompanyRole from '../../companyadmin/invitations/roles/company-role.model';
import Designation from '../../companyadmin/invitations/designation/designation.model';
import { Department } from '../../organization/department.model';
import { Team } from '../../teams/team.model';
import { MemberService } from '../../companyadmin/members/member.service';
import { getRedisClient } from '../../../config/redis';
import {
    buildWorkLocation,
    escapeRegex,
    formatCompanyProfileRef,
    resolveMemberOrganizationContext,
    validateAvatarUrl,
    validatePhoneNumber,
    validateProfileName,
} from '../../users/profile-enrichment.util';
import { Project, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Task } from '../../tasks/task.model';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import { TimeTracking } from '../../task-tracking/time-tracking.model';
import { AuditLog } from '../../audit-logs/audit-log.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AuthSession } from '../../auth/session/auth-session.model';
import { SessionService } from '../../auth/session/session.service';
import { getSocketServer } from '../../../sockets/socket-server';
import { PaginationParams, PaginatedResult, buildPaginationMeta } from '../shared/pagination.util';
import { UserStatisticsData, UserEffectivePermissionsData } from './users.types';
import { AppError } from '../../../utils/AppError';
import { SuperAdminNotificationService } from '../notifications/super-admin-notification.service';
import { generateTemporaryPassword } from '../../../utils/temporary-password';
import { CompanySecurityPolicyService } from '../../companyadmin/settings/company-security-policy.service';
import { hashPassword } from '../../../utils/password';
import { getRuleMode } from '../../access-control/access-rules';
import { COMPANY_MEMBER_PERMISSIONS_RULE, resolveOverrides } from '../../access-control/membership-permissions';
import { sendPlatformEmail } from '../shared/platform-messaging';
import { computeEffectivePermissions } from '../../permissions/effective-permissions';

const STRONG_PASSWORD = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/];

export class SuperAdminUsersService {
    /**
     * List all platform users with pagination and filtering.
     */
    public static async listUsers(
        pagination: PaginationParams,
        filters: { search?: string; companyId?: string; role?: string; status?: string }
    ): Promise<PaginatedResult<any>> {
        const query: any = { status: { $ne: 'DEACTIVATED' } };

        if (filters.status) {
            if (filters.status.toUpperCase() === 'ALL') {
                delete query.status;
            } else {
                query.status = filters.status.toUpperCase();
            }
        }

        if (filters.companyId && Types.ObjectId.isValid(filters.companyId)) {
            query.companyId = new Types.ObjectId(filters.companyId);
        }

        if (filters.search) {
            const regex = new RegExp(escapeRegex(filters.search.trim()), 'i');
            query.$or = [{ name: regex }, { email: regex }];
        }

        const sort: any = {};
        sort[pagination.sortBy] = pagination.sortOrder === 'asc' ? 1 : -1;

        const [users, total] = await Promise.all([
            User.find(query)
                .select('-password -grantedPermissions -revokedPermissions')
                .populate('role', 'name')
                .populate('companyId', 'name slug domain status logoUrl industry size')
                .sort(sort)
                .skip(pagination.skip)
                .limit(pagination.limit)
                .lean(),
            User.countDocuments(query),
        ]);

        let items = users.map((u: any) => ({
            id: u._id,
            name: u.name,
            email: u.email,
            phoneNumber: u.phoneNumber || null,
            avatar: u.avatar || null,
            role: u.role ? (typeof u.role === 'object' ? u.role.name : u.role) : 'MEMBER',
            company: u.companyId
                ? {
                      id: u.companyId._id,
                      name: u.companyId.name,
                      slug: u.companyId.slug,
                      status: u.companyId.status,
                      logoUrl: u.companyId.logoUrl || null,
                  }
                : null,
            status: u.status,
            isActive: u.isActive,
            mfaEnabled: u.mfaEnabled,
            mustChangePassword: u.mustChangePassword,
            createdAt: u.createdAt,
            updatedAt: u.updatedAt,
        }));

        if (filters.role) {
            items = items.filter((u) => u.role.toLowerCase() === filters.role?.toLowerCase());
        }

        return {
            items,
            pagination: buildPaginationMeta(total, pagination.page, pagination.limit),
        };
    }

    /**
     * Get single user profile details safely, enriched with company & organization metadata.
     */
    public static async getUserDetails(userId: string) {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const user: any = await User.findById(userId)
            .select('-password')
            .populate('role', 'name')
            .populate(
                'companyId',
                'name slug logoUrl size industry domain status address city state postalCode country timezone companyEmail companyPhone website'
            )
            .lean();

        if (!user) {
            throw AppError.notFound('User not found');
        }

        // Fetch last active session
        const lastSession = await AuthSession.findOne({ userId: new Types.ObjectId(userId) })
            .sort({ lastUsedAt: -1 })
            .lean();

        const companyObj = user.companyId && typeof user.companyId === 'object' ? user.companyId : null;
        const companyId = companyObj?._id || user.companyId || null;

        // Fetch CompanyMember record + org context safely (won't break unit tests mocking only User/AuthSession)
        let member: any = null;
        let orgContext: {
            departments: any[];
            primaryDepartment: any | null;
            teams: any[];
            reportingManager: any | null;
        } = { departments: [], primaryDepartment: null, teams: [], reportingManager: null };

        if (companyId && mongoose.connection.readyState === 1) {
            try {
                member = await CompanyMember.findOne({
                    userId: new Types.ObjectId(userId),
                    companyId: new Types.ObjectId(String(companyId)),
                })
                    .populate('roleId', 'name')
                    .populate('designationId', 'name')
                    .lean();

                orgContext = await resolveMemberOrganizationContext(
                    companyId,
                    userId,
                    member?._id || null
                );
            } catch {
                // Keep base user details if org lookup fails in isolated environments
            }
        }

        const companySummary = formatCompanyProfileRef(companyObj);
        const workLocation = buildWorkLocation(companyObj);
        const roleName = (user.role as any)?.name || 'MEMBER';

        return {
            id: user._id,
            name: user.name,
            email: user.email,
            phoneNumber: user.phoneNumber || null,
            phone: user.phoneNumber || null,
            avatar: user.avatar || null,
            role: roleName,
            company: companySummary
                ? {
                      id: companySummary.id,
                      name: companySummary.name,
                      slug: companySummary.slug,
                      status: companySummary.status,
                      logoUrl: companySummary.logoUrl,
                      size: companySummary.size,
                      industry: companySummary.industry,
                      domain: companySummary.domain,
                      companyEmail: companySummary.companyEmail,
                      companyPhone: companySummary.companyPhone,
                      website: companySummary.website,
                      address: companySummary.address,
                      city: companySummary.city,
                      state: companySummary.state,
                      postalCode: companySummary.postalCode,
                      country: companySummary.country,
                      timezone: companySummary.timezone,
                  }
                : null,
            workLocation,
            memberId: member?._id ? String(member._id) : null,
            memberType: member?.memberType || null,
            companyRole: member?.roleId
                ? { id: String(member.roleId._id || member.roleId), name: member.roleId.name || null }
                : null,
            designationId: member?.designationId?._id ? String(member.designationId._id) : null,
            designation: member?.designationId?.name || null,
            department: orgContext.primaryDepartment?.name || null,
            departments: orgContext.departments,
            primaryDepartment: orgContext.primaryDepartment,
            teams: orgContext.teams,
            reportingManager: orgContext.reportingManager,
            biometricId: member?.biometricId || null,
            joinedAt: member?.joinedAt || null,
            leftAt: member?.leftAt || null,
            memberStatus: member?.status || null,
            status: user.status,
            accountStatus: user.accountStatus || user.status,
            isActive: user.isActive,
            mfaEnabled: user.mfaEnabled,
            mustChangePassword: user.mustChangePassword,
            lastActive: lastSession?.lastUsedAt || user.updatedAt,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
        };
    }

    /**
     * Get company-scoped dropdown options (roles, designations, departments, teams, managers)
     * for editing a user's profile from Super Admin.
     */
    public static async getUserEditOptions(userId: string) {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }
        const user: any = await User.findById(userId).select('companyId').lean();
        if (!user) throw AppError.notFound('User not found');
        if (!user.companyId) {
            return { roles: [], designations: [], departments: [], teams: [], members: [] };
        }
        const cObjId = new Types.ObjectId(String(user.companyId));
        const [roles, designations, departments, teams, members] = await Promise.all([
            CompanyRole.find({ companyId: cObjId, isActive: true }).select('name').sort({ name: 1 }).lean(),
            Designation.find({ companyId: cObjId, isActive: true }).select('name').sort({ name: 1 }).lean(),
            Department.find({ companyId: cObjId, status: { $ne: 'ARCHIVED' } }).select('name code').sort({ name: 1 }).lean(),
            Team.find({ companyId: cObjId, isArchived: { $ne: true } }).select('name code').sort({ name: 1 }).lean(),
            CompanyMember.find({ companyId: cObjId, status: 'ACTIVE' })
                .select('userId designationId')
                .populate('userId', 'name email avatar')
                .populate('designationId', 'name')
                .lean(),
        ]);

        return {
            roles: roles.map((r: any) => ({ id: String(r._id), name: r.name })),
            designations: designations.map((d: any) => ({ id: String(d._id), name: d.name })),
            departments: departments.map((d: any) => ({ id: String(d._id), name: d.name, code: d.code || null })),
            teams: teams.map((t: any) => ({ id: String(t._id), name: t.name, code: t.code || null })),
            members: members
                .filter((m: any) => m.userId && String(m.userId._id) !== String(userId))
                .map((m: any) => ({
                    id: String(m._id),
                    userId: String(m.userId._id),
                    name: m.userId.name,
                    email: m.userId.email,
                    avatar: m.userId.avatar || null,
                    designation: m.designationId?.name || null,
                })),
        };
    }

    /**
     * Edit a user profile across any company (Super Admin).
     * - Member with CompanyMember record: edits personal + employment + org fields.
     * - Company Admin: edits permitted profile fields (+ member fields if linked).
     * - Super Admin: edits name, email, phoneNumber, avatar only (never deactivates self).
     */
    public static async updateUser(userId: string, data: any, actorUserId: string) {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const user = await User.findById(userId).populate('role', 'name');
        if (!user) {
            throw AppError.notFound('User not found');
        }

        const roleName = String((user.role as any)?.name || '').toUpperCase();
        const isTargetSuperAdmin = roleName === 'SUPER_ADMIN';
        const companyId = user.companyId ? String(user.companyId) : null;

        // Check if this user has a CompanyMember document in their company
        const member =
            !isTargetSuperAdmin && companyId
                ? await CompanyMember.findOne({ userId: user._id, companyId: user.companyId }).lean()
                : null;

        if (member && companyId) {
            // Reuse MemberService.updateMember for consistent validation, tenant isolation,
            // org/team/manager sync, cache invalidation, and audit logging.
            const memberPayload: Record<string, any> = {};
            const allowedKeys = [
                'name',
                'email',
                'phoneNumber',
                'avatar',
                'roleId',
                'designationId',
                'biometricId',
                'memberType',
                'joinedAt',
                'departmentId',
                'teamIds',
                'reportingManagerId',
                'status',
            ];
            for (const key of allowedKeys) {
                if (data[key] !== undefined) memberPayload[key] = data[key];
            }
            if (Object.keys(memberPayload).length === 0) {
                throw AppError.badRequest('No valid profile fields provided for update');
            }
            await MemberService.updateMember(companyId, String(member._id), memberPayload, actorUserId);
            return this.getUserDetails(userId);
        }

        // Direct User update (Super Admin, or Company Admin without a CompanyMember record)
        const updateFields: Record<string, any> = {};
        if (data.name !== undefined) {
            updateFields.name = validateProfileName(data.name);
        }
        if (data.phoneNumber !== undefined) {
            updateFields.phoneNumber = validatePhoneNumber(data.phoneNumber);
        }
        if (data.avatar !== undefined) {
            updateFields.avatar = validateAvatarUrl(data.avatar);
        }
        if (data.email !== undefined && data.email !== null && String(data.email).trim() !== '') {
            const normalizedEmail = String(data.email).trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
                throw AppError.badRequest('Invalid email format');
            }
            const existing = await User.findOne({ email: normalizedEmail, _id: { $ne: user._id } }).lean();
            if (existing) {
                throw AppError.conflict('Email is already used by another user');
            }
            updateFields.email = normalizedEmail;
        }

        const hasStatusChange =
            !isTargetSuperAdmin &&
            data.status !== undefined &&
            data.status !== null &&
            String(data.status).trim() !== '' &&
            String(data.status).trim().toUpperCase() !== user.status;

        if (Object.keys(updateFields).length === 0 && !hasStatusChange) {
            throw AppError.badRequest('No valid profile fields provided for update');
        }

        if (Object.keys(updateFields).length > 0) {
            await User.updateOne({ _id: user._id }, { $set: updateFields });
        }

        if (hasStatusChange) {
            await this.updateUserStatus(userId, String(data.status), actorUserId);
        }

        try {
            const redis = getRedisClient();
            if (redis) {
                const keys = [`user:${userId}`];
                if (companyId) keys.push(`worksphere:cache:member:${companyId}:${userId}`);
                await redis.del(...keys).catch(() => {});
            }
        } catch {}

        await AuditLogService.log({
            action: AuditAction.COMPANY_UPDATED,
            actorId: actorUserId,
            targetUserId: userId,
            companyId,
            success: true,
            description: `Super Admin updated profile for ${user.email}: ${Object.keys(updateFields).concat(hasStatusChange ? ['status'] : []).join(', ')}`,
            metadata: { changedFields: Object.keys(updateFields).concat(hasStatusChange ? ['status'] : []) },
        }).catch(() => {});

        return this.getUserDetails(userId);
    }

    /**
     * Get user statistics across platform.
     */
    public static async getUserStatistics(userId: string): Promise<UserStatisticsData> {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const uId = new Types.ObjectId(userId);

        const [
            createdProjects,
            assignedProjects,
            totalTasks,
            completedTasks,
            inProgressTasks,
            timeTrackingAgg,
            attendanceCount,
            activeCheckIn,
        ] = await Promise.all([
            Project.countDocuments({ createdById: uId, deletedAt: null }),
            ProjectTeamMember.countDocuments({ userId: uId }),
            Task.countDocuments({ assignedToId: uId }),
            Task.countDocuments({ assignedToId: uId, progress: 100 }),
            Task.countDocuments({ assignedToId: uId, progress: { $gt: 0, $lt: 100 } }),
            TimeTracking.aggregate([
                { $match: { userId: uId } },
                { $group: { _id: null, totalSeconds: { $sum: '$workedSeconds' } } },
            ]),
            Attendance.countDocuments({ userId: uId }),
            Attendance.findOne({ userId: uId, status: AttendanceStatus.CHECKED_IN }),
        ]);

        const totalWorkedHours = timeTrackingAgg.length > 0
            ? Math.round((timeTrackingAgg[0].totalSeconds / 3600) * 10) / 10
            : 0;

        return {
            userId,
            projects: {
                total: createdProjects + assignedProjects,
                created: createdProjects,
                assigned: assignedProjects,
            },
            tasks: {
                total: totalTasks,
                completed: completedTasks,
                inProgress: inProgressTasks,
            },
            timesheet: {
                totalWorkedHours,
            },
            attendance: {
                totalRecords: attendanceCount,
                checkedIn: !!activeCheckIn,
            },
        };
    }

    /**
     * Get user activity feed from AuditLog.
     */
    public static async getUserActivity(
        userId: string,
        pagination: PaginationParams
    ): Promise<PaginatedResult<any>> {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const uId = new Types.ObjectId(userId);
        const query = {
            $or: [{ actorId: uId }, { targetUserId: uId }],
        };

        const [logs, total] = await Promise.all([
            AuditLog.find(query)
                .sort({ createdAt: -1 })
                .skip(pagination.skip)
                .limit(pagination.limit)
                .lean(),
            AuditLog.countDocuments(query),
        ]);

        const items = logs.map((log: any) => ({
            id: log._id,
            action: log.action,
            actorId: log.actorId,
            actorEmail: log.actorEmail,
            actorRole: log.actorRole,
            targetUserId: log.targetUserId,
            targetEmail: log.targetEmail,
            companyId: log.companyId,
            companyName: log.companyName,
            metadata: log.metadata,
            ipAddress: log.ipAddress,
            userAgent: log.userAgent,
            success: log.success,
            description: log.description,
            createdAt: log.createdAt,
        }));

        return {
            items,
            pagination: buildPaginationMeta(total, pagination.page, pagination.limit),
        };
    }

    /**
     * Get effective permissions for a user.
     */
    public static async getUserPermissions(userId: string): Promise<UserEffectivePermissionsData> {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const user = await User.findById(userId)
            .populate({
                path: 'role',
                populate: { path: 'permissions', select: 'name' },
            })
            .populate('grantedPermissions', 'name')
            .populate('revokedPermissions', 'name')
            .lean();

        if (!user) {
            throw AppError.notFound('User not found');
        }

        const { roleName: resolvedRoleName, baseRolePermissions, grantedPermissions, revokedPermissions, effectivePermissions } =
            computeEffectivePermissions(user);
        const roleName = resolvedRoleName || 'MEMBER';

        // PR 10A: what applies in each organization (company-specific storage, rule
        // company-member-permissions in that organization's mode). Read only; one query.
        const memberships: any[] = await CompanyMember.find(
            { userId: new Types.ObjectId(userId) },
            'companyId status grantedPermissions revokedPermissions permissionVersion'
        ).populate('companyId', 'name').lean();
        const marked = Boolean((user as any).membershipPermissionsSince);
        const account = { granted: grantedPermissions, revoked: revokedPermissions };
        const organizations = memberships.map((m) => {
            const companyId = String(m.companyId?._id ?? m.companyId);
            const own = m.permissionVersion ? { granted: m.grantedPermissions || [], revoked: m.revokedPermissions || [], version: m.permissionVersion, marked } : null;
            const enforced = getRuleMode(COMPANY_MEMBER_PERMISSIONS_RULE, companyId) === 'enforce';
            const isHome = String((user as any).companyId || '') === companyId;
            const lists = resolveOverrides(enforced ? 'company' : 'account', account, enforced || marked ? own : null, isHome);
            return {
                companyId,
                companyName: m.companyId?.name ?? null,
                memberStatus: m.status ?? null,
                isHomeCompany: isHome,
                storage: (lists.source === 'MEMBERSHIP' ? 'MEMBERSHIP' : 'ACCOUNT') as 'MEMBERSHIP' | 'ACCOUNT',
                source: lists.source,
                grantedPermissions: lists.granted,
                revokedPermissions: lists.revoked,
            };
        });

        return {
            userId,
            roleName,
            baseRolePermissions,
            grantedPermissions,
            revokedPermissions,
            effectivePermissions,
            organizations,
        };
    }

    /**
     * Updates user status (ACTIVE, INACTIVE, SUSPENDED) with synchronization.
     */
    /**
     * Signs a user out everywhere: revokes every refresh session and drops live
     * sockets. (Already-issued access tokens expire on their own within 15 min.)
     */
    public static async forceLogout(userId: string, actorUserId: string) {
        if (!Types.ObjectId.isValid(userId)) throw AppError.badRequest('Invalid user ID');
        const user = await User.findById(userId).select('email companyId').lean();
        if (!user) throw AppError.notFound('User not found');

        const revoked = await SessionService.revokeAllUserSessions(userId);
        getSocketServer()?.in(`user:${userId}`).disconnectSockets(true);

        await AuditLogService.log({
            action: AuditAction.ALL_SESSIONS_REVOKED,
            actorId: actorUserId,
            targetUserId: userId,
            companyId: (user as any).companyId ? String((user as any).companyId) : null,
            success: true,
            description: `Super Admin signed out ${(user as any).email} from all devices (${revoked} sessions)`,
        });
        return { revokedSessions: revoked };
    }

    /**
     * Sets a temporary password for any non-Super-Admin user. The user must pick
     * a new one at next sign-in, and every existing session is ended.
     * When no password is given, a strong one is generated and returned once.
     */
    public static async resetUserPassword(
        userId: string,
        actorUserId: string,
        opts: { password?: string; sendEmail?: boolean }
    ) {
        if (!Types.ObjectId.isValid(userId)) throw AppError.badRequest('Invalid user ID');
        if (userId === actorUserId) throw AppError.badRequest('Use Change password to update your own password.');

        const user = await User.findById(userId).populate('role');
        if (!user) throw AppError.notFound('User not found');
        const roleName = (user.role as any)?.name || '';
        if (roleName === 'SUPER_ADMIN') throw AppError.forbidden("Super Admin passwords can't be reset here.");

        const provided = opts.password?.trim();
        if (provided && (provided.length < 8 || !STRONG_PASSWORD.every((r) => r.test(provided)))) {
            throw AppError.badRequest('Password needs 8+ characters with upper and lower case letters, a number and a symbol.');
        }
        const minLength = await CompanySecurityPolicyService.minPasswordLengthFor(user);
        if (provided) CompanySecurityPolicyService.assertLength(provided, minLength);
        const temporaryPassword = provided || generateTemporaryPassword(minLength);

        user.password = await hashPassword(temporaryPassword);
        (user as any).mustChangePassword = true;
        await user.save();

        const revoked = await SessionService.revokeAllUserSessions(userId);
        getSocketServer()?.in(`user:${userId}`).disconnectSockets(true);

        let emailed = false;
        if (opts.sendEmail && user.email) {
            const result = await sendPlatformEmail({
                to: [user.email],
                subject: 'Your WorkSphere password was reset',
                title: 'Your password was reset',
                message:
                    `Hi ${user.name || 'there'},

A platform administrator reset your password. ` +
                    `Sign in with this temporary password, then choose a new one:

${temporaryPassword}

` +
                    `If you didn't expect this, contact your company administrator.`,
                actionUrl: '/auth/login',
                actionLabel: 'Sign in',
                companyId: user.companyId ? String(user.companyId) : null,
                category: 'password-reset',
            });
            emailed = result.sent > 0;
        }

        await AuditLogService.log({
            action: AuditAction.PASSWORD_RESET,
            actorId: actorUserId,
            targetUserId: userId,
            targetEmail: user.email,
            companyId: user.companyId ? String(user.companyId) : null,
            success: true,
            description: `Super Admin reset the password of ${user.email}${emailed ? ' (emailed)' : ''}; ${revoked} sessions ended`,
        });

        return {
            // Only echo a password the Super Admin didn't type themselves.
            temporaryPassword: provided ? null : temporaryPassword,
            emailed,
            revokedSessions: revoked,
        };
    }

    public static async updateUserStatus(userId: string, status: string, actorUserId: string) {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const validStatuses = ['ACTIVE', 'INACTIVE', 'SUSPENDED'];
        const normalized = status ? status.toUpperCase() : '';
        if (!validStatuses.includes(normalized)) {
            throw AppError.badRequest(`Invalid status: ${status}. Must be one of ${validStatuses.join(', ')}`);
        }

        if (userId === actorUserId) {
            throw AppError.badRequest("You can't change your own account status.");
        }

        const user = await User.findById(userId).populate('role');
        if (!user) {
            throw AppError.notFound('User not found');
        }

        const isActive = normalized === 'ACTIVE';
        user.status = normalized as any;
        user.isActive = isActive;
        if (isActive) {
            user.isDeleted = false;
            user.accountStatus = 'ACTIVE';
            user.deletedAt = null;
            user.deletedBy = null;
            user.deletionReason = null;
            user.restoredAt = new Date();
            user.restoredBy = actorUserId as any;
        } else if (normalized === 'SUSPENDED') {
            user.accountStatus = 'SUSPENDED';
        }
        await user.save();

        if (!isActive) {
            await SessionService.revokeAllUserSessions(String(user._id)).catch(() => {});
            // Drop live connections too, so open tabs stop receiving data right away.
            getSocketServer()?.in(`user:${String(user._id)}`).disconnectSockets(true);
        }

        // If this user is an admin of a company, synchronize company status
        const roleName = (user.role as any)?.name;
        if ((roleName === 'COMPANY_ADMIN' || roleName === 'Admin') && user.companyId) {
            if (isActive) {
                await Company.updateOne(
                    { _id: user.companyId, status: { $ne: 'DELETED' } },
                    {
                        $set: {
                            status: 'ACTIVE',
                            isActive: true,
                            activatedAt: new Date(),
                            activatedBy: actorUserId as any,
                        },
                        $unset: {
                            suspendedAt: 1,
                            suspendedBy: 1,
                            suspensionReason: 1,
                        }
                    }
                );
            } else if (normalized === 'SUSPENDED') {
                await Company.updateOne(
                    { _id: user.companyId, status: { $ne: 'DELETED' } },
                    {
                        $set: {
                            status: 'SUSPENDED',
                            isActive: false,
                            suspendedAt: new Date(),
                            suspendedBy: actorUserId as any,
                            suspensionReason: 'Company Admin suspended by Super Admin',
                        }
                    }
                );
            }
        }

        if (user.companyId) {
            await CompanyMember.updateOne(
                { userId: user._id, companyId: user.companyId },
                { $set: { status: normalized } }
            );
        }

        await AuditLogService.log({
            action: isActive ? AuditAction.USER_ACTIVATED : AuditAction.USER_DEACTIVATED,
            actorId: actorUserId,
            targetUserId: String(user._id),
            companyId: user.companyId ? String(user.companyId) : null,
            success: true,
            description: `Super Admin updated user ${user.email} status to ${normalized}`,
        });

        // Dispatch SuperAdmin notification if a SuperAdmin was modified
        if (roleName === 'SUPER_ADMIN') {
            SuperAdminNotificationService.dispatch({
                type: 'SUPERADMIN_ROLE_CHANGED',
                priority: 'CRITICAL',
                actorId: actorUserId,
                eventId: `sa_role_change_${user._id}_${Date.now()}`,
                metadata: {
                    targetEmail: user.email,
                    action: normalized === 'ACTIVE' ? 'SuperAdmin activated' : `SuperAdmin ${normalized.toLowerCase()}`,
                    updatedAt: new Date().toISOString(),
                },
            }).catch(() => {});
        }

        // Check if company has no active administrators remaining
        if (!isActive && user.companyId && (roleName === 'COMPANY_ADMIN' || roleName === 'Admin')) {
            User.countDocuments({
                companyId: user.companyId,
                role: user.role,
                isActive: true,
                status: 'ACTIVE',
                _id: { $ne: user._id },
            }).then((activeAdminsCount) => {
                if (activeAdminsCount === 0) {
                    SuperAdminNotificationService.dispatch({
                        type: 'COMPANY_WITHOUT_ACTIVE_ADMIN',
                        priority: 'CRITICAL',
                        companyId: String(user.companyId),
                        actorId: actorUserId,
                        eventId: `no_admin_${user.companyId}_${Date.now()}`,
                        metadata: {
                            reason: `Admin ${user.email} was set to ${normalized}`,
                        },
                    }).catch(() => {});
                }
            }).catch(() => {});
        }

        return {
            id: user._id,
            email: user.email,
            status: user.status,
            isActive: user.isActive,
        };
    }
}
