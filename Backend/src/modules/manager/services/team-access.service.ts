import { Types } from 'mongoose';
import { bumpPolicyRevision, memoizeInRequest } from '../../access-control/access-context';
import { getRedisClient } from '../../../config/redis';
import { AppError } from '../../../utils/AppError';
import { ManagerAssignment } from '../models/manager-assignment.model';
import { ManagerPermission } from '../models/manager-permission.model';
import { Team } from '../../teams/team.model';
import { Project, ProjectInCharge, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Task } from '../../tasks/task.model';
import { User } from '../../users/user.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { CompanyActorService } from '../../access-control/actor.service';
import { applyRule, getRuleMode, noteRuleDifference } from '../../access-control/access-rules';
import {
    MANAGER_BASELINE_PERMISSIONS, MANAGER_IDENTITY_RULE, WriteGrant, grantAllows, isManagerIdentity, narrowerGrant, widerGrant, writeGrantFor,
} from '../../access-control/manager-identity';
import { dropConfidentialReachedThroughTeams } from '../../access-control/confidential-projects';
import { isAdminRoleName } from '../../permissions/effective-permissions';
import { ManagerAssignmentType, ManagerPermissionKey, ALL_MANAGER_PERMISSION_KEYS, DEFAULT_MANAGER_PERMISSIONS } from '../constants/manager.constants';

export interface ManagerAccessScope {
    companyId: Types.ObjectId;
    managerId: Types.ObjectId;
    isCompanyAdmin: boolean;
    isSuperAdmin: boolean;
    isSuspended: boolean;
    permissions: string[];
    primaryTeamIds: Types.ObjectId[];
    additionalTeamIds: Types.ObjectId[];
    allTeamIds: Types.ObjectId[];
    directEmployeeIds: Types.ObjectId[];
    teamEmployeeIds: Types.ObjectId[];
    allAccessibleEmployeeIds: Types.ObjectId[];
    explicitProjectIds: Types.ObjectId[];
    teamProjectIds: Types.ObjectId[];
    allAccessibleProjectIds: Types.ObjectId[];
    /** Reports page only: confidential projects this person takes no part in; nothing of them is counted. */
    hiddenProjectIds?: Types.ObjectId[];
    /** Typed Manager with an active membership in this company (rule: manager-identity). */
    isManagerIdentity: boolean;
    /** Whether a ManagerPermission record exists (missing: default set, or baseline in enforce). */
    hasPermissionRecord: boolean;
    /** What each reachable resource allows beyond viewing, from the assignment access levels. */
    writeAccess: ScopeWriteAccess;
    version: number;
    cachedAt: number;
}

export interface ScopeWriteAccess {
    teams: Record<string, WriteGrant>;
    employees: Record<string, WriteGrant>;
    projects: Record<string, WriteGrant>;
    /** Levels assigned to an employee directly (INDIVIDUAL_EMPLOYEE): they limit changes to that person's work. */
    assignedEmployees?: Record<string, WriteGrant>;
}

/** Bumped when the cached shape changes, so an older cached scope is never reused. */
const SCOPE_VERSION = 3;
const noWriteAccess = (): ScopeWriteAccess => ({ teams: {}, employees: {}, projects: {} });

/** True when `now` allows less than `before` (some permission, or everything). */
const allowsLess = (before: WriteGrant | undefined, now: WriteGrant | undefined): boolean => {
    if (before === undefined) return false;
    if (now === undefined) return true;
    if (now === '*') return false;
    if (before === '*') return true;
    return before.some((p) => !now.includes(p));
};

/**
 * Shadow (rule manager-identity): each resource where the PR 6.1 precedence rules (an explicit
 * assignment wins; the most restrictive explicit one) allow less than "the widest grant wins".
 * At most 20 entries per scope build, which happens at most every 5 minutes per manager.
 */
