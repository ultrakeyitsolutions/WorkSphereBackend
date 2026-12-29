/**
 * The centralized access engine (PR 8).
 *
 * One place that answers "may this person do this, here, and why", by coordinating the services
 * that already decide. It holds no grants and repeats no domain logic:
 *
 *   tenant, membership, company role   CompanyActorService (rule company-role)
 *   Company Admin                      AdminAccessService.isCompanyAdmin
 *   role and member permissions        computeEffectivePermissions (+ CompanyActorService.permissionSubject)
 *   subscription                       EntitlementService (module plans) / plan EntitlementService (requireFeature)
 *   company features                   FeatureAccessService
 *   modules                            ModuleAccessService
 *   Manager Workspace                  evaluateManagerWorkspace (rule manager-identity)
 *   manager permissions and scope      TeamAccessService, ManagerPermissionGate (rule manager-permissions)
 *   projects and tasks                 ProjectAccessService, TaskAccessService (rules project-write, task-write)
 *   status updates, calendar settings  AdminAccessService (rule admin-endpoints)
 *
 * Layers (methods named `decide…`) reproduce exactly what each existing middleware decides,
 * including its HTTP answer, so the middleware can become thin adapters (rule `access-engine`,
 * access-engine-rollout.ts). Resource decisions go to the domain's policy (resource-policies.ts).
 *
 * Lookups are read once per request (access-context.ts) while the rule is not off. Nothing here
 * changes the mode of any other rule: a decision governed by a rule that is off answers as that
 * rule's off mode does.
 */
import { AppError } from '../../utils/AppError';
import { UserService } from '../users/user.service';
import { computeEffectivePermissions, hasRole, isAdminRoleName } from '../permissions/effective-permissions';
import { ModuleAccessService } from '../companyadmin/module-access/module-access.service';
import { SUPPORTED_MODULES } from '../companyadmin/module-access/module-access.constants';
import { FeatureAccessService, FeatureFlagKey } from '../companyadmin/settings/feature-access.service';
import { EntitlementService } from '../../services/entitlement.service';
import { EntitlementService as PlanEntitlementService } from '../super-admin/entitlements/entitlement.service';
import { evaluateManagerWorkspace, WorkspaceDecision } from '../manager/services/manager-workspace-access';
import type { ManagerAccessScope } from '../manager/services/team-access.service';
import { CompanyActorService } from './actor.service';
import { ProjectAccessService } from './project-access.service';
import { getRuleMode, RuleMode } from './access-rules';
import { ACCESS_ENGINE_RULE, memoizeInRequest } from './access-context';
import {
    allow,
    deny,
    fromFeatureDenial,
    fromModuleDenial,
    fromWorkspaceDenial,
    publicMessage,
    toPublicDecision,
} from './access-decision';
import type {
    AccessCapabilities,
    AccessDecision,
    AccessRequest,
    AccessSubject,
    AccessTraceStep,
    PublicAccessDecision,
} from './access.types';
import { memberPermissionSources, managerPermissionSources } from './grant-source.types';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';

/** Display names of company features in refusals (was in feature-toggle.middleware.ts). */
export const FEATURE_DISPLAY_NAMES: Partial<Record<FeatureFlagKey, string>> = {
    enableManagerDashboard: 'Manager Dashboard',
    enableEscalations: 'Escalations',
    enableLiveMonitoring: 'Live Monitoring',
    enableDetailedMonitoring: 'Detailed Monitoring',
    enableQuickMeetings: 'Quick Meetings',
    enableChat: 'Team Chat',
    enableAttendanceAdjustments: 'Attendance Adjustments',
    enableTimesheets: 'Timesheets',
    enableTaskAttachments: 'Task Attachments',
};


const roleNameOf = (role: unknown): string =>
    typeof role === 'string' ? role : String((role as { name?: unknown } | null | undefined)?.name ?? '');

/** The identity fields middleware read from `req.currentUser || req.user`. */
export interface MiddlewareCaller {
    userId?: string;
    companyId?: string;
    role?: unknown;
}

export interface LayerOptions {
    /**
     * The decision is observed only (access-engine in shadow): the legacy check also runs and
     * does the logging of the other rules, so the engine must not log the same thing twice.
     */
    observeOnly?: boolean;
}

