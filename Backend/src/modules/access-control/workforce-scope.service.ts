/**
 * Whose schedule (shifts, leave, calendar events) someone may see in their company.
 *
 *   company  Company Admins and Super Admins: everyone
 *   team     managers holding MANAGER_TEAM_MEMBERS_VIEW: the people in their scope, and themselves
 *   self     everyone else: only themselves
 *
 * Combines what already exists: AdminAccessService (admin of THIS company) and
 * TeamAccessService (manager identity, suspension and assignments).
 */
import { AdminAccessService, SessionUser } from './admin-access.service';
import { TeamAccessService } from '../manager/services/team-access.service';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';

export interface WorkforceScope {
    kind: 'company' | 'team' | 'self';
    userId: string;
    /** null: the whole company. */
    employeeIds: string[] | null;
}

export class WorkforceScopeService {
    static async resolve(user: SessionUser): Promise<WorkforceScope> {
        const userId = String(user.userId);
        if (await AdminAccessService.isCompanyAdmin(user)) return { kind: 'company', userId, employeeIds: null };

        const self: WorkforceScope = { kind: 'self', userId, employeeIds: [userId] };
        if (!user.companyId) return self;
        // A failed lookup narrows to the person themselves; it never widens.
        const scope = await TeamAccessService.resolveScope(String(user.companyId), userId, user.role).catch(() => null);
        if (!scope?.isManagerIdentity || scope.isSuspended || !scope.permissions.includes(MANAGER_PERMISSIONS.TEAM_MEMBERS_VIEW)) return self;
        return { kind: 'team', userId, employeeIds: [...new Set([...scope.allAccessibleEmployeeIds.map(String), userId])] };
    }

    static includes(scope: WorkforceScope, employeeId: string): boolean {
        return scope.employeeIds === null || scope.employeeIds.includes(String(employeeId));
    }
}

export default WorkforceScopeService;