function notePrecedenceNarrowing(
    write: ScopeWriteAccess,
    implicit: ScopeWriteAccess,
    explicitWidest: ScopeWriteAccess,
    userId: string,
    companyId: string
): void {
    let logged = 0;
    for (const kind of ['teams', 'employees', 'projects'] as const) {
        const ids = new Set([...Object.keys(write[kind]), ...Object.keys(explicitWidest[kind])]);
        for (const id of ids) {
            const before = implicit[kind][id] === undefined ? explicitWidest[kind][id]
                : explicitWidest[kind][id] === undefined ? implicit[kind][id]
                    : widerGrant(implicit[kind][id], explicitWidest[kind][id] as WriteGrant);
            if (!allowsLess(before, write[kind][id])) continue;
            noteRuleDifference(MANAGER_IDENTITY_RULE, {
                reason: 'ASSIGNMENT_PRECEDENCE_NARROWER', userId, companyId,
                resourceType: kind === 'teams' ? 'TEAM' : kind === 'employees' ? 'EMPLOYEE' : 'PROJECT', resourceId: id,
            });
            if (++logged >= 20) return;
        }
    }
}

const CACHE_TTL_SECONDS = 300; // 5 minutes TTL
const memoryScopeCache = new Map<string, { scope: ManagerAccessScope; expiresAt: number }>();

export class TeamAccessService {
    private static getCacheKey(companyId: string, managerId: string): string {
        return `worksphere:cache:manager_scope:${companyId}:${managerId}`;
    }

    /**
     * Clear all in-memory scope cache (useful for testing and cluster synchronization)
     */
    public static clearAllMemoryCache(): void {
        bumpPolicyRevision();
        memoryScopeCache.clear();
    }

    /**
     * Invalidate both Redis and in-memory cache for a manager.
     *
     * By default the change is also announced to every other worker (Redis pub/sub, existing
     * feature-revocation channel, action SCOPE_CHANGED), whose in-memory copies would otherwise
     * live for up to 5 minutes. The revocation service passes `broadcast: false` when it is
     * already delivering an event, so nothing is announced twice.
     */
    public static async invalidateScopeCache(companyId: string, managerId: string, options: { broadcast?: boolean } = {}): Promise<void> {
        bumpPolicyRevision();
        if (options.broadcast !== false) {
            try {
                const { FeatureRevocationService } = await import('../../companyadmin/settings/feature-revocation.service.js');
                await FeatureRevocationService.revokeManagerAccess(companyId, managerId, 'SCOPE_CHANGED');
                return;
            } catch {
                // fall through: at least this worker and Redis are cleared
            }
        }
        const cacheKey = this.getCacheKey(companyId, managerId);
        memoryScopeCache.delete(cacheKey);

        try {
            const redis = getRedisClient();
            if (redis && (redis.status === 'ready' || redis.status === 'connect')) {
                await redis.del(cacheKey).catch(() => {});
            }
        } catch (err: any) {
            console.warn('[TeamAccessService] Redis cache invalidation error:', err?.message);
        }
    }

    /**
     * Resolve complete authorized scope for a manager or admin
     */
    public static async resolveScope(
        companyIdStr: string,
        managerIdStr: string,
        callerRole?: string
    ): Promise<ManagerAccessScope> {
        // Resolved once per request while rule access-engine is on (access-context.ts); as before otherwise.
        return memoizeInRequest(`manager-scope:${companyIdStr}:${managerIdStr}:${String(callerRole ?? '').toUpperCase()}`, () =>
            this.resolveScopeUncached(companyIdStr, managerIdStr, callerRole));
    }

