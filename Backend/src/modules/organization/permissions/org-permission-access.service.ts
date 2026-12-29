/**
 * Effective access, explanations and the employee's own access summary (ORG 5E / 5F).
 *
 * Computed with the same functions authorization uses (OrgPermissionEngine, the resolver,
 * computeEffectivePermissions, ProjectAccessService) so what the screens show is what the
 * endpoints decide. Mandatory layers (Module Access, subscription, confidentiality,
 * relationships) are summarized, not repeated: they still decide each request.
 *
 * - Admin views (effective / explain) name the policies involved, for this company only.
 * - The self summary never returns policy keys, ids, revisions or other people: only what the
 *   person may do, how widely, and in plain words where it comes from.
 */
import { AccessControlService } from '../../access-control/access-control.service';
import { CompanyActorService } from '../../access-control/actor.service';
import { ProjectAccessService } from '../../access-control/project-access.service';
import { holdsFor } from '../../access-control/org-resource-holds';
import { computeEffectivePermissions, isAdminRoleName, withTaskCreateDefault } from '../../permissions/effective-permissions';
import { permissionCatalogue } from '../../permissions/permission-catalogue';
import { Department } from '../department.model';
import { Team } from '../../teams/team.model';
import { Types } from 'mongoose';
import { OrgPermissionEngine } from './org-permission-engine';
import { ORG_EDITABLE_PERMISSIONS, ORG_INTEGRATIONS, widestScope } from './org-permission-catalogue';
import { finalHold, holdForResource, holdGeneral } from './org-permission-resolver';
import { OrgPermissionPolicyService, fail } from './org-permission-policy.service';
import type { OrgPath, ResourceOrgContext, ResourceScope } from './org-permission.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));

const ORIGIN_WORDS: Record<string, string> = {
    COMPANY: 'Company policy',
    DEPARTMENT: 'Department policy',
    TEAM: 'Team policy',
    POSITION: 'Position policy',
    INDIVIDUAL_GRANT: 'Granted to you individually',
    INDIVIDUAL_REVOKE: 'Removed for you individually',
    ROLE: 'Your role',
    NONE: 'Not included in your role',
    ADMIN: 'Company Admin',
};

export class OrgPermissionAccessService {
    /** The member as authorization sees them in this company (role, overrides), or a 404. */
    private static async subject(companyId: string, userId: string) {
        const actor = await CompanyActorService.resolveById(userId, companyId);
        if (!actor) throw fail(404, 'Member not found', 'MEMBER_NOT_FOUND');
        // ORG 12: resolve() describes anyone (refused, NO_MEMBERSHIP) rather than returning null. A
        // person with no relationship to this company is "not found": never their role, member type
        // or role permissions. A suspended member of this company stays viewable (MEMBERSHIP_NOT_ACTIVE).
        if (!actor.hasAccess && actor.reason !== 'MEMBERSHIP_NOT_ACTIVE') throw fail(404, 'Member not found', 'MEMBER_NOT_FOUND');
        const account = await AccessControlService.account(userId);
        if (!account) throw fail(404, 'Member not found', 'MEMBER_NOT_FOUND');
        const subjectUser: any = await CompanyActorService.withRole(account, actor.role, companyId);
        return { actor, computed: computeEffectivePermissions(subjectUser) };
    }

    private static async pathLabels(companyId: string, paths: OrgPath[]) {
        const deptIds = [...new Set(paths.flatMap((p) => p.departmentChain))];
        const teamIds = [...new Set(paths.map((p) => p.teamId).filter(Boolean) as string[])];
        const [depts, teams] = await Promise.all([
            deptIds.length ? Department.find({ companyId: toOid(companyId), _id: { $in: deptIds.map(toOid) } }, 'name', { lean: true }) : [],
            teamIds.length ? Team.find({ companyId: toOid(companyId), _id: { $in: teamIds.map(toOid) } }, 'name', { lean: true }) : [],
        ]);
        const dn = new Map((depts as any[]).map((d) => [String(d._id), d.name]));
        const tn = new Map((teams as any[]).map((t) => [String(t._id), t.name]));
        return paths.map((p) => ({
            kind: p.kind,
            position: p.position,
            department: p.departmentChain.length ? { id: p.departmentChain[p.departmentChain.length - 1], name: dn.get(p.departmentChain[p.departmentChain.length - 1]) ?? 'Department', path: p.departmentChain.map((id) => dn.get(id) ?? 'Department') } : null,
            team: p.teamId ? { id: p.teamId, name: tn.get(p.teamId) ?? 'Team' } : null,
            // ORG 7G: primary / secondary department path; team paths without department-derived access.
            membership: p.membership ?? null,
            departmentAccess: p.departmentAccess !== false,
            // ORG 12.1: present only on a delegated path (acting leadership or selected permissions).
            ...(p.delegation ? { delegation: { id: p.delegation.id, sourceUserId: p.delegation.sourceUserId, permissions: p.delegation.permissions, scope: p.delegation.scope } } : {}),
        }));
    }

