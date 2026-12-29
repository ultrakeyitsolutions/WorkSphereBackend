import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { sendError } from '../../../utils/response';
import type { ManagerAccessScope } from '../services/team-access.service';
import { evaluateManagerWorkspace } from '../services/manager-workspace-access';
import { AccessControlService } from '../../access-control/access-control.service';
import { decideThroughEngine, respondRefusal } from '../../access-control/access-engine-rollout';
import { allow, deny, fromWorkspaceDenial } from '../../access-control/access-decision';
import type { AccessDecision } from '../../access-control/access.types';

export interface ManagerRequest extends AuthenticatedRequest {
    managerScope?: ManagerAccessScope;
    /** This report was turned on for the manager (report-access.service.ts). */
    reportGranted?: boolean;
}

/** The existing workspace decision (unchanged), with the scope it resolved. */
export async function legacyWorkspaceDecision(req: ManagerRequest): Promise<AccessDecision & { managerScope?: ManagerAccessScope }> {
    const policy = 'MANAGER_WORKSPACE';
    try {
        if (!req.user || !req.user.userId) {
            return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'Authentication required' } });
        }

        const companyId = req.user.companyId;
        const userId = req.user.userId;
        const userRole = (req.user.role || '').toUpperCase();

        const isSuperAdmin = userRole === 'SUPER_ADMIN';

        if (!companyId && !isSuperAdmin) {
            return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 400, message: 'Valid company context is required' } });
        }

        const effectiveCompanyId = companyId || (req.query.companyId as string);
        if (!effectiveCompanyId) {
            return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 400, message: 'Company context required' } });
        }

        // One decision shared with GET /manager-access/me, so screens and API agree (PR 6.1).
        const decision = await evaluateManagerWorkspace({ companyId: effectiveCompanyId, userId, role: userRole });
        if (!decision.allowed || !decision.scope) {
            return deny(fromWorkspaceDenial(decision.reason), { layer: 'MANAGER_IDENTITY', policy, http: { status: 403, message: decision.message || 'Forbidden' } });
        }
        return { ...allow({ layer: 'MANAGER_IDENTITY', policy }), managerScope: decision.scope };
    } catch (err: any) {
        return deny('LOOKUP_FAILED', { layer: 'MANAGER_IDENTITY', policy, http: { status: err.statusCode || 500, message: err.message || 'Failed to authenticate manager workspace' } });
    }
}

/**
 * Middleware ensuring caller has Manager authority or is CompanyAdmin / SuperAdmin.
 * Populates req.managerScope with resolved authorized scope.
 * A thin adapter around the access engine (PR 8F, rule access-engine).
 */
export const requireManagerWorkspace = async (
    req: ManagerRequest,
    res: Response,
    next: NextFunction
) => {
    const decision: AccessDecision & { managerScope?: ManagerAccessScope } = await decideThroughEngine(
        'requireManagerWorkspace',
        req.user,
        () => legacyWorkspaceDecision(req),
        (observeOnly) => AccessControlService.decideManagerWorkspace(req.user as any, req.query.companyId as string | undefined, { observeOnly })
    );
    if (!decision.allowed || !decision.managerScope) return respondRefusal(res, decision);
    req.managerScope = decision.managerScope;
    return next();
};

/** The existing manager-permission decision (unchanged). */
export function legacyManagerPermissionDecision(scope: ManagerAccessScope | undefined, permission: string): AccessDecision {
    const policy = 'middleware:requireManagerPermission';
    if (!scope) {
        return deny('LOOKUP_FAILED', { layer: 'PERMISSION', policy, http: { status: 500, message: 'Manager scope not resolved' } });
    }

    if (scope.isCompanyAdmin || scope.isSuperAdmin) {
        return allow({ layer: 'ROLE', policy });
    }

    if (!scope.permissions.includes(permission)) {
        return deny('MISSING_PERMISSION', { layer: 'PERMISSION', policy, http: { status: 403, message: `Forbidden: Missing required manager permission: ${permission}` } });
    }

    return allow({ layer: 'PERMISSION', policy });
}

/**
 * Middleware enforcing granular manager permissions. No query: it reads the scope resolved by
 * requireManagerWorkspace for this request.
 */
export const requireManagerPermission = (permission: string) => {
    return (req: ManagerRequest, res: Response, next: NextFunction) => {
        // Both decisions read the same resolved scope and cannot differ; the engine's adds the
        // layer and permission for diagnostics. Synchronous in every mode, as before.
        const decision = AccessControlService.mode() === 'enforce'
            ? AccessControlService.decideManagerPermission(req.managerScope, permission)
            : legacyManagerPermissionDecision(req.managerScope, permission);
        if (!decision.allowed) {
            return decision.http ? respondRefusal(res, decision) : sendError(res, 'Forbidden', 403);
        }
        return next();
    };
};
