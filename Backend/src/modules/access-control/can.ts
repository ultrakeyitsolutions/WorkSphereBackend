/**
 * `can(user, action, resource)`: the one question to ask before doing something.
 *
 *   if (await can(req.user, 'VIEW', { type: 'ATTENDANCE', employeeIds: [ownerId] })) …
 *   await assertCan(req.user, 'EDIT', { type: 'TASK_TEMPLATE', id });   // throws the refusal
 *
 * It holds no rules of its own: AccessControlService answers from the resource's policy
 * (resource-policies.ts), the same one middleware, screens and explanations use. Add a new
 * check there, not in a controller.
 */
import { AppError } from '../../utils/AppError';
import { AccessControlService } from './access-control.service';
import type { AccessAction, AccessDecision, AccessRequest, AccessResourceType } from './access.types';

/** The signed-in person, as `authenticate` sets it on `req.user`. */
export interface AccessUser {
    userId?: unknown;
    companyId?: unknown;
    role?: unknown;
}

export interface AccessResource {
    type: AccessResourceType;
    id?: string;
    /** The record itself, when already loaded. */
    record?: unknown;
    /** The people the record is about. */
    employeeIds?: unknown[];
    permission?: string;
}

function toRequest(user: AccessUser | undefined, action: AccessAction, resource: AccessResource): AccessRequest {
    if (!user?.userId || !user.companyId) throw AppError.unauthorized('Unauthorized');
    return {
        subject: { userId: String(user.userId), companyId: String(user.companyId), role: String(user.role || '') },
        action,
        resourceType: resource.type,
        resourceId: resource.id,
        permission: resource.permission,
        context: {
            ...(resource.record ? { resource: resource.record as Record<string, unknown> } : {}),
            ...(resource.employeeIds ? { targets: { employeeIds: resource.employeeIds } } : {}),
        },
    };
}

/** Whether the person may do it. */
export async function can(user: AccessUser | undefined, action: AccessAction, resource: AccessResource): Promise<boolean> {
    return (await AccessControlService.evaluate(toRequest(user, action, resource))).allowed;
}

/** As `can`, but throws the refusal (403, or 404 when the record is not in the company). */
export async function assertCan(user: AccessUser | undefined, action: AccessAction, resource: AccessResource): Promise<AccessDecision> {
    return AccessControlService.assert(toRequest(user, action, resource));
}
