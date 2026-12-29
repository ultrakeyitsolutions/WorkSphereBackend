/**
 * The organization layer of the centralized access engine (ORG 5C), rule `organization-permissions`.
 *
 * Not a parallel authorization engine: it answers one question for the existing decision points
 * (authorizePermissions / AccessControlService.decidePermissions, ProjectAccessService,
 * TaskAccessService, MemberPermissionService through ProjectAccessService.actor, the access
 * snapshot): "does the organization policy change whether this person holds this discretionary
 * permission, in general or for this record?". Mandatory layers (authentication, company,
 * active membership, subscription, plan features, Module Access, confidentiality, protected
 * administrative operations) stay where they are and run before or after it: an organization
 * grant never bypasses them.
 *
 *   off      (default) nothing is read, nothing changes
 *   shadow   decisions are computed and differences with today's answers are logged
 *            (codes and ids only); every answer stays today's answer
 *   enforce  published organization policies apply (docs/ORGANIZATION_PERMISSIONS.md)
 *
 * Per company through ACCESS_RULES_COMPANY_MODES (`organization-permissions:enforce:<id>`), and
 * only while the organization foundation is on for the company. Company Admins and Super Admins
 * are never subject to organization policies (no administrative lockout).
 *
 * Freshness: the published policy set is cached per company and checked against
 * OrgPermissionState.revision once per request, so a publish on any worker is seen by the next
 * request. The person's organizational paths (departments, teams, positions) are read per request
 * and never cached, so membership, leadership, position and status changes apply immediately.
 *
 * ORG 8D: temporary delegations (rule organization-delegation). While a delegation is in force
 * (status SCHEDULED / ACTIVE and start ≤ now < end, evaluated on every decision, never only by the
 * scheduler), the delegate also has delegated paths: the source holder's current paths for the
 * delegated unit, limited to the selected permissions (delegation-paths.ts). They stop by
 * themselves when the delegation ends, the delegate or the source becomes inactive, the source
 * loses the position, or the unit becomes inactive. Off: delegations are never read. Shadow:
 * computed and differences logged; nothing granted. Enforce: applied (with this rule enforced).
 */
import { invalidateOrganizationAnalytics } from '../analytics/org-analytics.cache';
import { Types } from 'mongoose';
import { logger } from '../../../config/logger';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { getRuleMode, noteRuleDifference, RuleMode } from '../../access-control/access-rules';
import { OrgDelegation } from '../delegations/delegation.model';
import { delegatedPathsOf } from '../delegations/delegation-paths';
import { bumpPolicyRevision, currentAccessContext } from '../../access-control/access-context';
import type { EffectivePermissions } from '../../permissions/effective-permissions';
import { OrgPermissionPolicy, OrgPermissionState } from './org-permission.models';
import { ORG_EDITABLE_PERMISSIONS, ORG_INTEGRATIONS, ORG_PERMISSIONS_RULE, resolveOptionsFor, widestScope } from './org-permission-catalogue';
import { buildPaths, departmentChain, finalHold, holdForResource, holdGeneral, resolveOrg, ResourceHold } from './org-permission-resolver';
import type {
    OrgDecision,
    OrgPath,
    OrgPosition,
    PolicyRule,
    PolicySet,
    PositionContext,
    ResolvedPolicy,
    ResourceOrgContext,
    StoredPolicyTarget,
} from './org-permission.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
export const ORG_DELEGATION_RULE = 'organization-delegation' as const;
const IN_FORCE: Array<'SCHEDULED' | 'ACTIVE'> = ['SCHEDULED', 'ACTIVE'];
const ADMIN_ROLES = new Set(['ADMIN', 'COMPANY_ADMIN', 'SUPER_ADMIN']);

/** Request-scoped reuse for the organization lookups, whatever the mode of rule access-engine. */
function orgMemo<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const context = currentAccessContext();
    return context ? context.memo(`org:${key}`, compute) : compute();
}

// ── Policy set cache ───────────────────────────────────────────────────────────────