    /**
     * ORG 7G: the organization's answer for each editable permission in each of the person's
     * department contexts ("a record of this department"), side by side, plus one chosen context
     * (department, sub-department or team; projects use explain()). The context is only a question:
     * it is read from this company's records and never authorizes anything. `decisionBasis` says
     * whether these answers are applied now (ENFORCED), compared in the background (SHADOW) or an
     * estimate (ESTIMATE). Individual revocations always win; Company Admins are not subject to policies.
     */
    static async byContext(companyId: string, userId: string, context: { departmentId?: string | null; teamId?: string | null } = {}) {
        const effective = await this.effective(companyId, userId);
        const mode = OrgPermissionEngine.mode(companyId);
        const decisionBasis = mode === 'enforce' ? 'ENFORCED' : mode === 'shadow' ? 'SHADOW' : 'ESTIMATE';
        const [decisions, tree] = await Promise.all([
            effective.isCompanyAdmin ? Promise.resolve(new Map()) : OrgPermissionEngine.decisions(companyId, userId),
            OrgPermissionEngine.departments(companyId),
        ]);
        const unitContext = (departmentId: string | null, teamId: string | null): ResourceOrgContext | null => {
            const ctx: ResourceOrgContext = { resourceId: teamId ?? departmentId ?? 'unit', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(), own: false, assigned: false, confidential: false };
            if (teamId) ctx.teamIds.add(teamId);
            if (departmentId) {
                const chain = OrgPermissionEngine.chainOf(departmentId, tree, false);
                if (!chain) return null;
                ctx.departmentIds.add(departmentId);
                ctx.departmentAncestry.set(departmentId, chain);
            }
            return ctx;
        };
        const rowFor = (ctx: ResourceOrgContext | null) => Object.fromEntries(effective.permissions.map((row) => {
            if (effective.isCompanyAdmin) return [row.permission, { organization: 'HELD', final: true }];
            const decision = decisions.get(row.permission);
            // General permissions (no record) are decided once for the company, whatever the context.
            const org = !decision ? 'NONE' : ORG_INTEGRATIONS[row.permission]?.resource === 'PROJECT' && ctx ? holdForResource(decision, ctx) : holdGeneral(decision);
            const final = row.individual === 'REVOKED' ? false : row.individual === 'GRANTED' && decision?.closest ? true : org === 'NOT_HELD' ? false : org === 'HELD' ? true : row.existing;
            return [row.permission, { organization: org, final }];
        }));
        // Comparison columns: the person's own departments (from their ACTIVE department paths).
        const columns = new Map<string, { departmentId: string; name: string; membership: string | null }>();
        for (const p of effective.paths) {
            if (p.kind !== 'DEPARTMENT' || !p.department || 'delegation' in p) continue; // a delegation is not a membership
            columns.set(p.department.id, { departmentId: p.department.id, name: p.department.name, membership: p.membership });
        }
        let selected: null | { departmentId: string | null; teamId: string | null; label: string; decisions: Record<string, { organization: string; final: boolean }> } = null;
        if (context.teamId || context.departmentId) {
            let departmentId = context.departmentId ?? null;
            let label = 'Context';
            if (context.teamId) {
                const team: any = Types.ObjectId.isValid(context.teamId) ? await Team.findOne({ _id: toOid(context.teamId), companyId: toOid(companyId) }, 'name organizationDepartmentId', { lean: true }) : null;
                if (!team) throw fail(404, 'Team not found', 'RESOURCE_NOT_FOUND');
                departmentId = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
                label = team.name;
            } else if (departmentId) {
                const dept: any = Types.ObjectId.isValid(departmentId) ? await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }, 'name', { lean: true }) : null;
                if (!dept) throw fail(404, 'Department not found', 'RESOURCE_NOT_FOUND');
                label = dept.name;
            }
            selected = { departmentId, teamId: context.teamId ?? null, label, decisions: rowFor(unitContext(departmentId, context.teamId ?? null)) };
        }
        return {
            ...effective,
            decisionBasis,
            comparison: [...columns.values()].map((c) => ({ ...c, decisions: rowFor(unitContext(c.departmentId, null)) })),
            context: selected,
            contextNote: 'Each column answers for records of that department. General permissions (not tied to a record) have one answer for the company. Module Access, the subscription and record confidentiality still apply.',
        };
    }

    /**
     * Effective access of one member (admin view): per editable permission the existing answer,
     * the organization answer, individual overrides and the final general answer; per path, the
     * layers met. `enforced` says whether the final answer is the one applied now.
     */
    static async effective(companyId: string, userId: string) {
        const { actor, computed } = await this.subject(companyId, userId);
        const mode = OrgPermissionEngine.mode(companyId);
        const isAdmin = isAdminRoleName(actor.role);
        const member = await OrgPermissionEngine.member(companyId, userId);
        const own = member?.status === 'ACTIVE' ? await OrgPermissionEngine.paths(companyId, userId) : [];
        // ORG 12.1: the delegated paths the decisions below use (delegations in force, delegation
        // enforced) are listed too, so a grant that comes from a delegation points at its path
        // instead of at index -1.
        const delegated = member?.status === 'ACTIVE' && !isAdmin && OrgPermissionEngine.delegationMode(companyId) === 'enforce'
            ? await OrgPermissionEngine.delegatedPaths(companyId, userId) : [];
        const paths = delegated.length ? [...own, ...delegated] : own;
        const indexOfPath = (path: OrgPath) => {
            const i = paths.indexOf(path);
            if (i >= 0 || !path.delegation) return i;
            return paths.findIndex((x) => x.delegation?.id === path.delegation!.id && x.kind === path.kind && x.position === path.position && x.teamId === path.teamId && x.departmentChain.join('/') === path.departmentChain.join('/'));
        };
        const decisions = isAdmin || !member ? new Map() : await OrgPermissionEngine.decisions(companyId, userId);
        const set = await OrgPermissionEngine.policySet(companyId);
        const labels = await OrgPermissionPolicyService.keyLabels(companyId, [...set.byKey.keys()]);
        const catalogue = new Map(permissionCatalogue().permissions.map((p) => [p.key, p]));
        const legacy = new Set(withTaskCreateDefault(computed, actor.memberType === 'CLIENT').effectivePermissions);
        const revoked = new Set(computed.revokedPermissions);
        const granted = new Set(computed.grantedPermissions);
        const isClient = actor.memberType === 'CLIENT';
        const permissions = ORG_EDITABLE_PERMISSIONS.map((permission) => {
            const decision = decisions.get(permission);
            const org = decision ? holdGeneral(decision) : 'NONE';
            const final = isAdmin ? true : finalHold({ org, legacy: legacy.has(permission), revoked: revoked.has(permission), isClient, individual: Boolean(decision?.closest) && granted.has(permission) });
            return {
                permission,
                label: catalogue.get(permission)?.label ?? permission,
                module: catalogue.get(permission)?.module ?? null,
                existing: isAdmin || legacy.has(permission),
                organization: org,
                individual: revoked.has(permission) ? 'REVOKED' : granted.has(permission) ? 'GRANTED' : null,
                role: computed.baseRolePermissions.includes(permission) ? 'HELD' : null,
                final,
                appliedNow: mode === 'enforce' ? final : isAdmin || legacy.has(permission),
                scopes: (decision?.grants ?? []).map((g: any) => ({ scope: g.scope as ResourceScope, pathIndex: indexOfPath(g.path) })),
                trail: (decision?.trail ?? []).map((r: any) => ({
                    pathIndex: r.path ? indexOfPath(r.path) : null,
                    state: r.state,
                    scope: r.scope,
                    layers: r.trail.map((step: any) => ({ layer: step.layer, target: step.targetKey, label: labels[step.targetKey] ?? step.targetKey, state: step.state, scope: step.scope ?? null, revision: step.revision ?? null })),
                })),
            };
        });
        return {
            userId,
            role: actor.role,
            memberType: actor.memberType,
            membershipActive: actor.hasAccess,
            isCompanyAdmin: isAdmin,
            rolloutMode: mode,
            enforced: mode === 'enforce',
            companyRevision: set.companyRevision,
            paths: await this.pathLabels(companyId, paths),
            permissions,
            note: 'General answers. Each record also needs Module Access, the subscription, the record\u2019s confidentiality and, where the scope requires it, a relationship.',
        };
    }

    /**
     * Why one member can or cannot use one permission, generally or on one project (admin view).
     * The project is read from the server's records of this company; another company's id is
     * "not found".
     */
    static async explain(companyId: string, userId: string, permission: string, projectId?: string | null) {
        if (!ORG_INTEGRATIONS[permission]) throw fail(400, 'This permission is not part of organization policies', 'NOT_EDITABLE');
        const effective = await this.effective(companyId, userId);
        const row = effective.permissions.find((p) => p.permission === permission)!;
        let resource: null | { projectId: string; held: boolean; organization: string | null; existing: boolean; teams: number; confidential: boolean } = null;
        if (projectId) {
            const { Project } = await import('../../companyadmin/projects/project.model.js');
            const project: any = Types.ObjectId.isValid(projectId) ? await (Project as any).findOne({ _id: toOid(projectId), companyId: toOid(companyId) }, '_id createdById', { lean: true }) : null;
            if (!project) throw fail(404, 'Project not found', 'RESOURCE_NOT_FOUND');
            const actorRole = effective.role;
            const actor = await ProjectAccessService.actor({ userId, companyId, role: actorRole } as any);
            const relations = await ProjectAccessService.relationsFor(actor, [project._id]);
            if (!relations.orgContexts && actor.org === undefined && !actor.isAdmin) {
                // Organization policies are off for this company: compute the contexts for the explanation only.
                relations.orgContexts = await OrgPermissionEngine.projectContexts(companyId, userId, [project], relations);
                actor.org = { mode: 'off', decisions: await OrgPermissionEngine.decisions(companyId, userId), legacyEffective: new Set(actor.effective) };
            }
            const ctx = relations.orgContexts?.get(String(project._id));
            const hold = actor.isAdmin ? null : holdsFor(actor, relations.orgContexts, String(project._id), true)(permission);
            resource = {
                projectId: String(project._id),
                held: actor.isAdmin ? true : Boolean(hold?.held),
                organization: hold?.org ?? null,
                existing: actor.isAdmin || holdsFor(actor, relations.orgContexts, String(project._id), false)(permission).held,
                teams: ctx?.teamIds.size ?? 0,
                confidential: ctx?.confidential ?? false,
            };
        }
        return { permission, rolloutMode: effective.rolloutMode, enforced: effective.enforced, general: row, resource, paths: effective.paths, widestScope: widestScope(permission) };
    }

    /**
     * The person's own access (My Access): what they may do and how widely, in plain words.
     * No policy names, ids, revisions or other people.
     */
    static async mine(companyId: string, userId: string) {
        const enabledForCompany = OrgPermissionEngine.mode(companyId) !== 'off';
        const { actor, computed } = await this.subject(companyId, userId);
        const isAdmin = isAdminRoleName(actor.role);
        const mode = OrgPermissionEngine.mode(companyId);
        const catalogue = new Map(permissionCatalogue().permissions.map((p) => [p.key, p]));
        const paths = actor.hasAccess && !isAdmin ? await OrgPermissionEngine.paths(companyId, userId) : [];
        const decisions = mode === 'enforce' && !isAdmin && actor.hasAccess ? await OrgPermissionEngine.decisions(companyId, userId) : new Map();
        const legacy = new Set(withTaskCreateDefault(computed, actor.memberType === 'CLIENT').effectivePermissions);
        const revoked = new Set(computed.revokedPermissions);
        const granted = new Set(computed.grantedPermissions);
        const isClient = actor.memberType === 'CLIENT';
        const items = ORG_EDITABLE_PERMISSIONS.map((permission) => {
            const decision = decisions.get(permission);
            const org = decision ? holdGeneral(decision) : 'NONE';
            const allowed = !actor.hasAccess ? false : isAdmin ? true : finalHold({ org, legacy: legacy.has(permission), revoked: revoked.has(permission), isClient, individual: Boolean(decision?.closest) && granted.has(permission) });
            const origin = isAdmin ? 'ADMIN'
                : revoked.has(permission) ? 'INDIVIDUAL_REVOKE'
                : decision?.closest && granted.has(permission) ? 'INDIVIDUAL_GRANT'
                    : org !== 'NONE' ? (decision?.trail.find((r: any) => r.origin)?.originKind ?? 'COMPANY')
                        : granted.has(permission) ? 'INDIVIDUAL_GRANT'
                            : legacy.has(permission) ? 'ROLE' : 'NONE';
            const widest = (decision?.grants ?? []).reduce((acc: ResourceScope | null, g: any) => (!acc || ['OWN', 'ASSIGNED', 'TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS', 'COMPANY'].indexOf(g.scope) > ['OWN', 'ASSIGNED', 'TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS', 'COMPANY'].indexOf(acc) ? g.scope : acc), null);
            return {
                permission,
                label: catalogue.get(permission)?.label ?? permission,
                module: catalogue.get(permission)?.module ?? null,
                allowed,
                scope: allowed && org === 'HELD' ? widest : null,
                origin: ORIGIN_WORDS[origin] ?? ORIGIN_WORDS.ROLE,
            };
        });
        const labelled = await this.pathLabels(companyId, paths);
        return {
            organizationPolicies: enabledForCompany ? (mode === 'enforce' ? 'APPLIED' : 'NOT_APPLIED_YET') : 'OFF',
            membershipActive: actor.hasAccess,
            isCompanyAdmin: isAdmin,
            positions: labelled.map((p) => ({ position: p.position, department: p.department?.name ?? null, team: p.team?.name ?? null })),
            permissions: items,
            note: 'Modules, your company\u2019s subscription and each record\u2019s own restrictions also apply.',
        };
    }
}

export default OrgPermissionAccessService;
