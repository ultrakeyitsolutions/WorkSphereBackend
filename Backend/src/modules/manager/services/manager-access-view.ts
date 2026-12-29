/**
 * What the signed-in person may do in the Manager Workspace of the session's company (PR 6.1),
 * as GET /manager-access/me returns it. Shared by that route and the access snapshot (PR 11),
 * so both always give the same answer.
 *
 * Only flags, a reason code, permission keys and counts: no ids, names or scope lists.
 */
import { evaluateManagerWorkspace, WorkspaceDenial } from './manager-workspace-access';
import { TeamAccessService } from './team-access.service';
import { ALL_MANAGER_PERMISSION_KEYS } from '../constants/manager.constants';
import { inactiveManagerPermissions } from '../../access-control/manager-identity';
import { ManagerPermissionGate } from '../../access-control/manager-permission-gate';

export interface ManagerAccessView {
    hasAccess: boolean;
    reason: WorkspaceDenial | null;
    isCompanyAdmin: boolean;
    isManager: boolean;
    isSuspended: boolean;
    /** What the workspace will actually allow: nothing when it is closed. */
    permissions: string[];
    /** Manager permissions held outside the workspace (meetings, calendar), while not suspended. */
    managerPermissions: string[];
    /** Permissions no operation uses in the current mode ("Not active yet"). */
    inactive: string[];
    scope: { teams: number; projects: number; employees: number };
}

export async function managerAccessView(companyId: string, userId: string, role: string): Promise<ManagerAccessView> {
    const decision = await evaluateManagerWorkspace(
        { companyId, userId, role },
        { includeFeatureToggle: true, log: false }
    );
    const scope = decision.scope;
    // The workspace may be closed before the scope is read (plan, feature, no grant); the
    // permissions used outside it still depend on the scope (cached: no extra cost when warm).
    const managerScope = scope ?? (await TeamAccessService.resolveScope(companyId, userId, role).catch(() => undefined));
    const isAdmin = !!(scope?.isCompanyAdmin || scope?.isSuperAdmin);
    return {
        hasAccess: decision.allowed,
        reason: decision.reason,
        isCompanyAdmin: isAdmin,
        isManager: !!scope?.isManagerIdentity,
        isSuspended: !!scope?.isSuspended,
        permissions: decision.allowed ? (isAdmin ? [...ALL_MANAGER_PERMISSION_KEYS] : [...(scope?.permissions || [])]) : [],
        managerPermissions: isAdmin || managerScope?.isCompanyAdmin ? [...ALL_MANAGER_PERMISSION_KEYS]
            : managerScope?.isManagerIdentity && !managerScope.isSuspended ? [...(managerScope.permissions || [])] : [],
        inactive: inactiveManagerPermissions(ManagerPermissionGate.mode()),
        scope: decision.allowed && scope ? {
            teams: scope.allTeamIds?.length || 0,
            projects: scope.allAccessibleProjectIds?.length || 0,
            employees: scope.allAccessibleEmployeeIds?.length || 0,
        } : { teams: 0, projects: 0, employees: 0 },
    };
}
