import { User } from '../modules/users/user.model';
import { AuthContextCache } from './auth-context-cache.service';

/**
 * Super Admin tokens used to skip every database check, so a Super Admin who
 * was deactivated or deleted kept full platform access until the token
 * expired. This verifies the account is still active (cached briefly, and
 * evicted on any write to the user, like the other auth lookups).
 */
export const SuperAdminStatusService = {
    async isActive(userId: string | undefined): Promise<boolean> {
        if (!userId) return false;
        let user: any = AuthContextCache.getUser(String(userId));
        if (!user) {
            try {
                user = await (User.findById(userId, 'isActive isDeleted status accountStatus mustChangePassword companyId role', { lean: true }) as any)
                    .populate('role', 'name');
            } catch {
                return false; // invalid id, etc.
            }
            if (user) AuthContextCache.setUser(String(userId), user);
        }
        return (
            !!user &&
            !!user.isActive &&
            !user.isDeleted &&
            user.status !== 'SUSPENDED' &&
            user.status !== 'DEACTIVATED' &&
            user.accountStatus !== 'SUSPENDED'
        );
    },
};