export class AccessControlService {
    static mode(): RuleMode {
        return getRuleMode(ACCESS_ENGINE_RULE);
    }

    // ── Shared lookups (once per request while the rule is not off) ──────────────────

    /** The account with role, permissions, grants and revokes populated (UserService.findById). */
    static account(userId: string): Promise<any> {
        return memoizeInRequest(`account:${userId}`, async () => UserService.findById(userId));
    }

    static moduleAccess(companyId: string, userId: string) {
        return memoizeInRequest(`module-access:${companyId}:${userId}`, () =>
            ModuleAccessService.getEffectiveMemberModuleAccess(companyId, userId));
    }

    static feature(companyId: string, key: FeatureFlagKey) {
        return memoizeInRequest(`feature:${companyId}:${key}`, () => FeatureAccessService.checkAccess(companyId, key));
    }

    static moduleEntitlement(companyId: string, entitlement: string) {
        return memoizeInRequest(`module-entitlement:${companyId}:${entitlement}`, () =>
            EntitlementService.getEntitlementDetails(companyId, entitlement));
    }

    // ── Layers: one per existing middleware, same decisions and answers ─────────────

    /** `authorizeRoles(...roles)`: the role in the token (already narrowed by company-role). */
    static decideRoles(caller: MiddlewareCaller | undefined, allowedRoles: string[]): AccessDecision {
        const policy = 'middleware:authorizeRoles';
        if (!caller) return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
        if (!hasRole(roleNameOf(caller.role), allowedRoles)) {
            return deny('INSUFFICIENT_ROLE', { layer: 'ROLE', policy, http: { status: 403, message: 'Forbidden: Insufficient role permissions' } });
        }
        return allow({ layer: 'ROLE', policy });
    }

    /** `authorizePermissions(...permissions)`: role in the session's company, then effective permissions. */
    static async decidePermissions(caller: MiddlewareCaller | undefined, required: string[]): Promise<AccessDecision> {
        const policy = 'middleware:authorizePermissions';
        if (!caller) return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
        const userId = String(caller.userId);
        const companyId = caller.companyId ? String(caller.companyId) : undefined;
        const key = `decision:permissions:${userId}:${companyId}:${[...required].sort().join(',')}`;
        try {
            return await memoizeInRequest(key, async () => {
                const account = await this.account(userId);
                if (!account) return deny('NOT_AUTHENTICATED', { layer: 'ACCOUNT_STATUS', policy, http: { status: 404, message: 'User not found' } });
                const user: any = await CompanyActorService.permissionSubject(account, companyId);
                if (!user) {
                    return deny('NO_MEMBERSHIP', { layer: 'MEMBERSHIP', policy, rule: 'company-role', http: { status: 403, message: 'You no longer have access to this organization.' } });
                }
                const role = user.role;
                if (!role) return deny('NO_ROLE', { layer: 'ROLE', policy, http: { status: 403, message: 'Forbidden: No role assigned to user' } });
                if (isAdminRoleName(role.name)) return allow({ layer: 'ROLE', policy, scope: { kind: 'COMPANY' } });
                // ORG 5: organization policies (rule organization-permissions; off changes nothing).
                const computed = await OrgPermissionEngine.adjustEffective(companyId, userId, computeEffectivePermissions(user));
                const missing = required.find((p) => !computed.effectivePermissions.includes(p));
                if (missing) {
                    const reason = computed.revokedPermissions.includes(missing) ? 'PERMISSION_REVOKED' : 'MISSING_PERMISSION';
                    return deny(reason, { layer: 'PERMISSION', policy, permission: missing, http: { status: 403, message: 'Forbidden: Missing required permissions' } });
                }
                return allow({ layer: 'PERMISSION', policy, permission: required[0] });
            });
        } catch {
            return deny('LOOKUP_FAILED', { layer: 'PERMISSION', policy, http: { status: 500, message: 'Authorization check failed' } });
        }
    }

