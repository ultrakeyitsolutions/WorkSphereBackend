/**
 * Who may change a project (rule: project-write).
 *
 * Not another permission system. It combines what already exists:
 *   - the company role (CompanyActorService) and Company Admin (AdminAccessService)
 *   - permissions (computeEffectivePermissions: role + default-on − revoked + granted)
 *   - the project's own records (creator, in-charge, members, clients, linked teams)
 *   - a manager's scope (TeamAccessService)
 * and applies the decisions agreed in docs/ACCESS_CONTROL_BASELINE.md:
 *   clients are read-only by default; editing needs the permission AND an authorized
 *   relationship to the project; deleting needs explicit authorization.
 *
 * Seeing a project (visible to all, a linked team) never lets anyone change it.
 *
 *   EDIT     details, status, archive, pin, hold / activate
 *   MANAGE   settings (visibility, confidentiality), members, in-charge, clients, team links
 *   DELETE   soft delete
 *
 * Everyone's relationships are read once per request for all projects in question, so a
 * list costs the same few queries whatever its length. Department and team permission
 * inheritance can be added as another relationship in `relationsFor`.
 */
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { AppError } from '../../utils/AppError';
import { computeEffectivePermissions } from '../permissions/effective-permissions';
import { UserService } from '../users/user.service';
import { Team } from '../teams/team.model';
import { Project, ProjectClient, ProjectInCharge, ProjectSettings, ProjectTeamMember } from '../companyadmin/projects/project.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { AdminAccessService, SessionUser } from './admin-access.service';
import { CompanyActorService } from './actor.service';
import { applyRule, getRuleMode, noteRuleDifference, RuleMode } from './access-rules';
import { memoizeInRequest } from './access-context';
import { decideManagerAct, MANAGER_PERMISSIONS_RULE } from './manager-permission-gate';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';
import { ORG_PERMISSIONS_RULE } from '../organization/permissions/org-permission-catalogue';
import type { ResourceOrgContext } from '../organization/permissions/org-permission.types';
import { holdsFor, type ActorOrgFacts } from './org-resource-holds';
import { switchedOff, switchesOn, switchOf } from './access-switches';

const RULE = 'project-write' as const;

export type ProjectWriteAction = 'EDIT' | 'MANAGE' | 'DELETE';

/** Permissions from the existing catalogue. */
export const PROJECT_PERMISSIONS = {
    CREATE: 'PROJECT_CREATE',
    UPDATE: 'PROJECT_UPDATE',
    DELETE: 'PROJECT_DELETE',
} as const;

const CLIENT_MEMBER_TYPE = 'CLIENT';
const MANAGER = 'MANAGER';

/** What the response tells clients about one project (`canEdit` / `isEdit` / `canDelete` already exist). */
export interface ProjectCapabilities {
    canEdit: boolean;
    canManage: boolean;
    canDelete: boolean;
}

/** The person acting, read once per request. */
export interface ProjectActor {
    userId: string;
    companyId: string;
    isAdmin: boolean;
    /** May use this company at all (active membership, or their home company). */
    hasAccess: boolean;
    isClient: boolean;
    isManager: boolean;
    role: string;
    /** Effective permissions in this company. */
    effective: Set<string>;
    /** Permissions a Company Admin granted to this person explicitly (in this company, PR 9). */
    granted: Set<string>;
    /** Permissions a Company Admin revoked from this person (in this company, PR 9). */
    revoked?: Set<string>;
    /**
     * ORG 5: organization policy decisions (rule organization-permissions not off). In enforce,
     * `effective` already includes the general organization answer; record decisions use these.
     */
    org?: ActorOrgFacts;
}