    private static async resolveScopeUncached(
        companyIdStr: string,
        managerIdStr: string,
        callerRole?: string
    ): Promise<ManagerAccessScope> {
        if (!companyIdStr || !Types.ObjectId.isValid(companyIdStr)) {
            throw AppError.badRequest('Invalid company context');
        }
        if (!managerIdStr || !Types.ObjectId.isValid(managerIdStr)) {
            throw AppError.badRequest('Invalid manager identity');
        }

        const companyId = new Types.ObjectId(companyIdStr);
        const managerId = new Types.ObjectId(managerIdStr);
        const cacheKey = this.getCacheKey(companyIdStr, managerIdStr);

        // Scopes are cached for 5 minutes. One that says "company admin" is only reused while
        // the person still is one here, so losing that role applies at once (rule: company-role).
        const isReusable = async (scope: ManagerAccessScope): Promise<boolean> => {
            if (scope.version !== SCOPE_VERSION) return false;
            // Promotion, demotion and membership changes apply on the next request, on every worker:
            // the membership facts are cached per process and evicted (and broadcast) on each write.
            if (!scope.isCompanyAdmin && getRuleMode(MANAGER_IDENTITY_RULE) === 'enforce') {
                const actor = await CompanyActorService.resolveById(managerIdStr, companyIdStr);
                const nowManager = !!actor?.hasAccess && isManagerIdentity({ memberType: actor.memberType, status: 'ACTIVE' });
                if (nowManager !== scope.isManagerIdentity) return false;
            }
            if (!scope.isCompanyAdmin || scope.isSuperAdmin || getRuleMode('company-role') !== 'enforce') return true;
            const current = await CompanyActorService.roleForId(managerIdStr, companyIdStr, 'COMPANY_ADMIN');
            return current.allowed && isAdminRoleName(current.role);
        };

        // Check in-memory cache first
        const memCached = memoryScopeCache.get(cacheKey);
        if (memCached && memCached.expiresAt > Date.now() && (await isReusable(memCached.scope))) {
            return memCached.scope;
        }

        // Check Redis cache next
        try {
            const redis = getRedisClient();
            if (redis && (redis.status === 'ready' || redis.status === 'connect')) {
                const redisData = await redis.get(cacheKey).catch(() => null);
                if (redisData) {
                    const scope = this.fromCached(JSON.parse(redisData));
                    if (scope && (await isReusable(scope))) {
                        memoryScopeCache.set(cacheKey, { scope, expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000 });
                        return scope;
                    }
                }
            }
        } catch {
            // Non-blocking fallback to DB resolution
        }

        // Fetch User and Member records
        const [userDoc, memberDoc, permissionDoc] = await Promise.all([
            User.findById(managerId).populate('role').lean(),
            CompanyMember.findOne({ companyId, userId: managerId }).lean(),
            ManagerPermission.findOne({ companyId, managerId }).lean(),
        ]);

        if (!userDoc) {
            throw AppError.unauthorized('User record not found');
        }

        const empty = (over: Partial<ManagerAccessScope>): ManagerAccessScope => ({
            companyId, managerId, isCompanyAdmin: false, isSuperAdmin: false, isSuspended: false, permissions: [],
            primaryTeamIds: [], additionalTeamIds: [], allTeamIds: [], directEmployeeIds: [], teamEmployeeIds: [],
            allAccessibleEmployeeIds: [], explicitProjectIds: [], teamProjectIds: [], allAccessibleProjectIds: [],
            isManagerIdentity: false, hasPermissionRecord: !!permissionDoc, writeAccess: noWriteAccess(),
            version: SCOPE_VERSION, cachedAt: Date.now(), ...over,
        });

        const roleObj = (userDoc as any).role;
        const accountRole: string = (typeof roleObj === 'string' ? roleObj : roleObj?.name) || callerRole || '';
        const companyRole = await CompanyActorService.roleFor(userDoc as any, companyIdStr, accountRole);
        if (!companyRole.allowed) {
            // No access to this company: nothing in it is in scope. Not cached, so a
            // restored membership applies at once.
            return empty({ isSuspended: true });
        }
        const roleName = companyRole.role.toUpperCase();
        const isSuperAdmin = roleName === 'SUPER_ADMIN';
        const isCompanyAdmin = isSuperAdmin || roleName === 'COMPANY_ADMIN' || roleName === 'ADMIN';
        // Identity comes from this company's membership, never from the global role (rule: manager-identity).
        const identity = isManagerIdentity(memberDoc as any);
        const identityMode = getRuleMode(MANAGER_IDENTITY_RULE);

        // Check suspension
        const isSuspended = !!permissionDoc?.isSuspended || userDoc.status === 'SUSPENDED';

        // Base permissions
        let effectivePermissions: string[] = [];
        if (isCompanyAdmin) {
            // Full administrative access
            effectivePermissions = [...ALL_MANAGER_PERMISSION_KEYS];
        } else if (permissionDoc) {
            const restrictions = new Set(permissionDoc.restrictions || []);
            effectivePermissions = (permissionDoc.permissions || []).filter((p) => !restrictions.has(p));
        } else if (identityMode === 'enforce') {
            // No record: viewing only. Sensitive and write permissions need an admin's explicit choice.
            effectivePermissions = [...MANAGER_BASELINE_PERMISSIONS];
        } else {
            // Missing permission records behave like newly created manager
            // records: they receive the documented default permission set.
            // The resolved scope still restricts access to assigned resources.
            effectivePermissions = [...DEFAULT_MANAGER_PERMISSIONS];
            if (identity) {
                noteRuleDifference(MANAGER_IDENTITY_RULE, { reason: 'MANAGER_DEFAULT_PERMISSIONS', userId: managerIdStr, companyId: companyIdStr });
            }
        }

        // If CompanyAdmin / SuperAdmin: Return full company access
        if (isCompanyAdmin) {
            const [allTeams, allMembers, allProjects] = await Promise.all([
                Team.find({ companyId, isArchived: false }).select('_id').lean(),
                CompanyMember.find({ companyId, status: 'ACTIVE' }).select('userId').lean(),
                Project.find({ companyId, deletedAt: null }).select('_id').lean(),
            ]);

            const allTeamIds = allTeams.map((t) => t._id as Types.ObjectId);
            const allAccessibleEmployeeIds = allMembers.map((m) => m.userId as Types.ObjectId);
            const allAccessibleProjectIds = allProjects.map((p) => p._id as Types.ObjectId);

            const scope = empty({
                isCompanyAdmin: true,
                isSuperAdmin,
                isManagerIdentity: identity,
                permissions: effectivePermissions,
                primaryTeamIds: allTeamIds,
                allTeamIds,
                directEmployeeIds: allAccessibleEmployeeIds,
                teamEmployeeIds: allAccessibleEmployeeIds,
                allAccessibleEmployeeIds,
                explicitProjectIds: allAccessibleProjectIds,
                teamProjectIds: allAccessibleProjectIds,
                allAccessibleProjectIds,
            });

            await this.cacheScope(cacheKey, scope);
            return scope;
        }

        // Not a manager in this company: no manager scope at all (rule in enforce). A Team Lead
        // keeps their team through the team itself, not through manager scope.
        if (!identity && identityMode === 'enforce') {
            const scope = empty({ isSuspended });
            await this.cacheScope(cacheKey, scope);
            return scope;
        }

        // If regular user or suspended manager
        if (isSuspended) {
            const emptyScope = empty({ isSuspended: true, isManagerIdentity: identity });
            await this.cacheScope(cacheKey, emptyScope);
            return emptyScope;
        }

        // Fetch all active assignments for this manager in this company
        const now = new Date();
        const activeAssignments = await ManagerAssignment.find({
            companyId,
            managerId,
            isActive: true,
            startDate: { $lte: now },
            $or: [{ endDate: null }, { endDate: { $gt: now } }],
        }).lean();

        const primaryTeamIdSet = new Set<string>();
        const additionalTeamIdSet = new Set<string>();
        const directEmployeeIdSet = new Set<string>();
        const explicitProjectIdSet = new Set<string>();
        const departmentIdSet = new Set<string>();
        // What each resource allows beyond viewing. Precedence (PR 6.1, docs/ACCESS_CONTROL_BASELINE.md):
        // an explicit assignment on a resource decides for it (the most restrictive, if several);
        // otherwise relationships (lead or manager of a team, in charge of a project) and what
        // the resource inherits from its teams apply, the wider of them winning.
        const explicit = noWriteAccess();
        const implicit = noWriteAccess();
        // Before PR 6.1 the widest grant on a resource won; kept only to log (shadow) where the
        // precedence rules now allow less.
        const explicitWidest = noWriteAccess();
        const grant = (map: Record<string, WriteGrant>, id: string, g: WriteGrant) => { map[id] = widerGrant(map[id], g); };
        const assign = (map: Record<string, WriteGrant>, id: string, g: WriteGrant) => { map[id] = narrowerGrant(map[id], g); };
        const departmentGrant = new Map<string, WriteGrant>();

        // Also check if this manager is directly assigned as leadId or in managerIds on any Team
        const leadTeams = await Team.find({
            companyId,
            $or: [{ leadId: managerId }, { managerIds: managerId }],
            isActive: true,
            isArchived: false,
        })
            .select('_id')
            .lean();
        leadTeams.forEach((t) => {
            primaryTeamIdSet.add(String(t._id));
            grant(implicit.teams, String(t._id), '*');
        });

        // Categorize assignments
        for (const a of activeAssignments) {
            const g = writeGrantFor(a.accessLevel, a.permissions);
            const target = a.teamId ? ['teams', a.teamId] : a.employeeId ? ['employees', a.employeeId] : a.projectId ? ['projects', a.projectId] : null;
            if (target && a.assignmentType !== ManagerAssignmentType.DEPARTMENT) {
                grant(explicitWidest[target[0] as 'teams'], String(target[1]), g);
            }
            if (a.assignmentType === ManagerAssignmentType.PRIMARY_TEAM && a.teamId) {
                primaryTeamIdSet.add(String(a.teamId));
                assign(explicit.teams, String(a.teamId), g);
            } else if (a.assignmentType === ManagerAssignmentType.ADDITIONAL_TEAM && a.teamId) {
                additionalTeamIdSet.add(String(a.teamId));
                assign(explicit.teams, String(a.teamId), g);
            } else if (a.assignmentType === ManagerAssignmentType.INDIVIDUAL_EMPLOYEE && a.employeeId) {
                directEmployeeIdSet.add(String(a.employeeId));
                assign(explicit.employees, String(a.employeeId), g);
            } else if (a.assignmentType === ManagerAssignmentType.PROJECT_SPECIFIC && a.projectId) {
                explicitProjectIdSet.add(String(a.projectId));
                assign(explicit.projects, String(a.projectId), g);
            } else if (a.assignmentType === ManagerAssignmentType.DEPARTMENT && a.departmentId) {
                departmentIdSet.add(String(a.departmentId));
                departmentGrant.set(String(a.departmentId), narrowerGrant(departmentGrant.get(String(a.departmentId)), g));
            }
        }

        // If department assignments exist, add teams belonging to those departments
        if (departmentIdSet.size > 0) {
            const deptTeams = await Team.find({
                companyId,
                departmentId: { $in: Array.from(departmentIdSet).map((id) => new Types.ObjectId(id)) },
                isActive: true,
                isArchived: false,
            })
                .select('_id departmentId')
                .lean();
            deptTeams.forEach((t) => {
                additionalTeamIdSet.add(String(t._id));
                grant(implicit.teams, String(t._id), departmentGrant.get(String((t as any).departmentId)) ?? []);
            });
        }

        const allTeamIdSet = new Set<string>([...primaryTeamIdSet, ...additionalTeamIdSet]);
        const allTeamIds = Array.from(allTeamIdSet).map((id) => new Types.ObjectId(id));

        // Fetch team members and team projects for all assigned teams
        const teamEmployeeIdSet = new Set<string>();
        const teamProjectIdSet = new Set<string>();

        if (allTeamIds.length > 0) {
            const teams = await Team.find({
                _id: { $in: allTeamIds },
                companyId,
                isActive: true,
                isArchived: false,
            })
                .select('memberIds projectIds leadId')
                .lean();

            for (const t of teams) {
                // People and projects of a team carry the team's level.
                const g = explicit.teams[String(t._id)] ?? implicit.teams[String(t._id)] ?? [];
                if (t.leadId) {
                    teamEmployeeIdSet.add(String(t.leadId));
                    grant(implicit.employees, String(t.leadId), g);
                }
                if (Array.isArray(t.memberIds)) {
                    t.memberIds.forEach((mId) => {
                        teamEmployeeIdSet.add(String(mId));
                        grant(implicit.employees, String(mId), g);
                    });
                }
                if (Array.isArray(t.projectIds)) {
                    t.projectIds.forEach((pId) => {
                        teamProjectIdSet.add(String(pId));
                        grant(implicit.projects, String(pId), g);
                    });
                }
            }
        }

        // Also check ProjectInCharge: projects where manager is in-charge
        const inChargeProjects = await ProjectInCharge.find({ userId: managerId }).select('projectId').lean();
        inChargeProjects.forEach((ic) => {
            explicitProjectIdSet.add(String(ic.projectId));
            grant(implicit.projects, String(ic.projectId), '*');
        });

        // Explicit assignments decide; the rest comes from relationships and teams.
        const write = noWriteAccess();
        for (const kind of ['teams', 'employees', 'projects'] as const) {
            Object.assign(write[kind], implicit[kind], explicit[kind]);
        }
        write.assignedEmployees = { ...explicit.employees };
        if (identity && getRuleMode(MANAGER_IDENTITY_RULE) === 'shadow') {
            notePrecedenceNarrowing(write, implicit, explicitWidest, managerIdStr, companyIdStr);
        }

        // A team link never opens a confidential project; only a direct relationship does,
        // as in ProjectService.canAccessProject (rule: project-write).
        await dropConfidentialReachedThroughTeams(
            companyIdStr, managerId, teamProjectIdSet, [...teamProjectIdSet].filter((id) => !explicitProjectIdSet.has(id))
        );
        for (const id of Object.keys(write.projects)) {
            if (!teamProjectIdSet.has(id) && !explicitProjectIdSet.has(id)) delete write.projects[id];
        }

        // Combine employees (union of direct employees and team members)
        const allAccessibleEmployeeIdSet = new Set<string>([
            ...directEmployeeIdSet,
            ...teamEmployeeIdSet,
        ]);

        // Combine projects (union of explicit projects and team projects)
        const allAccessibleProjectIdSet = new Set<string>([
            ...explicitProjectIdSet,
            ...teamProjectIdSet,
        ]);

        const scope = empty({
            isSuspended,
            isManagerIdentity: identity,
            permissions: effectivePermissions,
            primaryTeamIds: Array.from(primaryTeamIdSet).map((id) => new Types.ObjectId(id)),
            additionalTeamIds: Array.from(additionalTeamIdSet).map((id) => new Types.ObjectId(id)),
            allTeamIds,
            directEmployeeIds: Array.from(directEmployeeIdSet).map((id) => new Types.ObjectId(id)),
            teamEmployeeIds: Array.from(teamEmployeeIdSet).map((id) => new Types.ObjectId(id)),
            allAccessibleEmployeeIds: Array.from(allAccessibleEmployeeIdSet).map((id) => new Types.ObjectId(id)),
            explicitProjectIds: Array.from(explicitProjectIdSet).map((id) => new Types.ObjectId(id)),
            teamProjectIds: Array.from(teamProjectIdSet).map((id) => new Types.ObjectId(id)),
            allAccessibleProjectIds: Array.from(allAccessibleProjectIdSet).map((id) => new Types.ObjectId(id)),
            writeAccess: write,
        });

        // Shadow: say when someone who is not a manager here holds manager scope today.
        if (!identity && identityMode === 'shadow' && (allTeamIds.length > 0 || allAccessibleProjectIdSet.size > 0)) {
            noteRuleDifference(MANAGER_IDENTITY_RULE, { reason: 'MANAGER_SCOPE_WITHOUT_IDENTITY', userId: managerIdStr, companyId: companyIdStr });
        }

        await this.cacheScope(cacheKey, scope);
        return scope;
    }

