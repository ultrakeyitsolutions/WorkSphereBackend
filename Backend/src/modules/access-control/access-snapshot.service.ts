/**
 * The unified access snapshot (PR 11C). One answer to "what may this person generally see and do
 * here", assembled from the services that already decide. It holds no grants and repeats no
 * policy:
 *
 *   identity, membership, company role   CompanyActorService
 *   member permissions                   CompanyActorService.permissionSubject + computeEffectivePermissions
 *                                        (company-specific overrides, PR 9)
 *   modules, company features, plan      FeatureAvailabilityService.forMember (Module Access,
 *                                        company toggles, subscription; PR 10)
 *   Manager Workspace and permissions    managerAccessView (= GET /manager-access/me)
 *   general capabilities                 AccessControlService (the PR 8 engine and its policies)
 *
 * Everything is computed in one request-scoped context (forced reuse, access-context.ts), so a
 * lookup needed by several sections (the account, the membership, Module Access, the manager
 * scope, plan features) is read once. Nothing is kept after the request.
 *
 * Failure: a section that cannot be read makes its entries "not available" with
 * restriction LOOKUP_FAILED and `complete: false`. A failure never grants anything.
 *
 * The snapshot never replaces an endpoint's own authorization: every route keeps its middleware
 * and its resource checks, and per-record flags still come with the records.
 */
import { createHash } from 'node:crypto';
import { logger } from '../../config/logger';
import { computeEffectivePermissions } from '../permissions/effective-permissions';
import { FeatureAvailabilityService } from '../entitlements/feature-availability.service';
import type { FeatureView } from '../entitlements/feature-availability.service';
import { evaluateSubscription } from '../entitlements/subscription-validity';
import { EntitlementService } from '../../services/entitlement.service';
import { managerAccessView, type ManagerAccessView } from '../manager/services/manager-access-view';
import { isCompanyAdminRole, isSuperAdminRole } from '../manager/services/manager-workspace-access';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';
import { Team } from '../teams/team.model';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';
import { AccessControlService, type MiddlewareCaller } from './access-control.service';
import { CompanyActorService } from './actor.service';
import { memoizeInRequest, withRequestReuse } from './access-context';
import { fromWorkspaceDenial, publicMessage, toPublicDecision } from './access-decision';
import type { AccessDecision, PublicAccessDecision } from './access.types';
import { accessSnapshotMode } from './access-snapshot-rollout';
import {
    ACCESS_SNAPSHOT_SCHEMA_VERSION,
    ACCESS_SNAPSHOT_TTL_SECONDS,
    type AccessSnapshot,
    type SnapshotAvailability,
    type SnapshotCapability,
    type SnapshotModule,
    type SnapshotRestriction,
} from './access-snapshot.types';

/** The verified session: always from `authenticate` (req.user), never from the request body. */
export interface SnapshotCaller {
    userId: string;
    companyId: string;
    role: string;
    impersonating?: boolean;
}

/** Role names that pass every member permission check (as authorizePermissions). */
const PERMISSION_ADMIN_ROLE_NAMES = new Set(['Admin', 'SUPER_ADMIN', 'COMPANY_ADMIN']);
const ADMIN_ROLES = ['COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'];

/**
 * Manager Workspace sections and the permission their route requires (manager.routes.ts).
 * A section is listed only while the workspace is open and the permission is held.
 */
export const MANAGER_SECTIONS: Record<string, string[]> = {
    dashboard: [MANAGER_PERMISSIONS.DASHBOARD_VIEW],
    teams: [MANAGER_PERMISSIONS.TEAMS_VIEW],
    employees: [MANAGER_PERMISSIONS.EMPLOYEE_PROFILE_VIEW],
    projects: [MANAGER_PERMISSIONS.PROJECTS_VIEW],
    tasks: [MANAGER_PERMISSIONS.TASKS_VIEW],
    reports: [MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW, MANAGER_PERMISSIONS.REPORTS_EMPLOYEE_VIEW],
    escalations: [MANAGER_PERMISSIONS.ESCALATIONS_VIEW],
    'leave-requests': [MANAGER_PERMISSIONS.LEAVES_REVIEW],
    'attendance-corrections': [MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW],
};