const policyCache = new Map<string, PolicySet>();
const MAX_CACHED_COMPANIES = 2000;

function toResolved(doc: any): ResolvedPolicy {
    const rules = new Map<string, PolicyRule>();
    for (const rule of doc.rules ?? []) rules.set(rule.permission, { permission: rule.permission, state: rule.state, scope: rule.scope ?? null });
    return {
        id: String(doc._id),
        key: doc.targetKey,
        revision: doc.revision,
        rules,
        ref: {
            targetType: doc.targetType as StoredPolicyTarget,
            targetId: doc.targetId ? String(doc.targetId) : null,
            position: (doc.position ?? null) as OrgPosition | null,
            contextType: (doc.contextType ?? null) as PositionContext | null,
        },
    };
}

export interface CompanyOrgState {
    revision: number;
}

export interface OrgMember {
    companyMemberId: string;
    memberType: string;
    status: string;
    revoked: string[];
    granted: string[];
    migrated: boolean;
}

export interface ProjectOrgFacts {
    createdById: string | null;
    teams: Array<{ id: string; departmentId: string | null }>;
}

export interface DepartmentNode {
    id: string;
    parentId: string | null;
    status: string;
}

export class OrgPermissionEngine {
    static mode(companyId: unknown): RuleMode {
        if (!companyId || !isOrganizationFoundationEnabled(companyId)) return 'off';
        return getRuleMode(ORG_PERMISSIONS_RULE, companyId);
    }

    /** ORG 8D: rule organization-delegation for a company (off whenever organization policies are off). */
    static delegationMode(companyId: unknown): RuleMode {
        if (this.mode(companyId) === 'off') return 'off';
        return getRuleMode(ORG_DELEGATION_RULE, companyId);
    }

    static isAdminRole(role: unknown): boolean {
        return ADMIN_ROLES.has(String(role ?? '').toUpperCase());
    }

    /** The company's policy revision (0 when nothing was ever published) and how levels combine. Once per request. */
    static companyState(companyId: string): Promise<{ revision: number; closest: boolean }> {
        return orgMemo(`revision:${companyId}`, async () => {
            const state: any = await OrgPermissionState.findOne({ companyId: toOid(companyId) }, 'revision precedence', { lean: true });
            return { revision: state?.revision ?? 0, closest: state?.precedence === 'CLOSEST' };
        });
    }

    static async companyRevision(companyId: string): Promise<number> {
        return (await this.companyState(companyId)).revision;
    }

    /** Whether the simple switches ("closest setting wins") are on and applied for the company. */
    static async switchesOn(companyId: string): Promise<boolean> {
        return this.mode(companyId) === 'enforce' && (await this.companyState(companyId)).closest;
    }

    /** The published policies of a company (cached by company revision). */
    static async policySet(companyId: string): Promise<PolicySet> {
        const { revision, closest } = await this.companyState(companyId);
        const cached = policyCache.get(companyId);
        if (cached && cached.companyRevision === revision) return cached;
        const byKey = new Map<string, ResolvedPolicy>();
        if (revision > 0) {
            const docs = await OrgPermissionPolicy.find({ companyId: toOid(companyId), status: 'PUBLISHED' }).lean();
            for (const doc of docs) byKey.set(doc.targetKey, toResolved(doc));
        }
        // Changing how levels combine also raises the revision, so a cached set is never out of date.
        const set: PolicySet = { companyId, companyRevision: revision, byKey, closest };
        if (policyCache.size >= MAX_CACHED_COMPANIES) policyCache.clear();
        policyCache.set(companyId, set);
        return set;
    }

    /** Drops the local copy (the revision check makes other workers reload on their own). */
    static invalidate(companyId: string): void {
        policyCache.delete(companyId);
    }

    /** Builds a policy set from given documents (preview: the published set with drafts substituted). */
    static policySetFrom(companyId: string, revision: number, docs: any[], closest = false): PolicySet {
        const byKey = new Map<string, ResolvedPolicy>();
        for (const doc of docs) byKey.set(doc.targetKey, toResolved(doc));
        return { companyId, companyRevision: revision, byKey, closest };
    }