    /** Rebuilds a cached scope; null when it is from an older shape. */
    private static fromCached(parsed: any): ManagerAccessScope | null {
        if (!parsed || parsed.version !== SCOPE_VERSION) return null;
        const ids = (list: string[] | undefined) => (list || []).map((id) => new Types.ObjectId(id));
        return {
            companyId: new Types.ObjectId(parsed.companyId),
            managerId: new Types.ObjectId(parsed.managerId),
            isCompanyAdmin: parsed.isCompanyAdmin,
            isSuperAdmin: parsed.isSuperAdmin,
            isSuspended: parsed.isSuspended,
            permissions: parsed.permissions,
            primaryTeamIds: ids(parsed.primaryTeamIds),
            additionalTeamIds: ids(parsed.additionalTeamIds),
            allTeamIds: ids(parsed.allTeamIds),
            directEmployeeIds: ids(parsed.directEmployeeIds),
            teamEmployeeIds: ids(parsed.teamEmployeeIds),
            allAccessibleEmployeeIds: ids(parsed.allAccessibleEmployeeIds),
            explicitProjectIds: ids(parsed.explicitProjectIds),
            teamProjectIds: ids(parsed.teamProjectIds),
            allAccessibleProjectIds: ids(parsed.allAccessibleProjectIds),
            isManagerIdentity: !!parsed.isManagerIdentity,
            hasPermissionRecord: !!parsed.hasPermissionRecord,
            writeAccess: parsed.writeAccess || noWriteAccess(),
            version: parsed.version,
            cachedAt: parsed.cachedAt,
        };
    }