/** How the person relates to the projects in question (ids as strings). */
export interface ProjectRelations {
    inCharge: Set<string>;
    member: Set<string>;
    client: Set<string>;
    /** Through a team they belong to, lead or manage. */
    teamLinked: Set<string>;
    /** In their Manager Workspace scope. */
    managerScope: Set<string>;
    /**
     * In scope AND allowed MANAGER_PROJECT_ASSIGN there (held, level FULL or LIMITED with it).
     * Rule manager-permissions (enforce): a manager who only reaches a project through their scope
     * manages its people and settings only with this (PR 7).
     */
    managerAssign?: Set<string>;
    confidential: Set<string>;
    /** "Visible to all": every member of the company can open it (unless confidential). */
    visibleToAll: Set<string>;
    /** ORG 5: organizational facts of each project (teams, departments), when the actor has `org`. */
    orgContexts?: Map<string, ResourceOrgContext>;
}

/** The fields of a project used here. */
export interface ProjectRef {
    _id: unknown;
    createdById?: unknown;
}

/** The permission whose On / Off switch covers each action. */
const SWITCH_OF_ACTION: Record<ProjectWriteAction | 'CREATE', string> = {
    CREATE: 'PROJECT_CREATE', EDIT: 'PROJECT_UPDATE', MANAGE: 'PROJECT_UPDATE', DELETE: 'PROJECT_DELETE',
};

export class ProjectAccessService {
    static mode(): RuleMode {
        return getRuleMode(RULE);
    }

    /** The person in this company: role, permissions, membership. Two to six queries, once per request. */
    static async actor(user: SessionUser): Promise<ProjectActor> {
        // Read once per request while rule access-engine is on (access-context.ts); as before otherwise.
        return memoizeInRequest(`project-actor:${user.userId}:${String(user.companyId || '')}:${user.role ?? ''}`, () => this.actorUncached(user));
    }

    private static async actorUncached(user: SessionUser): Promise<ProjectActor> {
        const companyId = String(user.companyId || '');
        const base: ProjectActor = {
            userId: user.userId, companyId, isAdmin: false, hasAccess: false, isClient: false, isManager: false,
            role: '', effective: new Set(), granted: new Set(),
        };
        if (!companyId || !Types.ObjectId.isValid(companyId)) return base;
        if (await AdminAccessService.isCompanyAdmin(user)) return { ...base, isAdmin: true, hasAccess: true };

        const [companyActor, account] = await Promise.all([
            CompanyActorService.resolveById(user.userId, companyId),
            UserService.findById(user.userId),
        ]);
        if (!companyActor?.hasAccess || !account) return base;
        // Grants and revocations of this company (PR 9, rule company-member-permissions).
        const subject = await CompanyActorService.withRole(account as any, companyActor.role, companyId);
        const computed = computeEffectivePermissions(subject);
        const { grantedPermissions, revokedPermissions } = computed;
        // ORG 5: organization policies (rule organization-permissions; off reads nothing).
        const orgMode = OrgPermissionEngine.mode(companyId);
        let effectivePermissions = computed.effectivePermissions;
        let org: ActorOrgFacts | undefined;
        if (orgMode !== 'off' && !OrgPermissionEngine.isAdminRole(computed.roleName)) {
            try {
                effectivePermissions = (await OrgPermissionEngine.adjustEffective(companyId, user.userId, computed)).effectivePermissions;
                org = { mode: orgMode, decisions: await OrgPermissionEngine.decisions(companyId, user.userId), legacyEffective: new Set(computed.effectivePermissions) };
            } catch (error: any) {
                effectivePermissions = computed.effectivePermissions;
                logger.warn({ accessRule: ORG_PERMISSIONS_RULE, errorName: error?.name }, '[OrgPermissions] Actor lookup failed; existing answer kept');
            }
        }
        return {
            ...base,
            hasAccess: true,
            role: companyActor.role,
            isClient: companyActor.memberType === CLIENT_MEMBER_TYPE,
            isManager: companyActor.role.toUpperCase() === MANAGER || companyActor.memberType === MANAGER,
            effective: new Set(effectivePermissions),
            granted: new Set(grantedPermissions),
            revoked: new Set(revokedPermissions),
            org,
        };
    }

