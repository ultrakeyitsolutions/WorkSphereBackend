/**
 * The manager permissions activated in PR 7 (rule: manager-permissions).
 *
 * Not another permission system. A decision combines what already exists:
 *   - manager identity and suspension (TeamAccessService.resolveScope, rule manager-identity)
 *   - the manager's permission record (permissions minus restrictions)
 *   - the assignment scope and access levels (TeamAccessService.scopeAllows: READ_ONLY never,
 *     LIMITED only with the key on that assignment, FULL yes; explicit assignments win)
 *   - and, for reviews, never one's own request.
 * The existing checks of each operation (module access, company features, plan) still apply.
 *
 *   off      the permissions stay inactive: every operation behaves as before PR 7
 *   shadow   still as before; what the permission WOULD change is logged
 *   enforce  the permission decides, as described per operation in docs/ACCESS_CONTROL_BASELINE.md
 */
import { applyRule, getRuleMode, noteRuleDifference, RuleMode } from './access-rules';
import { TeamAccessService, ManagerAccessScope } from '../manager/services/team-access.service';

export const MANAGER_PERMISSIONS_RULE = 'manager-permissions' as const;

export type ManagerActRefusal = 'NOT_A_MANAGER' | 'SUSPENDED' | 'MISSING_PERMISSION' | 'SELF_REVIEW' | 'OUT_OF_SCOPE';

export interface ManagerActTargets {
    employeeIds?: unknown[];
    projectIds?: unknown[];
    teamIds?: unknown[];
}

/** The decision from a resolved scope; no query. Admins are decided by the caller. */
export function decideManagerAct(
    scope: ManagerAccessScope,
    permission: string,
    targets: ManagerActTargets,
    options: { forbidSelf?: boolean } = {}
): { allowed: boolean; reason: ManagerActRefusal | null } {
    if (scope.isCompanyAdmin || scope.isSuperAdmin) return { allowed: true, reason: null };
    if (!scope.isManagerIdentity) return { allowed: false, reason: 'NOT_A_MANAGER' };
    if (scope.isSuspended) return { allowed: false, reason: 'SUSPENDED' };
    if (!scope.permissions.includes(permission)) return { allowed: false, reason: 'MISSING_PERMISSION' };
    const self = String(scope.managerId);
    if (options.forbidSelf && (targets.employeeIds || []).some((id) => String(id) === self)) {
        return { allowed: false, reason: 'SELF_REVIEW' };
    }
    if (!TeamAccessService.scopeAllows(scope, permission, targets)) return { allowed: false, reason: 'OUT_OF_SCOPE' };
    return { allowed: true, reason: null };
}

const REFUSAL_MESSAGES: Record<ManagerActRefusal, string> = {
    NOT_A_MANAGER: 'Forbidden: Only managers of this organization can do this',
    SUSPENDED: 'Forbidden: Your manager access is suspended',
    MISSING_PERMISSION: 'Forbidden: Your manager permissions do not include this action',
    SELF_REVIEW: 'Forbidden: You cannot review your own request',
    OUT_OF_SCOPE: 'Forbidden: This person or resource is outside your assigned scope or access level',
};

export const managerRefusalMessage = (reason: ManagerActRefusal | null): string =>
    (reason && REFUSAL_MESSAGES[reason]) || 'Forbidden';

export class ManagerPermissionGate {
    static mode(): RuleMode {
        return getRuleMode(MANAGER_PERMISSIONS_RULE);
    }

    static async decide(
        companyId: string,
        userId: string,
        permission: string,
        targets: ManagerActTargets,
        options: { forbidSelf?: boolean } = {}
    ) {
        const scope = await TeamAccessService.resolveScope(companyId, userId);
        return decideManagerAct(scope, permission, targets, options);
    }

    /**
     * For an operation that today refuses everyone but admins (or the owner): may this manager
     * now do it? Off: no (as today). Shadow: no, and a "would allow" is logged. Enforce: the decision.
     */
    static async widens(
        companyId: string,
        userId: string,
        permission: string,
        targets: ManagerActTargets,
        resource: { type: string; id?: unknown },
        options: { forbidSelf?: boolean } = {}
    ): Promise<boolean> {
        const mode = this.mode();
        if (mode === 'off') return false;
        const decision = await this.decide(companyId, userId, permission, targets, options).catch(() => ({ allowed: false, reason: null }));
        if (!decision.allowed) return false;
        if (mode === 'shadow') {
            noteRuleDifference(MANAGER_PERMISSIONS_RULE, {
                reason: `${permission}_WOULD_ALLOW`, userId, companyId, resourceType: resource.type, resourceId: resource.id,
            });
            return false;
        }
        return true;
    }

    /**
     * For an operation managers use today without this permission: does the permission still
     * let them? Off: yes (as today). Shadow: yes, a would-be refusal is logged. Enforce: the decision.
     */
    static async narrows(
        companyId: string,
        userId: string,
        permission: string,
        targets: ManagerActTargets,
        resource: { type: string; id?: unknown }
    ): Promise<boolean> {
        if (this.mode() === 'off') return true;
        const decision = await this.decide(companyId, userId, permission, targets).catch(() => ({ allowed: false, reason: 'NOT_A_MANAGER' as const }));
        return applyRule(MANAGER_PERMISSIONS_RULE, decision.allowed, {
            reason: decision.reason ? `${permission}_${decision.reason}` : undefined,
            userId, companyId, resourceType: resource.type, resourceId: resource.id,
        });
    }
}