    private static async cacheScope(cacheKey: string, scope: ManagerAccessScope): Promise<void> {
        memoryScopeCache.set(cacheKey, { scope, expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000 });

        try {
            const redis = getRedisClient();
            if (redis && (redis.status === 'ready' || redis.status === 'connect')) {
                const idList = (list: Types.ObjectId[]) => list.map((id) => id.toString());
                const serializable = {
                    companyId: scope.companyId.toString(),
                    managerId: scope.managerId.toString(),
                    isCompanyAdmin: scope.isCompanyAdmin,
                    isSuperAdmin: scope.isSuperAdmin,
                    isSuspended: scope.isSuspended,
                    permissions: scope.permissions,
                    primaryTeamIds: idList(scope.primaryTeamIds),
                    additionalTeamIds: idList(scope.additionalTeamIds),
                    allTeamIds: idList(scope.allTeamIds),
                    directEmployeeIds: idList(scope.directEmployeeIds),
                    teamEmployeeIds: idList(scope.teamEmployeeIds),
                    allAccessibleEmployeeIds: idList(scope.allAccessibleEmployeeIds),
                    explicitProjectIds: idList(scope.explicitProjectIds),
                    teamProjectIds: idList(scope.teamProjectIds),
                    allAccessibleProjectIds: idList(scope.allAccessibleProjectIds),
                    isManagerIdentity: scope.isManagerIdentity,
                    hasPermissionRecord: scope.hasPermissionRecord,
                    writeAccess: scope.writeAccess,
                    version: scope.version,
                    cachedAt: scope.cachedAt,
                };
                await redis.setex(cacheKey, CACHE_TTL_SECONDS, JSON.stringify(serializable)).catch(() => {});
            }
        } catch {
            // Ignore redis caching failure
        }
    }

