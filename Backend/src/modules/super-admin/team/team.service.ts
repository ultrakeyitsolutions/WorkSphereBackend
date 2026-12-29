import { AppError } from '../../../utils/AppError';
import { hashPassword } from '../../../utils/password';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { UserMfa } from '../../auth/mfa/mfa-record.model';
import { SessionService } from '../../auth/session/session.service';
import { Role } from '../../roles/role.model';
import { User } from '../../users/user.model';
import { getSocketServer } from '../../../sockets/socket-server';
import { generateTemporaryPassword } from '../../../utils/temporary-password';
import { SuperAdminUsersService } from '../users/users.service';
import { PlatformRole, platformRoleOf } from './platform-access';

const view = (u: any) => ({
    id: String(u._id),
    name: u.name,
    email: u.email,
    platformRole: platformRoleOf(u),
    isActive: Boolean(u.isActive) && u.status === 'ACTIVE',
    mfaEnabled: Boolean(u.mfaEnabled),
    createdAt: u.createdAt,
});

/** The people who run the platform. Only owners reach this (platform-access.ts). */
export class PlatformTeamService {
    private static async roleId() {
        const role = await Role.findOne({ name: 'SUPER_ADMIN' }).select('_id').lean();
        if (!role) throw new Error('The SUPER_ADMIN role is missing: run the seeds.');
        return role._id;
    }

    /** Another member. Nobody changes their own access, so one active owner always remains. */
    private static async other(memberId: string, actorId: string) {
        if (memberId === actorId) throw AppError.badRequest("You can't change your own access. Ask another owner.");
        const user = await User.findOne({ _id: memberId, role: await this.roleId() } as any);
        if (!user) throw AppError.notFound('Team member not found');
        return user;
    }

    static async list() {
        const users = await User.find({ role: await this.roleId(), isDeleted: { $ne: true } } as any).sort({ createdAt: 1 }).lean();
        return users.map(view);
    }

    static async add(input: { name: string; email: string; platformRole: PlatformRole }, actorId: string) {
        const email = input.email.toLowerCase();
        if (await User.exists({ email })) throw AppError.conflict('An account with this email already exists. Use another email for platform work.');
        const temporaryPassword = generateTemporaryPassword();
        const user = await User.create({
            name: input.name,
            email,
            password: await hashPassword(temporaryPassword),
            role: await this.roleId(),
            platformRole: input.platformRole,
            isActive: true,
            status: 'ACTIVE',
            accountStatus: 'ACTIVE',
            mustChangePassword: true,
        } as any);
        await this.audit(actorId, user, `Added ${email} to the platform team as ${input.platformRole}`);
        return { member: view(user), temporaryPassword };
    }

    static async changeRole(memberId: string, platformRole: PlatformRole, actorId: string) {
        const user: any = await this.other(memberId, actorId);
        const from = platformRoleOf(user);
        user.platformRole = platformRole;
        await user.save();
        // Requests use the new role at once; open connections are made again with it.
        getSocketServer()?.in(`user:${memberId}`).disconnectSockets(true);
        await this.audit(actorId, user, `Changed the platform role of ${user.email} from ${from} to ${platformRole}`);
        return view(user);
    }

    static async setActive(memberId: string, active: boolean, actorId: string) {
        await this.other(memberId, actorId);
        await SuperAdminUsersService.updateUserStatus(memberId, active ? 'ACTIVE' : 'INACTIVE', actorId);
        return view(await User.findById(memberId).lean());
    }

    /** Lost password or phone: a new temporary password, and two-factor has to be set up again. */
    static async resetAccess(memberId: string, actorId: string) {
        const user: any = await this.other(memberId, actorId);
        const temporaryPassword = generateTemporaryPassword();
        user.password = await hashPassword(temporaryPassword);
        user.mustChangePassword = true;
        user.mfaEnabled = false;
        await user.save();
        await UserMfa.deleteMany({ userId: user._id });
        await SessionService.revokeAllUserSessions(memberId);
        getSocketServer()?.in(`user:${memberId}`).disconnectSockets(true);
        await this.audit(actorId, user, `Reset the password and two-factor of ${user.email}`);
        return { member: view(user), temporaryPassword };
    }

    private static async audit(actorId: string, target: any, description: string) {
        await AuditLogService.log({
            action: AuditAction.PLATFORM_TEAM_CHANGED,
            actorId,
            targetUserId: String(target._id),
            targetEmail: target.email,
            success: true,
            description,
        });
    }
}
