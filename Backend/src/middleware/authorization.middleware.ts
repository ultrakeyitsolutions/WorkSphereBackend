    import { Response, NextFunction } from 'express';
    import { AuthenticatedRequest } from '../modules/auth/auth.types';
    import { UserService } from '../modules/users/user.service';
    import { computeEffectivePermissions, hasRole, isAdminRoleName } from '../modules/permissions/effective-permissions';
    import { CompanyActorService } from '../modules/access-control/actor.service';
    import { AccessControlService } from '../modules/access-control/access-control.service';
    import { decideThroughEngine, engineMode, respondRefusal } from '../modules/access-control/access-engine-rollout';
    import { allow, deny } from '../modules/access-control/access-decision';
    import type { AccessDecision } from '../modules/access-control/access.types';
    import { OrgPermissionEngine } from '../modules/organization/permissions/org-permission-engine';

    /*
     * Thin adapters around the centralized access engine (PR 8F). Signatures, routes, answers and
     * error codes are unchanged. Rule `access-engine`: off runs the existing checks below exactly as
     * before; shadow runs them and compares the engine's decision; enforce lets the engine decide.
     */

    /** The existing `authorizeRoles` decision (unchanged). */
    export function legacyRolesDecision(req: AuthenticatedRequest, allowedRoles: string[]): AccessDecision {
        const policy = 'middleware:authorizeRoles';
        if (!req.user) {
            return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
        }
        if (!hasRole(req.user.role, allowedRoles)) {
            return deny('INSUFFICIENT_ROLE', { layer: 'ROLE', policy, http: { status: 403, message: 'Forbidden: Insufficient role permissions' } });
        }
        return allow({ layer: 'ROLE', policy });
    }

    export const authorizeRoles = (...allowedRoles: string[]) => {
        return (req: AuthenticatedRequest, res: Response, next: NextFunction): unknown => {
            // Off: synchronous, exactly as before.
            if (engineMode() === 'off') {
                const decision = legacyRolesDecision(req, allowedRoles);
                return decision.allowed ? next() : respondRefusal(res, decision);
            }
            return decideRolesThroughEngine(req, res, next, allowedRoles);
        };
    };

    async function decideRolesThroughEngine(req: AuthenticatedRequest, res: Response, next: NextFunction, allowedRoles: string[]) {
        {
            const decision = await decideThroughEngine(
                'authorizeRoles',
                req.user,
                () => legacyRolesDecision(req, allowedRoles),
                () => AccessControlService.decideRoles(req.user as any, allowedRoles)
            );
            return decision.allowed ? next() : respondRefusal(res, decision);
        }
    }

    /** The existing `authorizePermissions` decision (unchanged). */
    export async function legacyPermissionsDecision(req: AuthenticatedRequest, requiredPermissions: string[]): Promise<AccessDecision> {
        const policy = 'middleware:authorizePermissions';
        if (!req.user) {
            return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
        }

        try {
            const account = await UserService.findById(req.user.userId);
            if (!account) {
                return deny('NOT_AUTHENTICATED', { layer: 'ACCOUNT_STATUS', policy, http: { status: 404, message: 'User not found' } });
            }
            // The role held in the company of this session (rule: company-role).
            const user = await CompanyActorService.permissionSubject(account, req.user.companyId);
            if (!user) {
                return deny('NO_MEMBERSHIP', { layer: 'MEMBERSHIP', policy, http: { status: 403, message: 'You no longer have access to this organization.' } });
            }

            const role = user.role as any;
            if (!role) {
                return deny('NO_ROLE', { layer: 'ROLE', policy, http: { status: 403, message: 'Forbidden: No role assigned to user' } });
            }

            // Admin, SUPER_ADMIN, and COMPANY_ADMIN have full administrative access within their scope.
            if (isAdminRoleName(role.name)) {
                return allow({ layer: 'ROLE', policy });
            }

            // ORG 5: organization policies (rule organization-permissions; off changes nothing).
            const effectivePermissions = (await OrgPermissionEngine.adjustEffective(
                req.user.companyId ? String(req.user.companyId) : null, String(req.user.userId), computeEffectivePermissions(user)
            )).effectivePermissions;

            const hasAllPermissions = requiredPermissions.every((perm) =>
                effectivePermissions.includes(perm)
            );

            if (!hasAllPermissions) {
                return deny('MISSING_PERMISSION', { layer: 'PERMISSION', policy, http: { status: 403, message: 'Forbidden: Missing required permissions' } });
            }

            return allow({ layer: 'PERMISSION', policy });
        } catch {
            return deny('LOOKUP_FAILED', { layer: 'PERMISSION', policy, http: { status: 500, message: 'Authorization check failed' } });
        }
    }

    export const authorizePermissions = (...requiredPermissions: string[]) => {
        return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
            const decision = await decideThroughEngine(
                'authorizePermissions',
                req.user,
                () => legacyPermissionsDecision(req, requiredPermissions),
                () => AccessControlService.decidePermissions(req.user as any, requiredPermissions)
            );
            return decision.allowed ? next() : respondRefusal(res, decision);
        };
    };