    /**
     * Whether this scope lets the manager use `permission` on a resource (rule: manager-identity).
     * The permission must be held, and one way of reaching the resource must allow it at its
     * access level (READ_ONLY never; LIMITED if listed; FULL yes). Admins: always.
     */
    public static scopeAllows(
        scope: ManagerAccessScope,
        permission: string,
        targets: { projectIds?: unknown[]; employeeIds?: unknown[]; teamIds?: unknown[] }
    ): boolean {
        if (scope.isCompanyAdmin || scope.isSuperAdmin) return true;
        if (scope.isSuspended || !scope.permissions.includes(permission)) return false;
        const w = scope.writeAccess || noWriteAccess();
        const list = (ids?: unknown[]) => (ids || []).filter(Boolean).map(String);
        // The main resource (the project; else the team; else the employee) must allow it.
        const assigned = w.assignedEmployees || {};
        const [main, rest] = list(targets.projectIds).length ? [w.projects, [[assigned, targets.employeeIds]] as const]
            : list(targets.teamIds).length ? [w.teams, [[assigned, targets.employeeIds]] as const]
                : [w.employees, [] as const];
        const mainIds = list(targets.projectIds).length ? list(targets.projectIds) : list(targets.teamIds).length ? list(targets.teamIds) : list(targets.employeeIds);
        if (mainIds.length === 0 || !mainIds.every((id) => grantAllows(main[id], permission))) return false;
        // A level assigned to the person concerned (the task's assignee) must not refuse it: an
        // explicit READ_ONLY never turns into write access through another relationship.
        return rest.every(([map, ids]) => list(ids as unknown[]).every((id) => map[id] === undefined || grantAllows(map[id], permission)));
    }