    /** `requireModuleAccess(module)`: plan, admin bypass, then the member's effective module access. */
    static async decideModule(caller: MiddlewareCaller, moduleKey: string): Promise<AccessDecision> {
        const policy = 'middleware:requireModuleAccess';
        const roleName = roleNameOf(caller.role);
        if (roleName === 'SUPER_ADMIN') return allow({ layer: 'MODULE', policy, scope: { kind: 'PLATFORM' } });
        const companyId = caller.companyId ? String(caller.companyId) : '';
        const userId = caller.userId ? String(caller.userId) : '';
        if (!companyId) return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'Company context not found' } });
        try {
            return await memoizeInRequest(`decision:module:${companyId}:${userId}:${roleName}:${moduleKey}`, async () => {
                const mod = SUPPORTED_MODULES.find((m) => m.key === moduleKey);
                if (mod?.entitlement) {
                    const details = await this.moduleEntitlement(companyId, mod.entitlement);
                    if (details && !details.enabled) {
                        return deny('PLAN_UPGRADE_REQUIRED', {
                            layer: 'ENTITLEMENT', policy, http: {
                                status: 403,
                                message: `Your current subscription plan does not include '${mod.name}'. Please upgrade your subscription.`,
                                errors: { code: 'PLAN_UPGRADE_REQUIRED', featureKey: mod.entitlement, moduleKey },
                            },
                        });
                    }
                }
                if (isAdminRoleName(roleName)) return allow({ layer: 'MODULE', policy, scope: { kind: 'COMPANY' } });
                if (!userId) return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 403, message: 'User context not found' } });
                const access: any = await this.moduleAccess(companyId, userId);
                if (!access.effectiveModules[moduleKey]) {
                    return deny(fromModuleDenial(access.denialReasons?.[moduleKey]), {
                        layer: 'MODULE', policy, http: {
                            status: 403,
                            message: `Access to the '${moduleKey}' module has been restricted for your account.`,
                            errors: { code: 'MODULE_ACCESS_RESTRICTED', featureCode: 'FEATURE_ACCESS_DENIED', moduleKey },
                        },
                    });
                }
                return allow({ layer: 'MODULE', policy });
            });
        } catch (error: any) {
            return deny('LOOKUP_FAILED', { layer: 'MODULE', policy, http: { status: 500, message: error?.message || 'Module access verification failed' } });
        }
    }

    /** `requireCompanyFeature(flag)`: plan and the company's own toggle. */
    static async decideCompanyFeature(caller: MiddlewareCaller | undefined, featureKey: FeatureFlagKey, sessionRole?: unknown): Promise<AccessDecision> {
        const policy = 'middleware:requireCompanyFeature';
        const companyId = caller?.companyId ? String(caller.companyId) : '';
        if (!companyId && sessionRole === 'SUPER_ADMIN') return allow({ layer: 'COMPANY_FEATURE', policy, scope: { kind: 'PLATFORM' } });
        if (!companyId) return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'Company context required for this feature' } });
        try {
            const result: any = await this.feature(companyId, featureKey);
            if (!result.allowed) {
                const isCompanyDisabled = result.reason === 'FEATURE_DISABLED_BY_COMPANY';
                const displayName = FEATURE_DISPLAY_NAMES[featureKey] || `Feature '${featureKey}'`;
                const message = isCompanyDisabled
                    ? `${displayName} is currently disabled by your organization administrator.`
                    : result.message || `Feature '${featureKey}' is disabled or not entitled`;
                return deny(fromFeatureDenial(result.reason), {
                    layer: isCompanyDisabled ? 'COMPANY_FEATURE' : 'ENTITLEMENT', policy, http: {
                        status: 403, message,
                        body: { success: false, code: isCompanyDisabled ? 'FEATURE_DISABLED' : result.reason || 'FEATURE_ACCESS_DENIED', message, errors: { code: result.reason } },
                    },
                });
            }
            return allow({ layer: 'COMPANY_FEATURE', policy });
        } catch (error: any) {
            return deny('LOOKUP_FAILED', { layer: 'COMPANY_FEATURE', policy, http: { status: 500, message: error?.message || 'Feature access check failed' } });
        }
    }

    /** `requireFeature(key)`: the subscription plan includes the feature. */
    static async decideEntitlement(caller: MiddlewareCaller | undefined, featureKey: string): Promise<AccessDecision> {
        const policy = 'middleware:requireFeature';
        if (!caller) return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'User context not found' } });
        try {
            if (caller.role === 'SUPER_ADMIN') return allow({ layer: 'ENTITLEMENT', policy, scope: { kind: 'PLATFORM' } });
            let companyId = caller.companyId ? String(caller.companyId) : undefined;
            if (!companyId) {
                const userId = caller.userId || (caller as any)._id;
                if (userId) {
                    const user = await this.account(String(userId));
                    if (user?.companyId) companyId = String(user.companyId);
                }
            }
            if (!companyId) return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 403, message: 'No company context for this user' } });
            const hasAccess = await memoizeInRequest(`plan-feature:${companyId}:${featureKey}`, () => PlanEntitlementService.canAccess(companyId!, featureKey));
            if (!hasAccess) {
                return deny('PLAN_UPGRADE_REQUIRED', {
                    layer: 'ENTITLEMENT', policy, http: {
                        status: 403,
                        message: `Your current subscription plan does not include '${featureKey}'. Please upgrade your subscription.`,
                        errors: { code: 'PLAN_UPGRADE_REQUIRED', featureKey },
                    },
                });
            }
            return allow({ layer: 'ENTITLEMENT', policy });
        } catch {
            return deny('LOOKUP_FAILED', { layer: 'ENTITLEMENT', policy, http: { status: 500, message: 'Feature entitlement check failed' } });
        }
    }

    /**
     * `requireManagerWorkspace`: the same evaluation as GET /manager-access/me
     * (evaluateManagerWorkspace). Returns the resolved scope for the request.
     */
    static async decideManagerWorkspace(
        caller: { userId?: string; companyId?: string; role?: string } | undefined,
        queryCompanyId: string | undefined,
        options: LayerOptions = {}
    ): Promise<AccessDecision & { managerScope?: ManagerAccessScope }> {
        const policy = 'MANAGER_WORKSPACE';
        if (!caller || !caller.userId) return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy, http: { status: 401, message: 'Authentication required' } });
        const userRole = (caller.role || '').toUpperCase();
        const companyId = caller.companyId;
        if (!companyId && userRole !== 'SUPER_ADMIN') return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 400, message: 'Valid company context is required' } });
        const effectiveCompanyId = companyId || queryCompanyId;
        if (!effectiveCompanyId) return deny('NO_COMPANY_CONTEXT', { layer: 'TENANT', policy, http: { status: 400, message: 'Company context required' } });
        try {
            const decision: WorkspaceDecision = await memoizeInRequest(
                `decision:workspace:${effectiveCompanyId}:${caller.userId}:${userRole}:${options.observeOnly ? 'quiet' : 'log'}`,
                () => evaluateManagerWorkspace(
                    { companyId: String(effectiveCompanyId), userId: String(caller.userId), role: userRole },
                    options.observeOnly ? { log: false } : {}
                )
            );
            if (!decision.allowed || !decision.scope) {
                const reason = fromWorkspaceDenial(decision.reason);
                const layer = reason === 'NOT_A_MANAGER' || reason === 'SUSPENDED' ? 'MANAGER_IDENTITY'
                    : reason === 'NO_WORKSPACE_GRANT' ? 'MODULE' : reason === 'PLAN_NOT_INCLUDED' ? 'ENTITLEMENT' : 'COMPANY_FEATURE';
                return deny(reason, { layer, policy, rule: 'manager-identity', http: { status: 403, message: decision.message || 'Forbidden' } });
            }
            return { ...allow({ layer: 'MANAGER_IDENTITY', policy, scope: { kind: decision.scope.isCompanyAdmin || decision.scope.isSuperAdmin ? 'COMPANY' : 'MANAGER_SCOPE' } }), managerScope: decision.scope };
        } catch (err: any) {
            return deny('LOOKUP_FAILED', { layer: 'MANAGER_IDENTITY', policy, http: { status: err?.statusCode || 500, message: err?.message || 'Failed to authenticate manager workspace' } });
        }
    }

    /** `requireManagerPermission(permission)`: the scope resolved for this request. No query. */
    static decideManagerPermission(scope: ManagerAccessScope | undefined, permission: string): AccessDecision {
        const policy = 'middleware:requireManagerPermission';
        if (!scope) return deny('LOOKUP_FAILED', { layer: 'PERMISSION', policy, http: { status: 500, message: 'Manager scope not resolved' } });
        if (scope.isCompanyAdmin || scope.isSuperAdmin) return allow({ layer: 'ROLE', policy, scope: { kind: 'COMPANY' } });
        if (!scope.permissions.includes(permission)) {
            return deny('MISSING_PERMISSION', { layer: 'PERMISSION', policy, permission, http: { status: 403, message: `Forbidden: Missing required manager permission: ${permission}` } });
        }
        return allow({ layer: 'PERMISSION', policy, permission, scope: { kind: 'MANAGER_SCOPE' } });
    }

    /**
     * Whether a member holds a permission in the session's company (MemberPermissionService.holds):
     * Company Admins always; others through their effective permissions. Pure: applying the rule
     * member-permissions (and its logging) stays with the caller.
     */
    static async decideMemberPermissionHeld(user: { userId: string; companyId?: unknown; role?: string }, permission: string): Promise<AccessDecision> {
        const policy = 'MEMBER_PERMISSION';
        const actor = await ProjectAccessService.actor(user as any);
        if (actor.isAdmin) return allow({ layer: 'ROLE', policy, permission, scope: { kind: 'COMPANY' } });
        if (!actor.hasAccess) return deny('NO_MEMBERSHIP', { layer: 'MEMBERSHIP', policy, permission });
        if (!actor.effective.has(permission)) return deny('MISSING_PERMISSION', { layer: 'PERMISSION', policy, permission });
        return allow({ layer: 'PERMISSION', policy, permission });
    }

    // ── Public API ───────────────────────────────────────────────────────────────

    /** One decision, from the domain's policy. Never throws for a refusal. */
    static async evaluate(request: AccessRequest): Promise<AccessDecision> {
        const { evaluateWithPolicy } = await import('./resource-policies.js');
        const key = [
            'decision:evaluate', request.subject.companyId, request.subject.userId, request.subject.role,
            request.resourceType, request.action, request.resourceId ?? '', request.permission ?? '', request.module ?? '',
        ].join(':');
        // A loaded resource or targets make the answer specific: do not reuse it under the key alone.
        if (request.context?.resource || request.context?.targets) return evaluateWithPolicy(request);
        return memoizeInRequest(key, () => evaluateWithPolicy(request));
    }

    /** As evaluate, but throws 403 (or the layer's own status) with a plain message when refused. */
    static async assert(request: AccessRequest): Promise<AccessDecision> {
        const decision = await this.evaluate(request);
        if (!decision.allowed) {
            const status = decision.http?.status ?? 403;
            const message = decision.http?.message ?? publicMessage(toPublicDecision(decision).reason) ?? 'Forbidden';
            throw new AppError(message, status);
        }
        return decision;
    }

    /** Several decisions; lookups shared between them (same person, same request). */
    static async evaluateBatch(requests: AccessRequest[]): Promise<AccessDecision[]> {
        return Promise.all(requests.map((request) => this.evaluate(request)));
    }

    /**
     * Capabilities for the session person, as public decisions keyed by a short name. Used by
     * GET /access/capabilities for buttons that have no resource list (quick meetings, calendar
     * settings, the Manager Workspace).
     */
    static async getCapabilities(subject: AccessSubject, keys: string[]): Promise<Record<string, PublicAccessDecision>> {
        const { CAPABILITY_REQUESTS } = await import('./resource-policies.js');
        const known = keys.filter((key) => CAPABILITY_REQUESTS[key]);
        const decisions = await this.evaluateBatch(known.map((key) => CAPABILITY_REQUESTS[key](subject)));
        return Object.fromEntries(known.map((key, i) => [key, toPublicDecision(decisions[i])]));
    }

    /**
     * Capabilities for a list of resources of one type, in the field names their responses use,
     * with one set of lookups for the whole list. Delegates to the domain's batch function.
     */
    static async getResourceCapabilities(
        subject: AccessSubject,
        resourceType: 'PROJECT' | 'TASK',
        input: { projects?: Array<{ _id: unknown; createdById?: unknown }>; project?: { _id: unknown; createdById?: unknown; companyId?: unknown }; tasks?: any[]; today?: (p: any) => AccessCapabilities },
    ): Promise<Map<string, AccessCapabilities> | AccessCapabilities[]> {
        if (resourceType === 'PROJECT') {
            const today = input.today ?? (() => ({ canEdit: false, canManage: false, canDelete: false }));
            return ProjectAccessService.capabilitiesFor(subject, input.projects ?? [], today as any);
        }
        const { TaskAccessService } = await import('./task-access.service.js');
        return TaskAccessService.capabilitiesFor(subject, input.project as any, input.tasks ?? []);
    }

    /**
     * Why a member of this company can or cannot do something (Company Admins only: the route
     * requires USER_PERMISSIONS_MANAGE). Reads the member's own role, not the admin's.
     * The trace lists each layer evaluated; sources list where the permission comes from.
     */
    static async explainAccess(companyId: string, targetUserId: string, request: Omit<AccessRequest, 'subject'>): Promise<AccessDecision> {
        const actor = await CompanyActorService.resolveById(targetUserId, companyId);
        const trace: AccessTraceStep[] = [];
        if (!actor) {
            return deny('RESOURCE_NOT_FOUND', { layer: 'MEMBERSHIP', policy: 'explain', trace: [{ layer: 'MEMBERSHIP', outcome: 'FAIL', reason: 'RESOURCE_NOT_FOUND' }] });
        }
        trace.push({ layer: 'TENANT', outcome: 'PASS' });
        if (!actor.hasAccess) {
            const reason = actor.reason === 'NO_MEMBERSHIP' ? 'NO_MEMBERSHIP' : 'MEMBERSHIP_NOT_ACTIVE';
            trace.push({ layer: 'MEMBERSHIP', outcome: 'FAIL', reason });
            return deny(reason, { layer: 'MEMBERSHIP', policy: 'explain', trace });
        }
        trace.push({ layer: 'MEMBERSHIP', outcome: 'PASS', detail: actor.memberType ?? undefined });

        const subject: AccessSubject = { userId: targetUserId, companyId, role: actor.role };
        const decision = await this.evaluate({ ...request, subject } as AccessRequest);
        const steps = [...trace, ...(decision.trace ?? [{ layer: decision.layer, outcome: decision.allowed ? 'PASS' : 'FAIL', reason: decision.reason } as AccessTraceStep])];

        // Where the permission comes from, for member and manager keys.
        const sources = [];
        if (request.permission) {
            const account = await this.account(targetUserId);
            if (account) {
                const subjectUser: any = await CompanyActorService.withRole(account, actor.role, companyId);
                const computed = computeEffectivePermissions(subjectUser);
                const { DEFAULT_ON_MEMBER_PERMISSION_NAMES } = await import('../../database/seeds/seed-roles.js');
                sources.push(...memberPermissionSources({
                    userId: targetUserId, companyId, roleName: computed.roleName, permissionKey: request.permission,
                    baseRolePermissions: computed.baseRolePermissions,
                    defaultOn: !isAdminRoleName(computed.roleName) && DEFAULT_ON_MEMBER_PERMISSION_NAMES.includes(request.permission),
                    grantedPermissions: computed.grantedPermissions, revokedPermissions: computed.revokedPermissions,
                    storage: subjectUser?.permissionSource ?? 'ACCOUNT',
                }));
            }
            // ORG 5: the organization layers met for this permission (policy keys and states only).
            if (OrgPermissionEngine.mode(companyId) !== 'off' && !isAdminRoleName(actor.role)) {
                const decision = (await OrgPermissionEngine.decisions(companyId, targetUserId, [request.permission])).get(request.permission);
                for (const path of decision?.trail ?? []) {
                    for (const step of path.trail) {
                        sources.push({ kind: 'ORGANIZATION_POLICY', key: request.permission, layer: step.layer, target: step.targetKey, state: step.state, scope: step.scope ?? null, revision: step.revision } as any);
                    }
                }
            }
            if (request.permission.startsWith('MANAGER_')) {
                const { ManagerPermission } = await import('../manager/models/manager-permission.model.js');
                const record: any = await ManagerPermission.findOne({ companyId, managerId: targetUserId }, 'permissions restrictions', { lean: true });
                if (record) {
                    sources.push(...managerPermissionSources({
                        userId: targetUserId, companyId, permissionKey: request.permission,
                        holds: (record.permissions || []).includes(request.permission),
                        restricted: (record.restrictions || []).includes(request.permission),
                    }));
                }
            }
        }
        return { ...decision, trace: steps, sources };
    }
}

export default AccessControlService;