    // ── Organizational facts (never cached between requests) ───────────────────────

    static departments(companyId: string): Promise<Map<string, DepartmentNode>> {
        return orgMemo(`departments:${companyId}`, async () => {
            const rows: any[] = await Department.find({ companyId: toOid(companyId) }, '_id parentDepartmentId status', { lean: true });
            return new Map(rows.map((r) => [String(r._id), { id: String(r._id), parentId: r.parentDepartmentId ? String(r.parentDepartmentId) : null, status: r.status }]));
        });
    }

    /** Root-first chain of a department, or null when it or an ancestor is not ACTIVE (or missing). */
    static chainOf(departmentId: string, tree: Map<string, DepartmentNode>, requireActive = true): string[] | null {
        return departmentChain(departmentId, tree, requireActive);
    }

    /** The person's active membership in the company, or null. */
    static member(companyId: string, userId: string): Promise<OrgMember | null> {
        return orgMemo(`member:${companyId}:${userId}`, async () => {
            const row: any = await CompanyMember.findOne(
                { companyId: toOid(companyId), userId: toOid(userId) },
                '_id memberType status grantedPermissions revokedPermissions permissionVersion',
                { lean: true },
            );
            if (!row) return null;
            return {
                companyMemberId: String(row._id),
                memberType: row.memberType,
                status: row.status,
                granted: row.grantedPermissions ?? [],
                revoked: row.revokedPermissions ?? [],
                migrated: typeof row.permissionVersion === 'number' && row.permissionVersion >= 1,
            };
        });
    }

    /**
     * The person's organizational paths: one per ACTIVE department membership (department and
     * ancestors ACTIVE) and one per ACTIVE team they lead or belong to (its department, if any,
     * ACTIVE). Inactive or ended relationships give nothing. Reporting lines and Team.managerIds
     * are not positions and give nothing.
     */
    static paths(companyId: string, userId: string): Promise<OrgPath[]> {
        return orgMemo(`paths:${companyId}:${userId}`, async () => {
            const member = await this.member(companyId, userId);
            if (!member || member.status !== 'ACTIVE') return [];
            const company = toOid(companyId);
            const user = toOid(userId);
            const [tree, deptMemberships, teams, positions] = await Promise.all([
                this.departments(companyId),
                // ORG 7E: every membership of the person (one indexed query): ACTIVE ones give paths;
                // SUSPENDED / ENDED ones only take department-derived access away from team paths.
                DepartmentMembership.find({ companyId: company, companyMemberId: toOid(member.companyMemberId) }, 'departmentId organizationalPosition isPrimary status endDate', { lean: true }),
                Team.find(
                    { companyId: company, isArchived: { $ne: true }, isActive: { $ne: false }, $or: [{ leadId: user }, { memberIds: user }] },
                    '_id leadId memberIds organizationDepartmentId',
                    { lean: true },
                ),
                TeamMembership.find({ companyId: company, companyMemberId: toOid(member.companyMemberId), status: 'ACTIVE' }, 'teamId position startDate', { lean: true }),
            ]);
            const active = (deptMemberships as any[]).filter((m) => m.status === 'ACTIVE');
            const suspended = new Set((deptMemberships as any[]).filter((m) => m.status === 'SUSPENDED').map((m) => String(m.departmentId)));
            const ended = new Map<string, Date>();
            for (const m of deptMemberships as any[]) {
                if (m.status !== 'ENDED' || !m.endDate) continue;
                const id = String(m.departmentId);
                const at = new Date(m.endDate);
                if (!ended.has(id) || ended.get(id)!.getTime() < at.getTime()) ended.set(id, at);
            }
            return buildPaths({
                userId,
                departmentMemberships: active.map((m) => ({ departmentId: String(m.departmentId), position: m.organizationalPosition ?? null, isPrimary: Boolean(m.isPrimary) })),
                suspendedDepartmentIds: suspended,
                endedDepartments: ended,
                teamStartDates: new Map((positions as any[]).filter((p) => p.startDate).map((p) => [String(p.teamId), new Date(p.startDate)])),
                teams: (teams as any[]).map((t) => ({
                    id: String(t._id),
                    leadId: t.leadId ? String(t.leadId) : null,
                    memberIds: (t.memberIds ?? []).map(String),
                    departmentId: t.organizationDepartmentId ? String(t.organizationDepartmentId) : null,
                })),
                teamPositions: new Map((positions as any[]).map((p) => [String(p.teamId), String(p.position)])),
                tree,
            });
        });
    }

