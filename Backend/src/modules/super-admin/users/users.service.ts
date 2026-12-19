import { Types } from 'mongoose';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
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
import { randomInt } from 'crypto';
import { hashPassword } from '../../../utils/password';
import { sendPlatformEmail } from '../shared/platform-messaging';
import { computeEffectivePermissions } from '../../permissions/effective-permissions';

const STRONG_PASSWORD = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/];

/** 14-char temporary password that always meets the strong-password rules. */
function generateTemporaryPassword(): string {
    const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%&*?'];
    const all = sets.join('');
    const chars = sets.map((set) => set[randomInt(set.length)]);
    while (chars.length < 14) chars.push(all[randomInt(all.length)]);
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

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
            const regex = new RegExp(filters.search.trim(), 'i');
            query.$or = [{ name: regex }, { email: regex }];
        }

        const sort: any = {};
        sort[pagination.sortBy] = pagination.sortOrder === 'asc' ? 1 : -1;

        const [users, total] = await Promise.all([
            User.find(query)
                .select('-password -grantedPermissions -revokedPermissions')
                .populate('role', 'name')
                .populate('companyId', 'name slug domain status')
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
            role: u.role ? (typeof u.role === 'object' ? u.role.name : u.role) : 'MEMBER',
            company: u.companyId
                ? {
                      id: u.companyId._id,
                      name: u.companyId.name,
                      slug: u.companyId.slug,
                      status: u.companyId.status,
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
     * Get single user profile details safely.
     */
    public static async getUserDetails(userId: string) {
        if (!Types.ObjectId.isValid(userId)) {
            throw AppError.badRequest('Invalid user ID');
        }

        const user = await User.findById(userId)
            .select('-password')
            .populate('role', 'name')
            .populate('companyId', 'name slug domain status')
            .lean();

        if (!user) {
            throw AppError.notFound('User not found');
        }

        // Fetch last active session or last activity
        const lastSession = await AuthSession.findOne({ userId: new Types.ObjectId(userId) })
            .sort({ lastUsedAt: -1 })
            .lean();

        return {
            id: user._id,
            name: user.name,
            email: user.email,
            role: (user.role as any)?.name || 'MEMBER',
            company: user.companyId
                ? {
                      id: (user.companyId as any)._id,
                      name: (user.companyId as any).name,
                      slug: (user.companyId as any).slug,
                      status: (user.companyId as any).status,
                  }
                : null,
            status: user.status,
            isActive: user.isActive,
            mfaEnabled: user.mfaEnabled,
            mustChangePassword: user.mustChangePassword,
            lastActive: lastSession?.lastUsedAt || user.updatedAt,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
        };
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

        return {
            userId,
            roleName,
            baseRolePermissions,
            grantedPermissions,
            revokedPermissions,
            effectivePermissions,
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
        const temporaryPassword = provided || generateTemporaryPassword();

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
                    { _id: user.companyId },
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
                    { _id: user.companyId },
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