/** General capabilities answered by the engine's policies (resource-policies.ts CAPABILITY_REQUESTS). */
export const POLICY_CAPABILITY_KEYS = [
    'meetings.quickMeeting.create',
    'calendar.quickMeeting.create',
    'calendar.settings.manage',
    'managerWorkspace.access',
    'projects.create',
    'statusUpdates.review',
    'statusUpdates.view',
    'leave.review',
    'attendance.review',
    'permissions.manage',
    'reports.view',
    'timesheets.view',
    'monitoring.live.view',
    'userReviews.view',
    'members.manage',
    'moduleAccess.manage',
] as const;

/**
 * General capabilities composed from the same layers the route applies before its resource
 * check. Those marked `requiresResource` are only the general part: the record decides the rest.
 */
type LayerCapability = { requiresResource?: true; decide: (caller: MiddlewareCaller) => Promise<AccessDecision> };
const firstRefusal = async (...steps: Array<() => Promise<AccessDecision> | AccessDecision>): Promise<AccessDecision> => {
    let last: AccessDecision | undefined;
    for (const step of steps) {
        last = await step();
        if (!last.allowed) return last;
    }
    return last!;
};
export const LAYER_CAPABILITIES: Record<string, LayerCapability> = {
    // PATCH /projects/:id: module, PROJECT_UPDATE, then the project itself (project-write).
    'projects.edit': {
        requiresResource: true,
        decide: (c) => firstRefusal(() => AccessControlService.decideModule(c, 'projects'), () => AccessControlService.decidePermissions(c, ['PROJECT_UPDATE'])),
    },
    // Tasks are created in a project: module here, the project decides (task-write).
    'tasks.create': { requiresResource: true, decide: (c) => AccessControlService.decideModule(c, 'tasks') },
    'tasks.edit': { requiresResource: true, decide: (c) => AccessControlService.decideModule(c, 'tasks') },
    // /meetings is guarded by the meetings module; each meeting by its own service.
    'meetings.schedule': { decide: (c) => AccessControlService.decideModule(c, 'meetings') },
    // detailed-monitoring.routes.ts: company feature, then the module.
    'monitoring.detailed.view': {
        decide: (c) => firstRefusal(
            () => AccessControlService.decideCompanyFeature(c, 'enableDetailedMonitoring', c.role),
            () => AccessControlService.decideModule(c, 'detailed-monitoring'),
        ),
    },
    // company-settings.routes.ts writes and /company/billing: authorizeRoles(admin roles).
    'company.settings.manage': { decide: async (c) => AccessControlService.decideRoles(c, ADMIN_ROLES) },
    'billing.manage': { decide: async (c) => AccessControlService.decideRoles(c, ADMIN_ROLES) },
};

// ── Reason mapping ───────────────────────────────────────────────────────────────

/** Engine reason codes (access-decision.ts) and feature reasons (feature-decision.ts) as categories. */
export function restrictionOf(reason: string | null | undefined): SnapshotRestriction {
    switch (reason) {
        case 'SUBSCRIPTION_EXPIRED': return 'SUBSCRIPTION_INACTIVE';
        case 'PLAN_NOT_INCLUDED':
        case 'PLAN_UPGRADE_REQUIRED': return 'PLAN_NOT_INCLUDED';
        case 'FEATURE_CONFIGURATION_MISSING': return 'CONFIGURATION_MISSING';
        case 'FEATURE_CONFIGURATION_UNAVAILABLE': return 'CONFIGURATION_UNAVAILABLE';
        case 'FEATURE_DISABLED_BY_ADMIN':
        case 'FEATURE_DISABLED_BY_COMPANY':
        case 'FEATURE_DISABLED':
        case 'FEATURE_ACCESS_DENIED': return 'COMPANY_FEATURE_DISABLED';
        case 'MODULE_ACCESS_RESTRICTED': return 'MODULE_RESTRICTED';
        case 'INSUFFICIENT_PERMISSION':
        case 'MISSING_PERMISSION':
        case 'PERMISSION_REVOKED':
        case 'PERMISSION_NOT_ACTIVE':
        case 'CLIENT_NEEDS_EXPLICIT_GRANT':
        case 'NO_ROLE': return 'PERMISSION_REQUIRED';
        case 'INSUFFICIENT_ROLE': return 'ROLE_REQUIRED';
        case 'SUSPENDED': return 'MANAGER_SUSPENDED';
        case 'NOT_A_MANAGER': return 'NOT_A_MANAGER';
        case 'NO_WORKSPACE_GRANT': return 'WORKSPACE_NOT_GRANTED';
        case 'NO_MEMBERSHIP':
        case 'MEMBERSHIP_NOT_ACTIVE': return 'MEMBERSHIP_INACTIVE';
        case 'QUOTA_LIMIT_REACHED':
        case 'LIMIT_REACHED': return 'QUOTA_REACHED';
        case 'LOOKUP_FAILED': return 'LOOKUP_FAILED';
        default: return 'NOT_AVAILABLE';
    }
}