    /**
     * ORG 8D: the person's delegations in force right now (status and time window checked in the
     * query: an ended delegation stops counting at its end time whatever the scheduler did).
     * One indexed query per request; nothing cached between requests.
     */
    static delegationsInForce(companyId: string, userId: string): Promise<any[]> {
        return orgMemo(`delegations:${companyId}:${userId}`, async () => {
            const member = await this.member(companyId, userId);
            if (!member || member.status !== 'ACTIVE' || member.memberType === 'CLIENT') return [];
            const now = new Date();
            return OrgDelegation.find(
                { companyId: toOid(companyId), delegateCompanyMemberId: toOid(member.companyMemberId), status: { $in: IN_FORCE }, startAt: { $lte: now }, endAt: { $gt: now } },
                '_id type departmentId teamId permissions resourceScope sourceUserId startAt endAt',
                { lean: true },
            ).limit(50);
        });
    }

    /** ORG 8D: delegated paths of a person (from every delegation in force). */
    static delegatedPaths(companyId: string, userId: string): Promise<OrgPath[]> {
        return orgMemo(`delegatedPaths:${companyId}:${userId}`, async () => {
            const delegations = await this.delegationsInForce(companyId, userId);
            if (!delegations.length) return [];
            const out: OrgPath[] = [];
            for (const d of delegations as any[]) {
                const sourceUserId = String(d.sourceUserId);
                if (sourceUserId === userId) continue;
                const source = await this.member(companyId, sourceUserId);
                if (!source || source.status !== 'ACTIVE' || source.memberType === 'CLIENT') continue;
                const sourcePaths = await this.paths(companyId, sourceUserId);
                out.push(...delegatedPathsOf(sourcePaths, {
                    id: String(d._id), type: d.type, departmentId: d.departmentId ? String(d.departmentId) : null, teamId: d.teamId ? String(d.teamId) : null,
                    permissions: d.permissions ?? [], resourceScope: d.resourceScope ?? 'DEPARTMENT', sourceUserId,
                }, source.revoked));
            }
            return out;
        });
    }

    /**
     * ORG 8D: when the person's delegated access next changes (a delegation in force ends, or a
     * scheduled one starts), so cached answers (access snapshot) never outlive it. null: none.
     */
    static async nextDelegationBoundary(companyId: string, userId: string): Promise<Date | null> {
        if (this.delegationMode(companyId) === 'off') return null;
        const member = await this.member(companyId, userId);
        if (!member) return null;
        const now = new Date();
        const rows: any[] = await OrgDelegation.find(
            { companyId: toOid(companyId), delegateCompanyMemberId: toOid(member.companyMemberId), status: { $in: IN_FORCE }, endAt: { $gt: now } },
            'startAt endAt', { lean: true },
        ).sort({ endAt: 1 }).limit(20);
        let next: number | null = null;
        for (const r of rows) {
            for (const t of [new Date(r.startAt).getTime(), new Date(r.endAt).getTime()]) if (t > now.getTime() && (next === null || t < next)) next = t;
        }
        return next === null ? null : new Date(next);
    }

