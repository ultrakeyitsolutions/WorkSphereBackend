/**
 * Who may open the Manager Workspace (PR 6.1): one decision for the API middleware and
 * for the screens, so the two never disagree.
 *
 * In order: the plan and the company toggle (enableManagerDashboard), the per-member
 * `manager` module grant (Company Admins do not need one), suspension, and the manager
 * identity of this company (rule manager-identity). Page permissions come after, per page.
 */
import { applyRule, getRuleMode } from '../../access-control/access-rules';
import { MANAGER_IDENTITY_RULE } from '../../access-control/manager-identity';
import { TeamAccessService, ManagerAccessScope } from './team-access.service';

export type WorkspaceDenial =
    | 'PLAN_NOT_INCLUDED'
    | 'FEATURE_DISABLED'
    | 'NO_WORKSPACE_GRANT'
    | 'SUSPENDED'
    | 'NOT_A_MANAGER';

export interface WorkspaceDecision {
    allowed: boolean;
    reason: WorkspaceDenial | null;
    /** The API's refusal message (unchanged from before PR 6.1). */
    message?: string;
    scope?: ManagerAccessScope;
}

export interface WorkspaceCaller {
    companyId: string;
    userId: string;
    role: string;
}

const deny = (reason: WorkspaceDenial, message: string, scope?: ManagerAccessScope): WorkspaceDecision => ({ allowed: false, reason, message, scope });

export const isSuperAdminRole = (role: string) => role.toUpperCase() === 'SUPER_ADMIN';
export const isCompanyAdminRole = (role: string) => ['SUPER_ADMIN', 'COMPANY_ADMIN', 'ADMIN'].includes(role.toUpperCase());

/**
 * @param options.includeFeatureToggle also check the company toggle, which the routes check
 *        in their own middleware first (requireCompanyFeature); the screens need it here.
 * @param options.log false to decide without logging (a screen asking is not a request refused).
 */
export async function evaluateManagerWorkspace(
    caller: WorkspaceCaller,
    options: { includeFeatureToggle?: boolean; log?: boolean } = {}
): Promise<WorkspaceDecision> {
    const role = (caller.role || '').toUpperCase();
    const isSuperAdmin = isSuperAdminRole(role);
    const isCompanyAdmin = isCompanyAdminRole(role);
    const { companyId, userId } = caller;

    if (options.includeFeatureToggle && !isSuperAdmin) {
        const { FeatureAccessService } = await import('../../companyadmin/settings/feature-access.service.js');
        const feature = await FeatureAccessService.checkAccess(companyId, 'enableManagerDashboard');
        if (!feature.allowed) {
            return feature.reason === 'FEATURE_DISABLED_BY_COMPANY'
                ? deny('FEATURE_DISABLED', 'Manager Dashboard is currently disabled by your organization administrator.')
                : deny('PLAN_NOT_INCLUDED', 'Forbidden: Manager Workspace is not included in your organization subscription plan');
        }
    }

    if (!isSuperAdmin) {
        const { ModuleAccessService } = await import('../../companyadmin/module-access/module-access.service.js');
        let access: Awaited<ReturnType<typeof ModuleAccessService.getEffectiveMemberModuleAccess>>;
        try {
            access = await ModuleAccessService.getEffectiveMemberModuleAccess(companyId, userId);
        } catch (error) {
            // As ModuleAccessService.isModuleAllowed: a failed lookup refuses members.
            if (!isCompanyAdmin) return deny('NO_WORKSPACE_GRANT', 'Forbidden: Manager Workspace is disabled for this organization or user');
            throw error;
        }
        const reason = access.denialReasons?.manager;
        if (isCompanyAdmin) {
            // Company admins own the organization: no per-member grant, but plan and toggle apply.
            if (reason === 'PLAN_NOT_INCLUDED') {
                return deny('PLAN_NOT_INCLUDED', 'Forbidden: Manager Workspace is not included in your organization subscription plan');
            }
            if (reason === 'FEATURE_DISABLED_BY_COMPANY') {
                return deny('FEATURE_DISABLED', 'Forbidden: Manager Workspace is disabled for this organization');
            }
        } else if (!access.effectiveModules?.manager) {
            const why: WorkspaceDenial = reason === 'PLAN_NOT_INCLUDED' ? 'PLAN_NOT_INCLUDED'
                : reason === 'FEATURE_DISABLED_BY_COMPANY' ? 'FEATURE_DISABLED' : 'NO_WORKSPACE_GRANT';
            return deny(why, 'Forbidden: Manager Workspace is disabled for this organization or user');
        }
    }

    const scope = await TeamAccessService.resolveScope(companyId, userId, role);
    if (scope.isSuspended) {
        return deny('SUSPENDED', 'Forbidden: Your manager access has been temporarily suspended by administrator', scope);
    }

    // The grant is not enough on its own: the person must be a Manager in this company
    // (CompanyMember.memberType), whatever their global role (rule: manager-identity).
    if (!scope.isCompanyAdmin && !scope.isSuperAdmin) {
        const identityOk = options.log === false
            ? scope.isManagerIdentity || getRuleMode(MANAGER_IDENTITY_RULE) !== 'enforce'
            : applyRule(MANAGER_IDENTITY_RULE, scope.isManagerIdentity, { reason: 'WORKSPACE_WITHOUT_MANAGER_IDENTITY', userId, companyId });
        if (!identityOk) {
            return deny('NOT_A_MANAGER', 'Forbidden: The Manager Workspace is for managers of this organization', scope);
        }
    }

    return { allowed: true, reason: null, scope };
}