const LOOKUP_FAILED_MESSAGE = publicMessage('LOOKUP_FAILED')!;

const moduleOf = (view: Pick<FeatureView, 'available' | 'state' | 'reason' | 'message'>): SnapshotModule =>
    view.available
        ? { available: true, state: view.state }
        : { available: false, state: view.state, restriction: restrictionOf(view.reason), reason: view.reason ?? undefined, message: view.message ?? undefined };

const capabilityOf = (decision: PublicAccessDecision, requiresResource?: true): SnapshotCapability => {
    const base: SnapshotCapability = decision.allowed
        ? { allowed: true }
        : { allowed: false, restriction: restrictionOf(decision.reason), reason: decision.reason ?? undefined, message: decision.message ?? undefined };
    return requiresResource ? { ...base, requiresResource } : base;
};

const failedModule = (): SnapshotModule => ({ available: false, state: 'TEMPORARILY_UNAVAILABLE', restriction: 'LOOKUP_FAILED', reason: 'LOOKUP_FAILED', message: LOOKUP_FAILED_MESSAGE });
const failedCapability = (requiresResource?: true): SnapshotCapability =>
    ({ allowed: false, restriction: 'LOOKUP_FAILED', reason: 'LOOKUP_FAILED', message: LOOKUP_FAILED_MESSAGE, ...(requiresResource ? { requiresResource } : {}) });

const hash = (value: unknown): string =>
    createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16);

/** Section result: the value, or `null` when it could not be read. */
async function section<T>(name: string, run: () => Promise<T>): Promise<T | null> {
    try {
        return await run();
    } catch (error: any) {
        logger.warn({ accessSnapshot: 'section-failed', section: name, errorName: error?.name }, '[AccessSnapshot] Section could not be read; reported as not available');
        return null;
    }
}

export class AccessSnapshotService {
    static mode = accessSnapshotMode;

    /**
     * The snapshot for the session person, in its own request-scoped context (lookups shared
     * between sections). `run` lets the caller compute other answers in the same context
     * (GET /module-access/me computes its existing body there, so it is read once).
     */
    static async withContext<T>(run: () => Promise<T>): Promise<T> {
        return withRequestReuse(run);
    }