    /** Organization decisions of one person for the editable permissions (or a subset). */
    static async decisions(companyId: string, userId: string, permissions: string[] = Object.keys(ORG_INTEGRATIONS), options: { delegations?: boolean } = {}): Promise<Map<string, OrgDecision>> {
        const withDelegations = options.delegations ?? this.delegationMode(companyId) === 'enforce';
        const [set, own, delegated] = await Promise.all([
            this.policySet(companyId),
            this.paths(companyId, userId),
            withDelegations ? this.delegatedPaths(companyId, userId) : Promise.resolve([] as OrgPath[]),
        ]);
        const paths = delegated.length ? [...own, ...delegated] : own;
        const out = new Map<string, OrgDecision>();
        for (const permission of permissions) {
            if (!ORG_INTEGRATIONS[permission]) continue;
            out.set(permission, resolveOrg(set, paths, permission, widestScope(permission), resolveOptionsFor(permission)));
        }
        return out;
    }

    // ── Integration with the existing decision points ──────────────────────────────

    /**
     * Applies organization policies to a computed permission set (general checks), as the rule's
     * mode says. Off: returned unchanged, nothing read. Shadow: unchanged, differences logged.
     * Enforce: the adjusted set. Admin roles are never adjusted. Never throws: after a failed
     * lookup the existing answer is returned (nothing new is granted) and the failure logged.
     */
    static async adjustEffective(companyId: string | undefined | null, userId: string, computed: EffectivePermissions): Promise<EffectivePermissions> {
        if (!companyId) return computed;
        const mode = this.mode(companyId);
        if (mode === 'off' || this.isAdminRole(computed.roleName)) return computed;
        try {
            const adjusted = await this.adjusted(String(companyId), userId, computed);
            if (mode === 'shadow') {
                const before = new Set(computed.effectivePermissions);
                const after = new Set(adjusted.effectivePermissions);
                for (const key of ORG_EDITABLE_PERMISSIONS) {
                    if (before.has(key) !== after.has(key)) {
                        noteRuleDifference(ORG_PERMISSIONS_RULE, {
                            reason: `${after.has(key) ? 'ORG_WOULD_ALLOW' : 'ORG_WOULD_REFUSE'}.${key}`.slice(0, 64),
                            userId, companyId, resourceType: 'PERMISSION',
                        });
                    }
                }
                return computed;
            }
            return adjusted;
        } catch (error: any) {
            // Grants nothing new; the existing answer stands (mandatory layers are unaffected).
            logger.warn({ accessRule: ORG_PERMISSIONS_RULE, mode, errorName: error?.name }, '[OrgPermissions] Lookup failed; existing answer kept');
            return computed;
        }
    }

    private static async adjusted(companyId: string, userId: string, computed: EffectivePermissions): Promise<EffectivePermissions> {
        const member = await this.member(companyId, userId);
        if (!member || member.status !== 'ACTIVE') return computed;
        const result = await this.adjustedWith(companyId, userId, computed, member, undefined);
        // ORG 8D shadow: compute what delegations would change, log it, grant nothing.
        if (this.delegationMode(companyId) === 'shadow' && (await this.delegationsInForce(companyId, userId)).length) {
            const withDelegations = await this.adjustedWith(companyId, userId, computed, member, true);
            const before = new Set(result.effectivePermissions);
            for (const key of withDelegations.effectivePermissions) {
                if (!before.has(key)) noteRuleDifference(ORG_DELEGATION_RULE, { reason: `DELEGATION_WOULD_ALLOW.${key}`.slice(0, 64), userId, companyId, resourceType: 'PERMISSION' });
            }
        }
        return result;
    }

    private static async adjustedWith(companyId: string, userId: string, computed: EffectivePermissions, member: OrgMember, delegations: boolean | undefined): Promise<EffectivePermissions> {
        const decisions = await this.decisions(companyId, userId, ORG_EDITABLE_PERMISSIONS, { delegations });
        const effective = new Set(computed.effectivePermissions);
        const revoked = new Set(computed.revokedPermissions);
        const granted = new Set(computed.grantedPermissions);
        const isClient = member.memberType === 'CLIENT';
        for (const [permission, decision] of decisions) {
            // ORG 6G: organization capabilities are decided per unit (OrgTransferAuthorization), never session permissions.
            if (ORG_INTEGRATIONS[permission]?.capability) continue;
            const held = finalHold({ org: holdGeneral(decision), legacy: effective.has(permission), revoked: revoked.has(permission), isClient, individual: Boolean(decision.closest) && granted.has(permission) });
            if (held) effective.add(permission);
            else effective.delete(permission);
        }
        return { ...computed, effectivePermissions: [...effective] };
    }