    /** Relationships to these projects, in a fixed number of queries for any number of projects. */
    static async relationsFor(actor: ProjectActor, projectIds: unknown[]): Promise<ProjectRelations> {
        const empty: ProjectRelations = {
            inCharge: new Set(), member: new Set(), client: new Set(), teamLinked: new Set(), managerScope: new Set(), confidential: new Set(),
            visibleToAll: new Set(), managerAssign: new Set(),
        };
        if (actor.isAdmin || !actor.hasAccess || projectIds.length === 0) return empty;
        const ids = projectIds.map((id) => new Types.ObjectId(String(id)));
        const userId = new Types.ObjectId(actor.userId);
        const companyId = new Types.ObjectId(actor.companyId);
        const idsOf = (rows: any[], field = 'projectId') => new Set(rows.map((row) => String(row[field])));

        const [inCharge, member, client, teams, settings, managerScope] = await Promise.all([
            ProjectInCharge.find({ userId, projectId: { $in: ids } }, 'projectId', { lean: true }),
            ProjectTeamMember.find({ userId, projectId: { $in: ids } }, 'projectId', { lean: true }),
            ProjectClient.find({ userId, projectId: { $in: ids } }, 'projectId', { lean: true }),
            Team.find(
                { companyId, projectIds: { $in: ids }, isArchived: false, $or: [{ memberIds: userId }, { leadId: userId }, { managerIds: userId }] },
                'projectIds',
                { lean: true }
            ),
            ProjectSettings.find(
                { projectId: { $in: ids }, $or: [{ isConfidential: true }, { isVisibleToAll: true }] },
                'projectId isConfidential isVisibleToAll',
                { lean: true }
            ),
            actor.isManager
                ? TeamAccessService.resolveScope(actor.companyId, actor.userId, actor.role).then((scope) => {
                    const inScope = scope.isSuspended ? [] : scope.allAccessibleProjectIds.map(String);
                    const assign = inScope.filter((id) =>
                        decideManagerAct(scope, MANAGER_PERMISSIONS.PROJECT_ASSIGN, { projectIds: [id] }).allowed);
                    return { inScope: new Set(inScope), assign: new Set(assign) };
                })
                : Promise.resolve({ inScope: new Set<string>(), assign: new Set<string>() }),
        ]);
        const wanted = new Set(ids.map(String));
        const teamLinked = new Set<string>();
        for (const team of teams as any[]) for (const id of team.projectIds || []) if (wanted.has(String(id))) teamLinked.add(String(id));
        const result: ProjectRelations = {
            inCharge: idsOf(inCharge as any[]),
            member: idsOf(member as any[]),
            client: idsOf(client as any[]),
            teamLinked,
            managerScope: managerScope.inScope,
            managerAssign: managerScope.assign,
            confidential: idsOf((settings as any[]).filter((row) => row.isConfidential)),
            visibleToAll: idsOf((settings as any[]).filter((row) => row.isVisibleToAll)),
        };
        // ORG 5: teams and departments of each project, from the server's records (never the request).
        if (actor.org) {
            const projects = await this.projectOwners(projectIds, actor.companyId);
            result.orgContexts = await OrgPermissionEngine.projectContexts(actor.companyId, actor.userId, projects, result);
        }
        return result;
    }

    /** The project ids' creators (for organization OWN scope), read only when organization policies apply. */
    private static async projectOwners(projectIds: unknown[], companyId?: string): Promise<Array<{ _id: unknown; createdById?: unknown }>> {
        // ORG 6I: read once per request and project (OrgPermissionEngine.projectFacts), not per check.
        if (companyId) {
            const facts = await OrgPermissionEngine.projectFacts(companyId, projectIds);
            return [...facts].map(([id, fact]) => ({ _id: id, createdById: fact.createdById }));
        }
        return (Project as any).find({ _id: { $in: projectIds.map((id) => new Types.ObjectId(String(id))) } }, '_id createdById', { lean: true });
    }