    /** Whether View only / Limited / Full decide what a manager may change. */
    public static accessLevelsApply(): boolean {
        return getRuleMode(MANAGER_IDENTITY_RULE) === 'enforce' || getRuleMode('manager-permissions') === 'enforce';
    }

    /** What the screens offer for a resource: the same answer the operation itself gives. */
    public static mayChange(scope: ManagerAccessScope, permission: string, targets: { projectIds?: unknown[]; employeeIds?: unknown[] }): boolean {
        if (scope.isCompanyAdmin || scope.isSuperAdmin) return true;
        if (scope.isSuspended || !scope.permissions.includes(permission)) return false;
        return !this.accessLevelsApply() || this.scopeAllows(scope, permission, targets);
    }

    /**
     * Applies scopeAllows through the rule: shadow logs, enforce refuses with 403. Off allows,
     * unless rule manager-permissions is on: then the access level the admin chose decides too.
     */
    public static assertScopeAllows(
        scope: ManagerAccessScope,
        permission: string,
        targets: { projectIds?: unknown[]; employeeIds?: unknown[]; teamIds?: unknown[] },
        resource: { type: string; id?: unknown }
    ): void {
        const levelRefusal = 'Forbidden: Your access level for this resource does not allow this change';
        const allowed = this.scopeAllows(scope, permission, targets);
        if (getRuleMode(MANAGER_IDENTITY_RULE) === 'off') {
            if (!allowed && this.accessLevelsApply()) throw AppError.forbidden(levelRefusal);
            return;
        }
        if (!applyRule(MANAGER_IDENTITY_RULE, allowed, {
            reason: 'MANAGER_ACCESS_LEVEL',
            userId: scope.managerId,
            companyId: scope.companyId,
            resourceType: resource.type,
            resourceId: resource.id,
        })) {
            throw AppError.forbidden(levelRefusal);
        }
    }