    /**
     * Organization facts of projects for one person, from server-side records only: linked active
     * teams, their departments and chains, ownership and direct assignment.
     */
    static async projectContexts(
        companyId: string,
        userId: string,
        projects: Array<{ _id: unknown; createdById?: unknown }>,
        direct: { inCharge: Set<string>; member: Set<string>; client: Set<string>; confidential: Set<string> },
    ): Promise<Map<string, ResourceOrgContext>> {
        const out = new Map<string, ResourceOrgContext>();
        if (!projects.length) return out;
        // ORG 6I: teams of each project come from the request-scoped store (one query per new id set).
        const [tree, facts] = await Promise.all([
            this.departments(companyId),
            this.projectFacts(companyId, projects.map((p) => p._id)),
        ]);
        const teamMap = new Map<string, { _id: string; organizationDepartmentId: string | null; projectIds: string[] }>();
        for (const [projectId, fact] of facts) {
            for (const team of fact.teams) {
                const entry = teamMap.get(team.id) ?? { _id: team.id, organizationDepartmentId: team.departmentId, projectIds: [] };
                entry.projectIds.push(projectId);
                teamMap.set(team.id, entry);
            }
        }
        const teams = [...teamMap.values()];
        for (const project of projects) {
            const id = String(project._id);
            const ctx: ResourceOrgContext = {
                resourceId: id,
                teamIds: new Set(),
                departmentIds: new Set(),
                departmentAncestry: new Map(),
                own: !!project.createdById && String(project.createdById) === userId,
                assigned: direct.inCharge.has(id) || direct.member.has(id) || direct.client.has(id),
                confidential: direct.confidential.has(id),
            };
            out.set(id, ctx);
        }
        for (const team of teams as any[]) {
            const departmentId = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
            const chain = departmentId ? this.chainOf(departmentId, tree, false) : null;
            for (const projectId of team.projectIds ?? []) {
                const ctx = out.get(String(projectId));
                if (!ctx) continue;
                ctx.teamIds.add(String(team._id));
                if (departmentId && chain) {
                    ctx.departmentIds.add(departmentId);
                    ctx.departmentAncestry.set(departmentId, chain);
                }
            }
        }
        return out;
    }

    /**
     * ORG 6I: creator and linked live teams of projects, read once per request for each project id
     * (access checks of one request ask about the same projects repeatedly). Server records only.
     */
    static async projectFacts(companyId: string, projectIds: unknown[]): Promise<Map<string, ProjectOrgFacts>> {
        const store = await orgMemo(`projectFacts:${companyId}`, async () => new Map<string, ProjectOrgFacts>());
        const wanted = [...new Set(projectIds.map(String))].filter((id) => Types.ObjectId.isValid(id));
        const missing = wanted.filter((id) => !store.has(id));
        if (missing.length) {
            const oids = missing.map(toOid);
            const { Project } = await import('../../companyadmin/projects/project.model.js');
            const [projects, teams] = await Promise.all([
                (Project as any).find({ _id: { $in: oids }, companyId: toOid(companyId) }, '_id createdById', { lean: true }),
                Team.find({ companyId: toOid(companyId), projectIds: { $in: oids }, isArchived: { $ne: true }, isActive: { $ne: false } }, '_id projectIds organizationDepartmentId', { lean: true }),
            ]);
            for (const id of missing) store.set(id, { createdById: null, teams: [] });
            for (const p of projects as any[]) store.get(String(p._id))!.createdById = p.createdById ? String(p.createdById) : null;
            const missingSet = new Set(missing);
            for (const t of teams as any[]) {
                for (const pid of t.projectIds ?? []) {
                    if (!missingSet.has(String(pid))) continue;
                    store.get(String(pid))!.teams.push({ id: String(t._id), departmentId: t.organizationDepartmentId ? String(t.organizationDepartmentId) : null });
                }
            }
        }
        const out = new Map<string, ProjectOrgFacts>();
        for (const id of wanted) out.set(id, store.get(id)!);
        return out;
    }