    /**
     * The decision itself, from what was loaded; no query.
     * @param useOrg apply organization policies (ORG 5): by default when rule
     *        organization-permissions is enforced for the actor's company. False: exactly the
     *        decision before ORG 5.
     */
    static decide(actor: ProjectActor, relations: ProjectRelations, project: ProjectRef, action: ProjectWriteAction, useOrg = actor.org?.mode === 'enforce'): boolean {
        if (actor.isAdmin) return true;
        if (!actor.hasAccess) return false;
        const id = String(project._id);
        const isCreator = !!project.createdById && String(project.createdById) === actor.userId;

        // Clients hold no default-on permission: only what an admin granted them explicitly.
        // ORG 5: per record, an organization DENY removes the permission and an organization
        // grant whose scope covers the record stands in for the relationship (org-resource-holds.ts).
        const hold = holdsFor(actor, relations.orgContexts, id, useOrg);
        const holds = (permission: string) => hold(permission).held;
        const explicitly = (permission: string) => hold(permission).explicit;
        const covered = (permission: string) => hold(permission).covers;

        // Relationships that make someone responsible for the project.
        const manages = isCreator || relations.inCharge.has(id) || relations.managerScope.has(id);
        // Relationships that only let someone take part. A team link never opens a confidential project.
        const takesPart = relations.member.has(id) || relations.client.has(id)
            || (relations.teamLinked.has(id) && !relations.confidential.has(id));

        switch (action) {
            case 'EDIT':
                return (holds(PROJECT_PERMISSIONS.UPDATE) && (manages || covered(PROJECT_PERMISSIONS.UPDATE)))
                    || (explicitly(PROJECT_PERMISSIONS.UPDATE) && takesPart);
            case 'MANAGE': {
                // Through the manager scope alone, managing people and settings also needs
                // MANAGER_PROJECT_ASSIGN there (rule manager-permissions, enforce).
                const viaScopeOnly = !isCreator && !relations.inCharge.has(id) && relations.managerScope.has(id);
                if (viaScopeOnly && getRuleMode(MANAGER_PERMISSIONS_RULE) === 'enforce' && !relations.managerAssign?.has(id)) return false;
                return holds(PROJECT_PERMISSIONS.UPDATE) && (manages || covered(PROJECT_PERMISSIONS.UPDATE));
            }
            case 'DELETE':
                // The creator keeps deleting their own project, as today (clients only with the permission).
                return (isCreator && !actor.isClient) || (holds(PROJECT_PERMISSIONS.DELETE) && (manages || takesPart || covered(PROJECT_PERMISSIONS.DELETE)));
        }
    }

    /**
     * Delete while its switch is On: every project the person can open, "visible to all" ones
     * included (as editing works). Never a confidential project, never a client.
     */
    static deletesWhenOn(actor: ProjectActor, relations: ProjectRelations, project: ProjectRef): boolean {
        return this.decide(actor, relations, project, 'DELETE') || this.opensForEveryone(actor, relations, project);
    }

    /** The person can open this project only because it is visible to the whole company. */
    static opensForEveryone(actor: ProjectActor, relations: ProjectRelations, project: { _id: unknown }): boolean {
        const id = String(project._id);
        return actor.hasAccess && !actor.isClient && relations.visibleToAll.has(id) && !relations.confidential.has(id);
    }