    static async build(caller: SnapshotCaller): Promise<AccessSnapshot> {
        const { userId, companyId } = caller;
        const role = String(caller.role || '');
        const isSuperAdmin = isSuperAdminRole(role);
        const isCompanyAdmin = isCompanyAdminRole(role);
        const middlewareCaller: MiddlewareCaller = { userId, companyId, role };
        const subject = { userId, companyId, role };

        const [actor, permissionFacts, availability, manager, policyCapabilities, layerCapabilities, leadsTeam] = await Promise.all([
            section('membership', () => CompanyActorService.resolveById(userId, companyId)),
            section('permissions', async () => {
                const account = await AccessControlService.account(userId);
                if (!account) return { all: false, keys: [] as string[], revoked: [] as string[] };
                const permissionSubject: any = await CompanyActorService.permissionSubject(account, companyId);
                if (!permissionSubject) return { all: false, keys: [] as string[], revoked: [] as string[] };
                // ORG 5: organization policies, as the endpoints apply them (rule organization-permissions).
                const computed = await OrgPermissionEngine.adjustEffective(companyId, userId, computeEffectivePermissions(permissionSubject));
                return {
                    all: PERMISSION_ADMIN_ROLE_NAMES.has(String(permissionSubject.role?.name ?? '')),
                    keys: [...computed.effectivePermissions].sort(),
                    revoked: [...computed.revokedPermissions].sort(),
                };
            }),
            section('availability', () => memoizeInRequest(`snapshot-availability:${companyId}:${userId}:${role}`, () =>
                FeatureAvailabilityService.forMember(companyId, userId, role))),
            section('manager', () => managerAccessView(companyId, userId, role)),
            section('capabilities', () => AccessControlService.getCapabilities(subject, [...POLICY_CAPABILITY_KEYS])),
            section('layer-capabilities', async () => {
                const entries = await Promise.all(Object.entries(LAYER_CAPABILITIES).map(async ([key, capability]) =>
                    [key, capabilityOf(toPublicDecision(await capability.decide(middlewareCaller)), capability.requiresResource)] as const));
                return Object.fromEntries(entries) as Record<string, SnapshotCapability>;
            }),
            section('relationships', async () => Boolean(await Team.exists({ companyId, leadId: userId, isActive: { $ne: false } }))),
        ]);

        // Subscription validity: the same cached read the availability used.
        const subscription = await section('subscription', async () => {
            const effective = await EntitlementService.getEffectiveEntitlements(companyId);
            return evaluateSubscription(effective.subscription ? { status: effective.subscription.status, currentPeriodEnd: effective.subscription.currentPeriodEnd, signupBilling: effective.subscription.signupBilling } : null);
        });

        // ── Modules and features ─────────────────────────────────────────────
        const modules: Record<string, SnapshotModule> = {};
        const features: Record<string, SnapshotModule> = {};
        if (availability) {
            for (const m of availability.modules) {
                // requireModuleAccess lets Super Admins through every module.
                modules[m.key] = isSuperAdmin ? { available: true, state: 'ENABLED' } : moduleOf(m);
            }
            for (const f of availability.features) features[f.key] = { ...moduleOf(f), label: f.label };
        }

        // ── Manager Workspace ────────────────────────────────────────────────
        const workspace = this.workspaceOf(manager, subscription?.valid ?? false);
        if (manager && modules.manager?.available && !workspace.available) {
            // The module is granted but the workspace is closed (suspension, identity): navigation follows the workspace.
            modules.manager = { available: false, state: 'RESTRICTED_BY_PERMISSIONS', restriction: workspace.restriction, reason: workspace.reason, message: workspace.message };
        } else if (!manager && modules.manager) {
            modules.manager = failedModule();
        }
        const workspacePermissions = manager?.permissions ?? [];
        const sections = workspace.available
            ? Object.entries(MANAGER_SECTIONS).filter(([, keys]) => keys.some((k) => workspacePermissions.includes(k))).map(([name]) => name)
            : [];

        // ── Capabilities ─────────────────────────────────────────────────────
        const capabilities: Record<string, SnapshotCapability> = {};
        for (const key of POLICY_CAPABILITY_KEYS) {
            const decision = policyCapabilities?.[key];
            capabilities[key] = decision ? capabilityOf(decision) : failedCapability();
        }
        for (const [key, capability] of Object.entries(LAYER_CAPABILITIES)) {
            capabilities[key] = layerCapabilities?.[key] ?? failedCapability(capability.requiresResource);
        }

        const identity = {
            userId,
            companyId,
            role,
            memberType: actor?.memberType ?? null,
            membershipActive: actor ? actor.hasAccess : false,
            isCompanyAdmin: isCompanyAdmin && !isSuperAdmin,
            isSuperAdmin,
            impersonating: Boolean(caller.impersonating),
        };
        const permissions = permissionFacts ?? { all: false, keys: [], revoked: [] };
        const managerSection = {
            isManager: Boolean(manager?.isManager),
            isSuspended: Boolean(manager?.isSuspended),
            workspace,
            permissions: workspace.available ? [...workspacePermissions] : [],
            heldPermissions: manager ? manager.managerPermissions.filter((k) => !manager.inactive.includes(k)) : [],
            inactive: manager?.inactive ?? [],
            sections,
            scope: manager?.scope ?? { teams: 0, projects: 0, employees: 0 },
        };
        const subscriptionSection: AccessSnapshot['subscription'] = {
            active: availability ? availability.subscriptionActive : false,
            canManageBilling: availability ? availability.canManageBilling : false,
            // Billing details only for those who manage billing.
            ...(isCompanyAdmin && subscription ? { state: subscription.state, inGrace: subscription.inGrace } : {}),
        };

        const revisions = {
            membership: hash([identity.role, identity.memberType, identity.membershipActive, identity.isCompanyAdmin]),
            permissions: hash([permissions, capabilities]),
            configuration: hash([modules, features]),
            manager: hash(managerSection),
            subscription: hash([subscriptionSection.active, subscription?.state ?? null]),
        };
        const complete = [actor, permissionFacts, availability, manager, policyCapabilities, layerCapabilities, leadsTeam, subscription].every((v) => v !== null);

        // Valid for the TTL, or until the subscription stops granting access if that is sooner.
        const now = Date.now();
        let expiresAt = now + ACCESS_SNAPSHOT_TTL_SECONDS * 1000;
        const accessEnds = subscription?.valid && subscription.accessEndsAt ? new Date(subscription.accessEndsAt).getTime() : null;
        if (accessEnds !== null && accessEnds > now && accessEnds < expiresAt) expiresAt = accessEnds;
        // ORG 8D: never valid beyond the next start or end of a temporary delegation of this person.
        const delegationBoundary = await section('delegation-boundary', () => OrgPermissionEngine.nextDelegationBoundary(companyId, userId));
        if (delegationBoundary && delegationBoundary.getTime() > now && delegationBoundary.getTime() < expiresAt) expiresAt = delegationBoundary.getTime();

        return {
            schemaVersion: ACCESS_SNAPSHOT_SCHEMA_VERSION,
            revision: hash([revisions, Boolean(leadsTeam)]),
            revisions,
            rollout: { mode: accessSnapshotMode() },
            complete,
            generatedAt: new Date(now).toISOString(),
            expiresAt: new Date(expiresAt).toISOString(),
            refreshAfterSeconds: Math.max(1, Math.floor((expiresAt - now) / 1000)),
            identity,
            relationships: { leadsTeam: Boolean(leadsTeam) },
            permissions,
            modules,
            features,
            capabilities,
            manager: managerSection,
            subscription: subscriptionSection,
        };
    }