    // ─── Resource Access Checks ───────────────────────────────────────────────

    public static async canAccessTeam(companyId: string, managerId: string, teamId: string): Promise<boolean> {
        const scope = await this.resolveScope(companyId, managerId);
        if (scope.isCompanyAdmin) return true;
        if (scope.isSuspended) return false;
        return scope.allTeamIds.some((id) => id.toString() === teamId);
    }

    public static async assertTeamAccess(companyId: string, managerId: string, teamId: string): Promise<void> {
        const allowed = await this.canAccessTeam(companyId, managerId, teamId);
        if (!allowed) {
            throw AppError.forbidden('Forbidden: You do not have access to this team');
        }
    }

    public static async canAccessEmployee(companyId: string, managerId: string, employeeId: string): Promise<boolean> {
        const scope = await this.resolveScope(companyId, managerId);
        if (scope.isCompanyAdmin) return true;
        if (scope.isSuspended) return false;
        return scope.allAccessibleEmployeeIds.some((id) => id.toString() === employeeId);
    }

    public static async assertEmployeeAccess(companyId: string, managerId: string, employeeId: string): Promise<void> {
        const allowed = await this.canAccessEmployee(companyId, managerId, employeeId);
        if (!allowed) {
            throw AppError.forbidden('Forbidden: You do not have access to this employee');
        }
    }

    public static async canAccessProject(companyId: string, managerId: string, projectId: string): Promise<boolean> {
        const scope = await this.resolveScope(companyId, managerId);
        if (scope.isCompanyAdmin) return true;
        if (scope.isSuspended) return false;
        return scope.allAccessibleProjectIds.some((id) => id.toString() === projectId);
    }

    public static async assertProjectAccess(companyId: string, managerId: string, projectId: string): Promise<void> {
        const allowed = await this.canAccessProject(companyId, managerId, projectId);
        if (!allowed) {
            throw AppError.forbidden('Forbidden: You do not have access to this project');
        }
    }

    public static async canAccessTask(companyId: string, managerId: string, taskId: string): Promise<boolean> {
        const scope = await this.resolveScope(companyId, managerId);
        if (scope.isCompanyAdmin) return true;
        if (scope.isSuspended) return false;

        const task = await Task.findOne({ _id: taskId, companyId }).select('projectId assignedToId createdBy').lean();
        if (!task) return false;

        // Accessible if project is accessible, or assignedTo is an accessible employee, or manager created it
        if (task.projectId && scope.allAccessibleProjectIds.some((id) => id.equals(task.projectId as any))) {
            return true;
        }
        if (task.assignedToId && scope.allAccessibleEmployeeIds.some((id) => id.equals(task.assignedToId as any))) {
            return true;
        }
        if (task.createdBy && String(task.createdBy) === managerId) {
            return true;
        }
        return false;
    }

    public static async assertTaskAccess(companyId: string, managerId: string, taskId: string): Promise<void> {
        const allowed = await this.canAccessTask(companyId, managerId, taskId);
        if (!allowed) {
            throw AppError.forbidden('Forbidden: You do not have access to this task');
        }
    }

    public static async hasPermission(
        companyId: string,
        managerId: string,
        permission: ManagerPermissionKey | string
    ): Promise<boolean> {
        const scope = await this.resolveScope(companyId, managerId);
        if (scope.isCompanyAdmin) return true;
        if (scope.isSuspended) return false;
        return scope.permissions.includes(permission);
    }

    public static async assertPermission(
        companyId: string,
        managerId: string,
        permission: ManagerPermissionKey | string
    ): Promise<void> {
        const allowed = await this.hasPermission(companyId, managerId, permission);
        if (!allowed) {
            throw AppError.forbidden(`Forbidden: Missing required manager permission: ${permission}`);
        }
    }

    public static async hasManagerAccess(companyId: string, managerId: string): Promise<boolean> {
        try {
            const scope = await this.resolveScope(companyId, managerId);
            if (scope.isCompanyAdmin) return true;
            if (scope.isSuspended) return false;
            return scope.permissions.length > 0;
        } catch {
            return false;
        }
    }
}
export default TeamAccessService;