    /** ORG 5 shadow: logs a record decision that organization policies would change. */
    static noteOrgDifference(actor: ProjectActor, relations: ProjectRelations, project: ProjectRef, action: ProjectWriteAction, resourceType = 'PROJECT'): void {
        if (actor.org?.mode !== 'shadow') return;
        const before = this.decide(actor, relations, project, action, false);
        const after = this.decide(actor, relations, project, action, true);
        if (before !== after) {
            noteRuleDifference(ORG_PERMISSIONS_RULE, {
                reason: `${after ? 'ORG_WOULD_ALLOW' : 'ORG_WOULD_REFUSE'}.${resourceType}_${action}`,
                userId: actor.userId, companyId: actor.companyId, resourceType, resourceId: String(project._id),
            });
        }
    }

    /** Shadow: a manager managing a project through scope alone, without MANAGER_PROJECT_ASSIGN there. */
    private static noteProjectAssign(actor: ProjectActor, relations: ProjectRelations, project: ProjectRef): void {
        if (getRuleMode(MANAGER_PERMISSIONS_RULE) !== 'shadow') return;
        const id = String(project._id);
        const isCreator = !!project.createdById && String(project.createdById) === actor.userId;
        if (!isCreator && !relations.inCharge.has(id) && relations.managerScope.has(id) && !relations.managerAssign?.has(id)) {
            noteRuleDifference(MANAGER_PERMISSIONS_RULE, {
                reason: 'MANAGER_PROJECT_ASSIGN_NOT_HELD', userId: actor.userId, companyId: actor.companyId, resourceType: 'PROJECT', resourceId: id,
            });
        }
    }

    static capabilities(actor: ProjectActor, relations: ProjectRelations, project: ProjectRef): ProjectCapabilities {
        return {
            canEdit: this.decide(actor, relations, project, 'EDIT'),
            canManage: this.decide(actor, relations, project, 'MANAGE'),
            canDelete: this.decide(actor, relations, project, 'DELETE'),
        };
    }

    /** Creating a project: the permission, which clients only have when granted explicitly. */
    static canCreate(actor: ProjectActor): boolean {
        if (actor.isAdmin) return true;
        if (!actor.hasAccess || !actor.effective.has(PROJECT_PERMISSIONS.CREATE)) return false;
        return !actor.isClient || actor.granted.has(PROJECT_PERMISSIONS.CREATE);
    }

    /**
     * Applies the rule to one action on one project.
     * @param todayAllowed what the endpoint decides today
     * @returns whether the request may continue; throws 403 when refused
     */
    static async check(
        user: SessionUser,
        project: ProjectRef | null,
        action: ProjectWriteAction | 'CREATE',
        todayAllowed: boolean,
        message: string
    ): Promise<void> {
        const mode = this.mode();
        // The company's On / Off switches apply whatever the rule's mode (access-switches.ts).
        if (await switchesOn(user.companyId)) {
            const actor = await this.actor(user);
            const state = switchOf(actor, SWITCH_OF_ACTION[action]);
            if (state === 'OFF') throw switchedOff();
            if (state === 'ON' && action === 'DELETE' && !todayAllowed && project) {
                if (this.deletesWhenOn(actor, await this.relationsFor(actor, [project._id]), project)) return;
            } else if (state === 'ON' && mode !== 'enforce' && !todayAllowed && project
                && this.decide(actor, await this.relationsFor(actor, [project._id]), project, action as ProjectWriteAction)) return;
        }
        if (mode === 'off') {
            if (!todayAllowed) throw AppError.forbidden(message);
            return;
        }
        const decideNow = async () => {
            const actor = await this.actor(user);
            if (action === 'CREATE' || !project) return this.canCreate(actor);
            const relations = await this.relationsFor(actor, [project._id]);
            if (action === 'MANAGE') this.noteProjectAssign(actor, relations, project);
            this.noteOrgDifference(actor, relations, project, action);
            return this.decide(actor, relations, project, action);
        };
        const allowed = await this.guarded(decideNow, todayAllowed);
        if (allowed === todayAllowed) {
            if (!todayAllowed) throw AppError.forbidden(message);
            return;
        }
        const context = {
            userId: user.userId, companyId: user.companyId, resourceType: 'PROJECT',
            resourceId: project ? String(project._id) : undefined,
        };
        if (!allowed) {
            if (!applyRule(RULE, false, { ...context, reason: `PROJECT_${action}_NOT_AUTHORIZED` })) throw AppError.forbidden(message);
            return;
        }
        // Allowed now, refused today: someone with PROJECT_DELETE who did not create the project.
        noteRuleDifference(RULE, { ...context, reason: `PROJECT_${action}_AUTHORIZED` });
        if (mode !== 'enforce') throw AppError.forbidden(message);
    }