    /** The Manager Workspace decision as availability (GET /manager-access/me's reason). */
    static workspaceOf(view: ManagerAccessView | null, subscriptionValid: boolean): SnapshotAvailability {
        if (!view) return { available: false, restriction: 'LOOKUP_FAILED', reason: 'LOOKUP_FAILED', message: LOOKUP_FAILED_MESSAGE };
        if (view.hasAccess) return { available: true };
        const engineReason = fromWorkspaceDenial(view.reason);
        // A plan refusal while the subscription is not valid at all: say that, not "upgrade".
        const restriction = engineReason === 'PLAN_NOT_INCLUDED' && !subscriptionValid ? 'SUBSCRIPTION_INACTIVE' : restrictionOf(engineReason);
        return { available: false, restriction, reason: view.reason ?? undefined, message: publicMessage(engineReason) ?? undefined };
    }

    /**
     * Shadow comparison (PR 11N): the snapshot against the existing answers of the same request.
     * Logs codes and ids only, once a minute per person, company and difference. Returns the
     * differences (tests).
     */
    static compare(snapshot: AccessSnapshot, existing: { effectiveModules?: Record<string, boolean> }): string[] {
        const differences: string[] = [];
        const isAdmin = snapshot.identity.isCompanyAdmin || snapshot.identity.isSuperAdmin;
        if (existing.effectiveModules && !isAdmin) {
            for (const [key, allowed] of Object.entries(existing.effectiveModules)) {
                if (key === 'manager') continue; // compared with the workspace below
                const mine = snapshot.modules[key]?.available ?? false;
                if (mine !== Boolean(allowed)) differences.push(`module:${key}:${allowed ? 'SNAPSHOT_REFUSES' : 'SNAPSHOT_ALLOWS'}`);
            }
        }
        const workspaceCapability = snapshot.capabilities['managerWorkspace.access'];
        // The capability omits the company toggle (the route checks it first); only a snapshot that
        // opens what the engine refuses is a difference.
        if (snapshot.manager.workspace.available && workspaceCapability && !workspaceCapability.allowed) {
            differences.push('managerWorkspace:SNAPSHOT_ALLOWS');
        }
        for (const difference of differences) noteSnapshotDifference(snapshot.identity.userId, snapshot.identity.companyId, difference);
        return differences;
    }
}

const LOG_INTERVAL_MS = 60_000;
const recentlyLogged = new Map<string, number>();
function noteSnapshotDifference(userId: string, companyId: string, difference: string): void {
    const key = `${userId}:${companyId}:${difference}`;
    const now = Date.now();
    if ((recentlyLogged.get(key) || 0) > now - LOG_INTERVAL_MS) return;
    if (recentlyLogged.size > 5000) recentlyLogged.clear();
    recentlyLogged.set(key, now);
    const [sectionName, item, direction] = difference.split(':');
    logger.warn({ accessSnapshot: 'shadow', section: sectionName, item: (item || '').slice(0, 64), direction, userId, companyId }, '[AccessSnapshot] Would differ');
}

export default AccessSnapshotService;