    /**
     * ORG 6G: whether a person holds an organization capability for a unit (a department, or a
     * team with its department). Only an explicit published ALLOW whose scope reaches the unit
     * counts; no policy = not held. Off/shadow: never held (delegation needs enforce).
     */
    static async holdsCapabilityAt(companyId: string, userId: string, permission: string, unit: { departmentId?: string | null; teamId?: string | null }): Promise<boolean> {
        if (!ORG_INTEGRATIONS[permission]?.capability) return false;
        if (this.mode(companyId) !== 'enforce') return false;
        const member = await this.member(companyId, userId);
        if (!member || member.status !== 'ACTIVE' || member.memberType === 'CLIENT' || member.revoked.includes(permission)) return false;
        const decision = (await this.decisions(companyId, userId, [permission])).get(permission);
        if (!decision) return false;
        const tree = await this.departments(companyId);
        const ctx: ResourceOrgContext = {
            resourceId: unit.teamId ?? unit.departmentId ?? 'unit', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(),
            own: false, assigned: false, confidential: false,
        };
        if (unit.teamId) ctx.teamIds.add(unit.teamId);
        if (unit.departmentId) {
            const chain = this.chainOf(unit.departmentId, tree, true);
            if (!chain) return false;
            ctx.departmentIds.add(unit.departmentId);
            ctx.departmentAncestry.set(unit.departmentId, chain);
        }
        return holdForResource(decision, ctx) === 'HELD';
    }

    /** HELD / NOT_HELD / NONE for one permission on one resource (decision from `decisions`). */
    static holdFor(decision: OrgDecision | undefined, ctx: ResourceOrgContext | undefined): ResourceHold {
        if (!decision) return 'NONE';
        if (!ctx) return holdGeneral(decision);
        return holdForResource(decision, ctx);
    }
}

export default OrgPermissionEngine;

export const ORG_PERMISSIONS_UPDATED_EVENT = 'company:organization_permissions_updated' as const;

/**
 * Tells signed-in members of a company to refresh their session permissions and access snapshot
 * after an organizational change that can change what organization policies give them (department
 * or team status, leadership, positions, membership). Only while organization policies are read
 * for the company. Authorization never depends on it: paths are read per request.
 */
export function notifyOrganizationAccessChanged(companyId: string, action: string, affectedUserIds?: string[] | null): void {
    // ORG 12C: organization analytics and health are read models of these changes.
    invalidateOrganizationAnalytics(companyId);
    if (OrgPermissionEngine.mode(companyId) === 'off') return;
    bumpPolicyRevision();
    // ORG 6I: when the change names everyone it can affect (a transfer, a swap, a team's people),
    // only they are told; otherwise (structure, status, publication) the whole company.
    const targeted = Array.isArray(affectedUserIds) && affectedUserIds.length > 0 && affectedUserIds.length <= 500
        ? [...new Set(affectedUserIds.filter((id) => Types.ObjectId.isValid(String(id))).map(String))]
        : null;
    import('../../../sockets/socket-server.js')
        .then(({ getSocketServer }) => {
            const io = getSocketServer();
            if (!io) return;
            const payload = { companyId, action, at: new Date().toISOString(), source: 'organization', targeted: Boolean(targeted) };
            if (targeted) io.to(targeted.map((id) => `user:${id}`)).emit(ORG_PERMISSIONS_UPDATED_EVENT, payload);
            else io.to(`company:${companyId}`).emit(ORG_PERMISSIONS_UPDATED_EVENT, payload);
        })
        .catch((error) => logger.warn({ err: error }, '[OrgPermissions] realtime notice not sent'));
}