    /**
     * Capabilities for a list or one project, as the response should report them.
     * Off and shadow: `today` (what the endpoint reports now). Enforce: the rule's decisions.
     */
    static async capabilitiesFor(
        user: SessionUser,
        projects: ProjectRef[],
        today: (project: ProjectRef) => ProjectCapabilities
    ): Promise<Map<string, ProjectCapabilities>> {
        const result = new Map<string, ProjectCapabilities>();
        if (projects.length === 0) return result;
        const enforced = this.mode() === 'enforce';
        const switches = await switchesOn(user.companyId);
        if (!enforced && !switches) {
            for (const project of projects) result.set(String(project._id), today(project));
            return result;
        }
        const actor = await this.actor(user);
        const update = switches ? switchOf(actor, PROJECT_PERMISSIONS.UPDATE) : 'DEFAULT';
        const remove = switches ? switchOf(actor, PROJECT_PERMISSIONS.DELETE) : 'DEFAULT';
        const relations = enforced || remove === 'ON' ? await this.relationsFor(actor, projects.map((p) => p._id)) : null;
        for (const project of projects) {
            const base = enforced ? this.capabilities(actor, relations!, project) : today(project);
            result.set(String(project._id), {
                canEdit: base.canEdit && update !== 'OFF',
                canManage: base.canManage && update !== 'OFF',
                canDelete: remove === 'OFF' ? false : base.canDelete || (remove === 'ON' && this.deletesWhenOn(actor, relations!, project)),
            });
        }
        return result;
    }

    /**
     * Projects among `projectIds` this person may MANAGE (link to or unlink from a team). Off: `today`.
     * Shadow: `today`, with the difference logged. Enforce: the rule's answer.
     */
    static async filterManageable(user: SessionUser, projects: ProjectRef[], today: Set<string>, reason = 'TEAM_LINK_NOT_AUTHORIZED'): Promise<Set<string>> {
        const mode = this.mode();
        if (projects.length > 0 && await switchesOn(user.companyId)
            && switchOf(await this.actor(user), PROJECT_PERMISSIONS.UPDATE) === 'OFF') return new Set();
        if (mode === 'off' || projects.length === 0) return today;
        const decideNow = async () => {
            const actor = await this.actor(user);
            const relations = await this.relationsFor(actor, projects.map((p) => p._id));
            return new Set(projects.filter((p) => this.decide(actor, relations, p, 'MANAGE')).map((p) => String(p._id)));
        };
        const allowed = await this.guarded(decideNow, today);
        const refused = [...today].filter((id) => !allowed.has(id));
        for (const id of refused) {
            applyRule(RULE, false, { userId: user.userId, companyId: user.companyId, resourceType: 'PROJECT', resourceId: id, reason });
        }
        return mode === 'enforce' ? new Set([...today].filter((id) => allowed.has(id))) : today;
    }

    /** Shadow never changes a response, even when a lookup fails; enforce reports the failure. */
    private static async guarded<T>(check: () => Promise<T>, shadowFallback: T): Promise<T> {
        try {
            return await check();
        } catch (error: any) {
            if (this.mode() === 'enforce') throw error;
            logger.warn({ accessRule: RULE, mode: this.mode(), errorName: error?.name }, '[AccessRules] Project access lookup failed; request not affected');
            return shadowFallback;
        }
    }
}

export default ProjectAccessService;
