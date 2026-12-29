import { Types } from 'mongoose';
import { isAdminRoleName } from '../../permissions/effective-permissions';
import { Project, ProjectInCharge, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { TeamAccessService } from '../../manager/services/team-access.service';
import { MANAGER_PERMISSIONS } from '../../manager/constants/manager.constants';

export interface EscalationUser {
    userId: string;
    companyId: string;
    role: string;
}

/**
 * Whose escalations someone may see: `null` for the whole company (Company Admins), otherwise
 * the people in the manager's scope and on the projects they run. A suspended manager, or one
 * without the "Escalations" manager permission, sees only cases assigned to them.
 */
export class EscalationAccess {
    static async employeeIds(user: EscalationUser): Promise<string[] | null> {
        if (isAdminRoleName(user.role)) return null;
        const scope = await TeamAccessService.resolveScope(user.companyId, user.userId, user.role);
        if (scope.isSuspended || !scope.permissions.includes(MANAGER_PERMISSIONS.ESCALATIONS_VIEW)) return [];

        const inCharge = await ProjectInCharge.find({ userId: new Types.ObjectId(user.userId) }).select('projectId').lean();
        const projects = inCharge.length === 0 ? [] : await Project.find({
            _id: { $in: inCharge.map((entry) => entry.projectId) }, companyId: new Types.ObjectId(user.companyId),
        }).select('_id').lean();
        const members = projects.length === 0 ? [] : await ProjectTeamMember.find({
            projectId: { $in: projects.map((project) => project._id) },
        }).select('userId').lean();

        const ids = new Set([...scope.allAccessibleEmployeeIds, ...members.map((m) => m.userId)].filter(Boolean).map(String));
        ids.delete(String(user.userId));
        return [...ids];
    }

    /** Condition for case queries: `{}` for the whole company. */
    static async caseFilter(user: EscalationUser): Promise<Record<string, unknown>> {
        const ids = await this.employeeIds(user);
        if (ids === null) return {};
        return {
            $or: [
                { assignedManager: new Types.ObjectId(user.userId) },
                { employeeId: { $in: ids.map((id) => new Types.ObjectId(id)) } },
            ],
        };
    }

    /** Condition for violation events, which are not assigned to anyone. */
    static async eventFilter(user: EscalationUser): Promise<Record<string, unknown>> {
        const ids = await this.employeeIds(user);
        return ids === null ? {} : { employeeId: { $in: ids.map((id) => new Types.ObjectId(id)) } };
    }

    /** Whether one case is in scope: assigned to them, or about one of their people. */
    static async includes(user: EscalationUser, escalationCase: { employeeId?: unknown; assignedManager?: unknown }): Promise<boolean> {
        const idOf = (value: any) => String(value?._id ?? value ?? '');
        if (isAdminRoleName(user.role) || idOf(escalationCase.assignedManager) === user.userId) return true;
        return (await this.employeeIds(user))!.includes(idOf(escalationCase.employeeId));
    }
}
export default EscalationAccess;
