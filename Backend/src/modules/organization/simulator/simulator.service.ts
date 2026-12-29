/**
 * Permission Simulator and Access Impact Analysis (ORG 11A–11E). READ ONLY.
 *
 * Not a second authorization engine. Every answer is produced by the functions authorization uses:
 *   - the person's real organizational paths and delegated paths: OrgPermissionEngine.paths /
 *     delegatedPaths (read only; delegation-paths.delegatedPathsOf for hypothetical delegations);
 *   - the policy set: OrgPermissionEngine.policySet, with drafts or proposed rules substituted
 *     exactly as OrgPermissionPolicyService.preview does (policySetFrom; never cached);
 *   - the decision: resolveOrg → holdGeneral / holdForResource → finalHold (org-permission-resolver);
 *   - the role / individual layer: CompanyActorService.withRole + computeEffectivePermissions;
 *   - records: ProjectAccessService.relationsFor / decide and TaskAccessService.decide with a COPY
 *     of the person's actor whose organization facts are the simulated ones;
 *   - Module Access / plan entitlements: ModuleAccessService.isModuleAllowed (explanations).
 *
 * The overlay (simulator.overlay.ts) only builds new in-memory arrays from the real ones. Nothing
 * is written: no membership, transfer, delegation, policy, approval, notification, token, session
 * or cache entry. The request-scoped memo only ever holds REAL data read by the engine itself.
 * Simulations are audited (counts only) like other administrative reads that matter.
 *
 * Company Admins only (isCompanyAdminForOrganization, as authorization decides), while the
 * organization foundation is on for the company. Every referenced employee, department, team,
 * delegation, policy target and record is checked against this company.
 */
import { Types } from 'mongoose';
import { fail } from '../department-management.service';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { Team } from '../../teams/team.model';
import { User } from '../../users/user.model';
import { AccessControlService } from '../../access-control/access-control.service';
import { CompanyActorService } from '../../access-control/actor.service';
import { ProjectAccessService, type ProjectActor, type ProjectRelations } from '../../access-control/project-access.service';
import { TaskAccessService, type TaskAction, type TaskTarget } from '../../access-control/task-access.service';
import { computeEffectivePermissions, isAdminRoleName, withTaskCreateDefault, type EffectivePermissions } from '../../permissions/effective-permissions';
import { permissionCatalogue } from '../../permissions/permission-catalogue';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { OrgPermissionPolicy } from '../permissions/org-permission.models';
import { OrgPermissionPolicyService, normalizeRules } from '../permissions/org-permission-policy.service';
import { DELEGABLE_PERMISSIONS, ORG_EDITABLE_PERMISSIONS, ORG_INTEGRATIONS, ORG_MODULES, resolveOptionsFor, widestScope } from '../permissions/org-permission-catalogue';
import { finalHold, holdForResource, holdGeneral, resolveOrg } from '../permissions/org-permission-resolver';
import { RESOURCE_SCOPES, scopeRank, type OrgDecision, type OrgPath, type PolicySet, type ResourceOrgContext, type ResourceScope } from '../permissions/org-permission.types';
import { OrgDelegation } from '../delegations/delegation.model';
import { delegatedPathsOf } from '../delegations/delegation-paths';
import { DELEGATION_TYPES } from '../delegations/delegation.types';
import { applyOrganizationChanges, outgoingLeaderPaths, OverlayError, withoutDelegation, type OverlayFacts, type OverlayNote } from './simulator.overlay';
import type {
    AccessSide, Difference, ExplanationLayer, PermissionComparison, RolloutLabel, ScenarioCatalogueEntry, SimulationChange, SimulationMode, SimulationRequest, SimulationSummary,
} from './simulator.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const isOid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const IN_FORCE: Array<'SCHEDULED' | 'ACTIVE'> = ['SCHEDULED', 'ACTIVE'];
export const SIMULATION_NOTICE = 'Simulation only. No permissions have been changed.';

const label = (mode: string): RolloutLabel => (mode === 'enforce' ? 'ENFORCE' : mode === 'shadow' ? 'SHADOW' : 'OFF');
const widest = (decision: OrgDecision | undefined): ResourceScope | null =>
    (decision?.grants ?? []).reduce<ResourceScope | null>((acc, g) => (!acc || scopeRank(g.scope) > scopeRank(acc) ? g.scope : acc), null);

// ── Scenario catalogue (ORG 11B) ─────────────────────────────────────────────────

export const SCENARIOS: ScenarioCatalogueEntry[] = [
    { id: 1, key: 'CURRENT', label: 'Current effective access', supported: 'SUPPORTED', changeKinds: [], note: null },
    { id: 2, key: 'CHANGE_POSITION', label: 'Change employee position', supported: 'SUPPORTED', changeKinds: ['CHANGE_POSITION'], note: null },
    { id: 3, key: 'PROMOTE_OPERATOR', label: 'Promote Member to Operator', supported: 'SUPPORTED', changeKinds: ['CHANGE_POSITION'], note: 'Team position TEAM_OPERATOR.' },
    { id: 4, key: 'PROMOTE_LEAD', label: 'Promote Member to Team Lead', supported: 'SUPPORTED', changeKinds: ['CHANGE_POSITION'], note: 'Team position TEAM_LEAD; the current lead is shown with Leadership replacement.' },
    { id: 5, key: 'ASSIGN_HEAD', label: 'Assign Department Head', supported: 'SUPPORTED', changeKinds: ['CHANGE_POSITION'], note: 'Department position HEAD.' },
    { id: 6, key: 'DEPARTMENT_TRANSFER', label: 'Department transfer', supported: 'SUPPORTED', changeKinds: ['DEPARTMENT_TRANSFER'], note: null },
    { id: 7, key: 'TEAM_TRANSFER', label: 'Team transfer', supported: 'SUPPORTED', changeKinds: ['TEAM_TRANSFER', 'JOIN_TEAM', 'LEAVE_TEAM'], note: 'A team moved to another department, or the person moved between teams.' },
    { id: 8, key: 'ADD_SECONDARY', label: 'Add secondary membership', supported: 'SUPPORTED', changeKinds: ['ADD_MEMBERSHIP'], note: null },
    { id: 9, key: 'REMOVE_MEMBERSHIP', label: 'Remove membership', supported: 'SUPPORTED', changeKinds: ['REMOVE_MEMBERSHIP'], note: null },
    { id: 10, key: 'SUSPEND_MEMBERSHIP', label: 'Suspend membership', supported: 'SUPPORTED', changeKinds: ['SUSPEND_MEMBERSHIP'], note: null },
    { id: 11, key: 'CHANGE_PRIMARY', label: 'Change primary department', supported: 'SUPPORTED', changeKinds: ['CHANGE_PRIMARY'], note: null },
    { id: 12, key: 'INDIVIDUAL', label: 'Individual grant or revoke', supported: 'SUPPORTED', changeKinds: ['INDIVIDUAL'], note: 'Organization-integrated permissions only.' },
    { id: 13, key: 'DEPARTMENT_POLICY', label: 'Department permission changes', supported: 'SUPPORTED', changeKinds: ['POLICY'], note: null },
    { id: 14, key: 'TEAM_POLICY', label: 'Team permission changes', supported: 'SUPPORTED', changeKinds: ['POLICY'], note: null },
    { id: 15, key: 'POSITION_POLICY', label: 'Position policy changes', supported: 'SUPPORTED', changeKinds: ['POLICY'], note: null },
    { id: 16, key: 'DRAFT_POLICY', label: 'Unpublished policy simulation', supported: 'SUPPORTED', changeKinds: ['POLICY'], note: 'Uses the saved draft of the target.' },
    { id: 17, key: 'DELEGATION', label: 'Temporary delegation', supported: 'SUPPORTED', changeKinds: ['DELEGATION'], note: 'Delegable permissions only, limited to what the source holds.' },
    { id: 18, key: 'DELEGATION_EXPIRATION', label: 'Delegation expiration', supported: 'SUPPORTED', changeKinds: ['END_DELEGATION'], note: 'Or choose an evaluation date after it ends.' },
    { id: 19, key: 'LEADERSHIP_REPLACEMENT', label: 'Leadership replacement', supported: 'SUPPORTED', changeKinds: ['REPLACE_LEADER'], note: 'The outgoing leader is simulated too.' },
    { id: 20, key: 'COMPARE', label: 'Employee comparison', supported: 'SUPPORTED', changeKinds: [], note: 'POST /compare.' },
    { id: 21, key: 'PROJECT', label: 'Project-specific access', supported: 'SUPPORTED', changeKinds: [], note: 'Select a project.' },
    { id: 22, key: 'TASK', label: 'Task-specific access', supported: 'SUPPORTED', changeKinds: [], note: 'Select a task.' },
    { id: 23, key: 'COMBINED', label: 'Combined proposed changes', supported: 'SUPPORTED', changeKinds: ['CHANGE_POSITION', 'ADD_MEMBERSHIP', 'REMOVE_MEMBERSHIP', 'SUSPEND_MEMBERSHIP', 'CHANGE_PRIMARY', 'DEPARTMENT_TRANSFER', 'TEAM_TRANSFER', 'JOIN_TEAM', 'LEAVE_TEAM', 'INDIVIDUAL', 'POLICY', 'DELEGATION', 'END_DELEGATION', 'REPLACE_LEADER'], note: 'Up to 20 changes, applied in order.' },
];

// ── Helpers ──────────────────────────────────────────────────────────────────────

interface SubjectFacts {
    companyMemberId: string;
    userId: string;
    status: string;
    memberType: string;
    role: string;
    isAdmin: boolean;
    hasAccess: boolean;
    isClient: boolean;
    subjectUser: any;
    computed: EffectivePermissions;
}

interface EvalInput {
    set: PolicySet;
    paths: OrgPath[];
    computed: EffectivePermissions;
    applyOrg: boolean;
    unitCtx: ResourceOrgContext | null;
}

interface EvalRow { decision: OrgDecision | undefined; side: AccessSide }

/** The decision for each organization-integrated permission (the resolver authorization uses). */
function evaluate(subject: Pick<SubjectFacts, 'isAdmin' | 'hasAccess' | 'isClient'>, input: EvalInput): Map<string, EvalRow> {
    const legacy = new Set(input.computed.effectivePermissions);
    const revoked = new Set(input.computed.revokedPermissions);
    const granted = new Set(input.computed.grantedPermissions);
    const out = new Map<string, EvalRow>();
    for (const permission of ORG_EDITABLE_PERMISSIONS) {
        const decision = subject.isAdmin || !subject.hasAccess ? undefined : resolveOrg(input.set, input.paths, permission, widestScope(permission), resolveOptionsFor(permission));
        const record = ORG_INTEGRATIONS[permission]?.resource === 'PROJECT';
        const org = !decision ? 'NONE' : record && input.unitCtx ? holdForResource(decision, input.unitCtx) : holdGeneral(decision);
        const existing = subject.isAdmin || legacy.has(permission);
        const allowed = !subject.hasAccess ? false : subject.isAdmin ? true
            : input.applyOrg ? finalHold({ org, legacy: legacy.has(permission), revoked: revoked.has(permission), isClient: subject.isClient, individual: Boolean(decision?.closest) && granted.has(permission) })
                : legacy.has(permission);
        const individual = revoked.has(permission) ? 'REVOKED' : granted.has(permission) ? 'GRANTED' : null;
        const source = subject.isAdmin ? 'Company Admin'
            : !subject.hasAccess ? 'Membership not active'
                : individual === 'REVOKED' ? 'Removed individually'
                    : input.applyOrg && org === 'NOT_HELD' ? 'Organization restriction'
                        : input.applyOrg && org === 'HELD' ? 'Organization policy'
                            : individual === 'GRANTED' ? 'Granted individually'
                                : existing ? 'Role' : 'Not included';
        out.set(permission, { decision, side: { allowed, scope: allowed && input.applyOrg && org === 'HELD' ? widest(decision) : null, organization: org, existing, individual, source } });
    }
    return out;
}

function differenceOf(a: AccessSide, b: AccessSide): Difference {
    if (!a.allowed && b.allowed) return 'GAINED';
    if (a.allowed && !b.allowed) return 'LOST';
    if (a.allowed && b.allowed && a.scope !== b.scope) {
        const ra = a.scope ? scopeRank(a.scope as ResourceScope) : RESOURCE_SCOPES.length;
        const rb = b.scope ? scopeRank(b.scope as ResourceScope) : RESOURCE_SCOPES.length;
        return rb > ra ? 'SCOPE_EXPANDED' : 'SCOPE_REDUCED';
    }
    return 'UNCHANGED';
}

function unitContext(tree: OverlayFacts['tree'], departmentId: string | null, teamId: string | null): ResourceOrgContext | null {
    const ctx: ResourceOrgContext = { resourceId: teamId ?? departmentId ?? 'unit', teamIds: new Set(), departmentIds: new Set(), departmentAncestry: new Map(), own: false, assigned: false, confidential: false };
    if (teamId) ctx.teamIds.add(teamId);
    if (departmentId) {
        const chain = OrgPermissionEngine.chainOf(departmentId, tree as any, false);
        if (!chain) return null;
        ctx.departmentIds.add(departmentId);
        ctx.departmentAncestry.set(departmentId, chain);
    }
    return ctx;
}

export class PermissionSimulatorService {
    // ── Access ───────────────────────────────────────────────────────────────────

    static async access(subject: { userId: string; companyId: string; role: string }) {
        const enabled = isOrganizationFoundationEnabled(subject.companyId);
        if (!enabled) return { enabled: false, canSimulate: false, rollout: { organizationPermissions: 'OFF' as RolloutLabel, delegation: 'OFF' as RolloutLabel }, notice: SIMULATION_NOTICE };
        const { isCompanyAdminForOrganization } = await import('../transfers/org-transfer.authorization.js');
        const canSimulate = await isCompanyAdminForOrganization(subject);
        return {
            enabled: true, canSimulate,
            rollout: { organizationPermissions: label(OrgPermissionEngine.mode(subject.companyId)), delegation: label(OrgPermissionEngine.delegationMode(subject.companyId)) },
            notice: SIMULATION_NOTICE,
        };
    }

    /** 404 while the foundation is off; 403 unless a Company Admin of this company. */
    static async assertAllowed(subject: { userId: string; companyId: string; role: string }): Promise<void> {
        if (!isOrganizationFoundationEnabled(subject.companyId)) throw fail(404, 'The permission simulator is not available for your organization yet.', 'SIMULATOR_DISABLED');
        const { isCompanyAdminForOrganization } = await import('../transfers/org-transfer.authorization.js');
        if (!(await isCompanyAdminForOrganization(subject))) throw fail(403, 'Only Company Admins can run permission simulations.', 'NOT_AUTHORIZED');
    }

    // ── Subject ──────────────────────────────────────────────────────────────────

    private static async subjectFacts(companyId: string, companyMemberId: string): Promise<SubjectFacts> {
        if (!isOid(companyMemberId)) throw fail(400, 'Choose an employee.', 'EMPLOYEE_REQUIRED');
        const member: any = await CompanyMember.findOne({ _id: toOid(companyMemberId), companyId: toOid(companyId) }, '_id userId status memberType', { lean: true });
        if (!member?.userId) throw fail(404, 'Employee not found', 'EMPLOYEE_NOT_FOUND');
        const userId = String(member.userId);
        const actor = await CompanyActorService.resolveById(userId, companyId);
        const account = await AccessControlService.account(userId);
        if (!actor || !account) throw fail(404, 'Employee not found', 'EMPLOYEE_NOT_FOUND');
        const subjectUser: any = await CompanyActorService.withRole(account, actor.role, companyId);
        return {
            companyMemberId: String(member._id), userId, status: member.status, memberType: member.memberType, role: actor.role,
            isAdmin: isAdminRoleName(actor.role), hasAccess: Boolean(actor.hasAccess), isClient: actor.memberType === 'CLIENT',
            subjectUser, computed: withTaskCreateDefault(computeEffectivePermissions(subjectUser), actor.memberType === 'CLIENT'),
        };
    }

    private static async overlayFacts(companyId: string): Promise<OverlayFacts & { teamNames: Map<string, string> }> {
        const [tree, teams] = await Promise.all([
            OrgPermissionEngine.departments(companyId),
            Team.find({ companyId: toOid(companyId), isArchived: { $ne: true }, isActive: { $ne: false } }, '_id name organizationDepartmentId', { lean: true }),
        ]);
        return {
            tree: tree as any,
            teamDepartment: new Map((teams as any[]).map((t) => [String(t._id), t.organizationDepartmentId ? String(t.organizationDepartmentId) : null])),
            teamNames: new Map((teams as any[]).map((t) => [String(t._id), t.name])),
        };
    }

    /** Delegated paths in force at `at` (now when null), from real delegations (read only). */
    private static async delegatedAt(companyId: string, s: SubjectFacts, at: Date | null): Promise<{ paths: OrgPath[]; expiry: Map<string, string> }> {
        const now = at ?? new Date();
        const rows: any[] = s.hasAccess && !s.isClient
            ? await OrgDelegation.find(
                { companyId: toOid(companyId), delegateCompanyMemberId: toOid(s.companyMemberId), status: { $in: IN_FORCE }, startAt: { $lte: now }, endAt: { $gt: now } },
                '_id type departmentId teamId permissions resourceScope sourceUserId endAt', { lean: true },
            ).limit(50)
            : [];
        const paths: OrgPath[] = [];
        const expiry = new Map<string, string>();
        for (const d of rows) {
            const sourceUserId = String(d.sourceUserId);
            if (sourceUserId === s.userId) continue;
            const source = await OrgPermissionEngine.member(companyId, sourceUserId);
            if (!source || source.status !== 'ACTIVE' || source.memberType === 'CLIENT') continue;
            const sourcePaths = await OrgPermissionEngine.paths(companyId, sourceUserId);
            paths.push(...delegatedPathsOf(sourcePaths, {
                id: String(d._id), type: d.type, departmentId: d.departmentId ? String(d.departmentId) : null, teamId: d.teamId ? String(d.teamId) : null,
                permissions: d.permissions ?? [], resourceScope: d.resourceScope ?? 'DEPARTMENT', sourceUserId,
            }, source.revoked));
            expiry.set(String(d._id), new Date(d.endAt).toISOString());
        }
        return { paths, expiry };
    }

    /** The published set with targets replaced by drafts or proposed rules (as policy preview does). */
    private static async proposedSet(companyId: string, base: PolicySet, changes: SimulationChange[]): Promise<{ set: PolicySet; targets: Array<{ key: string; label: string; source: 'DRAFT' | 'RULES' }> }> {
        const policies = changes.filter((c): c is Extract<SimulationChange, { kind: 'POLICY' }> => c.kind === 'POLICY');
        if (!policies.length) return { set: base, targets: [] };
        const byKey = new Map([...base.byKey.values()].map((p) => [p.key, {
            _id: p.id, targetKey: p.key, revision: p.revision, rules: [...p.rules.values()],
            targetType: p.ref.targetType, targetId: p.ref.targetId, position: p.ref.position, contextType: p.ref.contextType,
        } as any]));
        const targets: Array<{ key: string; label: string; source: 'DRAFT' | 'RULES' }> = [];
        for (const c of policies) {
            const target = await OrgPermissionPolicyService.resolveTarget(companyId, c.target as any);
            let rules: any[];
            let source: 'DRAFT' | 'RULES';
            if (c.rules && !c.useDraft) {
                rules = normalizeRules(c.rules as any);
                const unknown = rules.find((r) => !ORG_INTEGRATIONS[r.permission]);
                if (unknown) throw fail(400, 'Only organization-integrated permissions can be simulated.', 'PERMISSION_NOT_SUPPORTED', { permission: unknown.permission });
                source = 'RULES';
            } else {
                const draft: any = await OrgPermissionPolicy.findOne({ companyId: toOid(companyId), targetKey: target.key, status: 'DRAFT' }, 'rules', { lean: true });
                if (!draft) throw fail(404, 'There is no draft to simulate for this policy.', 'NO_DRAFT');
                rules = (draft.rules ?? []).map((r: any) => ({ permission: r.permission, state: r.state, scope: r.scope ?? null }));
                source = 'DRAFT';
            }
            const published = byKey.get(target.key);
            byKey.set(target.key, {
                _id: 'simulation', targetKey: target.key, revision: (published?.revision ?? 0) + 1, rules,
                targetType: target.ref.targetType, targetId: target.ref.targetId, position: target.ref.position, contextType: target.ref.contextType,
            });
            targets.push({ key: target.key, label: target.label, source });
        }
        // A new, uncached set (OrgPermissionEngine's cache keeps the published one).
        return { set: OrgPermissionEngine.policySetFrom(companyId, base.companyRevision, [...byKey.values()], base.closest), targets };
    }

    /** Validates the referenced units, people and delegations of a scenario (this company only). */
    private static async validateChanges(companyId: string, changes: SimulationChange[], facts: OverlayFacts, mode: SimulationMode) {
        if (changes.length > 20) throw fail(400, 'A simulation can combine up to 20 changes.', 'TOO_MANY_CHANGES');
        if (mode === 'PROPOSED_POLICY' && changes.some((c) => c.kind !== 'POLICY')) throw fail(400, 'Proposed policy mode simulates policy changes only.', 'MODE_CHANGE_NOT_ALLOWED');
        const dept = (id: string | null | undefined) => {
            if (!isOid(id) || !facts.tree.has(id)) throw fail(404, 'Department not found', 'DEPARTMENT_NOT_FOUND');
        };
        const team = (id: string | null | undefined) => {
            if (!isOid(id) || !facts.teamDepartment.has(id)) throw fail(404, 'Team not found or not active', 'TEAM_NOT_FOUND');
        };
        for (const c of changes) {
            switch (c.kind) {
                case 'CHANGE_POSITION': case 'REPLACE_LEADER': (c.unit.kind === 'DEPARTMENT' ? dept : team)(c.unit.id); break;
                case 'ADD_MEMBERSHIP': case 'REMOVE_MEMBERSHIP': case 'SUSPEND_MEMBERSHIP': case 'CHANGE_PRIMARY': dept(c.departmentId); break;
                case 'DEPARTMENT_TRANSFER': dept(c.fromDepartmentId); dept(c.toDepartmentId); break;
                case 'TEAM_TRANSFER': team(c.teamId); dept(c.toDepartmentId); break;
                case 'JOIN_TEAM': case 'LEAVE_TEAM': team(c.teamId); break;
                case 'INDIVIDUAL': {
                    const all = [...c.grant, ...c.revoke, ...c.clear];
                    const bad = all.find((p) => !ORG_INTEGRATIONS[p]);
                    if (bad) throw fail(400, 'Only organization-integrated permissions can be simulated.', 'PERMISSION_NOT_SUPPORTED', { permission: bad });
                    break;
                }
                case 'DELEGATION': {
                    if (!(DELEGATION_TYPES as readonly string[]).includes(c.type)) throw fail(400, 'Unknown delegation type', 'DELEGATION_TYPE_NOT_VALID');
                    if (c.departmentId) dept(c.departmentId);
                    if (c.teamId) team(c.teamId);
                    if (!c.departmentId && !c.teamId) throw fail(400, 'Choose the department or team of the delegation.', 'UNIT_REQUIRED');
                    const bad = c.permissions.find((p) => !DELEGABLE_PERMISSIONS.includes(p));
                    if (bad) throw fail(400, 'This permission cannot be delegated.', 'PERMISSION_NOT_DELEGABLE', { permission: bad });
                    if (!isOid(c.sourceCompanyMemberId) || !(await CompanyMember.exists({ _id: toOid(c.sourceCompanyMemberId), companyId: toOid(companyId), status: 'ACTIVE' }))) {
                        throw fail(404, 'The person delegating was not found or is not active.', 'SOURCE_NOT_FOUND');
                    }
                    break;
                }
                case 'END_DELEGATION':
                    if (!isOid(c.delegationId) || !(await OrgDelegation.exists({ _id: toOid(c.delegationId), companyId: toOid(companyId) }))) throw fail(404, 'Delegation not found', 'DELEGATION_NOT_FOUND');
                    break;
                case 'POLICY': break; // resolveTarget checks the target against this company.
            }
        }
    }

    /** Readable placements (names from this company only). */
    private static async labelPaths(companyId: string, paths: OrgPath[], teamNames: Map<string, string>) {
        const ids = [...new Set(paths.flatMap((p) => p.departmentChain))];
        const depts: any[] = ids.length ? await Department.find({ companyId: toOid(companyId), _id: { $in: ids.map(toOid) } }, 'name', { lean: true }) : [];
        const dn = new Map(depts.map((d) => [String(d._id), d.name as string]));
        return paths.map((p) => ({
            kind: p.kind,
            position: p.position,
            department: p.departmentChain.length ? dn.get(p.departmentChain[p.departmentChain.length - 1]) ?? 'Department' : null,
            departmentPath: p.departmentChain.map((id) => dn.get(id) ?? 'Department'),
            team: p.teamId ? teamNames.get(p.teamId) ?? 'Team' : null,
            membership: p.membership ?? null,
            departmentAccess: p.departmentAccess !== false,
            delegated: Boolean(p.delegation),
        }));
    }

    /** Module Access / plan entitlement per catalogue module, for explanations (real data). */
    private static async moduleStatus(companyId: string, userId: string, modules: string[]): Promise<Map<string, boolean | null>> {
        const { ModuleAccessService } = await import('../../companyadmin/module-access/module-access.service.js');
        const out = new Map<string, boolean | null>();
        await Promise.all([...new Set(modules)].map(async (m) => {
            const entry = ORG_MODULES.find((x) => x.catalogueModules.includes(m));
            if (!entry?.moduleKey) { out.set(m, null); return; }
            try { out.set(m, await ModuleAccessService.isModuleAllowed(companyId, entry.moduleKey, userId)); } catch { out.set(m, null); }
        }));
        return out;
    }

    /** Explanation layers from the resolver's own trail (ORG 11D). */
    private static explain(
        permission: string, row: EvalRow, s: Pick<SubjectFacts, 'isAdmin' | 'hasAccess' | 'isClient'>, computed: EffectivePermissions, applyOrg: boolean,
        ctx: { module: boolean | null; labels: Record<string, string>; expiry: Map<string, string>; record: ResourceOrgContext | null },
    ): ExplanationLayer[] {
        const L = (layer: ExplanationLayer['layer'], outcome: ExplanationLayer['outcome'], text: string, reason: string, extra: Partial<ExplanationLayer> = {}): ExplanationLayer =>
            ({ layer, outcome, label: text, scope: null, revision: null, expiresAt: null, reason, ...extra });
        const out: ExplanationLayer[] = [];
        out.push(L('MEMBERSHIP', s.hasAccess ? 'PASS' : 'FAIL', 'Company membership', s.hasAccess ? 'Active member of this company.' : 'The membership is not active: nothing is allowed.'));
        out.push(L('SUBSCRIPTION', ctx.module === false ? 'FAIL' : ctx.module === true ? 'PASS' : 'INFO', 'Subscription and plan', ctx.module === false ? 'The module is not available for this person (plan or Module Access).' : ctx.module === true ? 'Included in the plan.' : 'Not tied to a plan module.'));
        out.push(L('MODULE', ctx.module === false ? 'FAIL' : ctx.module === true ? 'PASS' : 'INFO', 'Module Access', ctx.module === false ? 'Module Access turns this module off; the permission cannot be used.' : ctx.module === true ? 'Module available.' : 'No module switch applies.'));
        if (s.isAdmin) {
            out.push(L('FINAL', 'ALLOW', 'Final decision', 'Company Admins are never subject to organization policies.'));
            return out;
        }
        out.push(L('ROLE', computed.baseRolePermissions.includes(permission) ? 'ALLOW' : 'NONE', 'Role', computed.baseRolePermissions.includes(permission) ? 'Included in the role.' : 'Not included in the role.'));
        for (const pd of row.decision?.trail ?? []) {
            const chain = pd.path?.departmentChain ?? [];
            for (const step of pd.trail) {
                let layer: ExplanationLayer['layer'] = step.layer === 'POSITION' ? 'POSITION' : step.layer === 'TEAM' ? 'TEAM' : step.layer === 'COMPANY' ? 'COMPANY' : 'DEPARTMENT';
                if (layer === 'DEPARTMENT' && step.targetKey?.startsWith('DEPARTMENT:')) {
                    const id = step.targetKey.slice('DEPARTMENT:'.length);
                    const at = chain.indexOf(id);
                    layer = at >= 0 && at < chain.length - 1 ? 'PARENT_DEPARTMENT' : chain.length > 1 ? 'SUB_DEPARTMENT' : 'DEPARTMENT';
                }
                const outcome = step.state === 'ALLOW' ? 'ALLOW' : step.state === 'DENY' ? 'DENY' : 'NONE';
                out.push(L(layer, outcome, ctx.labels[step.targetKey ?? ''] ?? step.targetKey ?? layer,
                    outcome === 'DENY' ? 'A published restriction refuses this permission here.' : outcome === 'ALLOW' ? 'Allowed by this policy.' : 'Inherits.',
                    { scope: step.scope ?? null, revision: step.revision ?? null }));
            }
            if (pd.path?.delegation) {
                out.push(L('DELEGATION', pd.state === 'ALLOW' ? 'ALLOW' : pd.state === 'DENY' ? 'DENY' : 'NONE', 'Temporary delegation',
                    pd.path.delegation.permissions.includes(permission) ? 'Delegated for a limited time; ends by itself.' : 'Not part of the delegated permissions.',
                    { scope: pd.path.delegation.scope, expiresAt: ctx.expiry.get(pd.path.delegation.id) ?? null }));
            }
        }
        const individual = row.side.individual;
        if (individual) out.push(L('INDIVIDUAL', individual === 'REVOKED' ? 'DENY' : 'ALLOW', 'Individual override', individual === 'REVOKED' ? 'Removed for this person; always wins.' : 'Granted to this person.'));
        if (ctx.record) {
            out.push(L('OWNERSHIP', ctx.record.own ? 'PASS' : 'INFO', 'Record ownership', ctx.record.own ? 'Created or owns the record.' : 'Does not own the record.'));
            out.push(L('ASSIGNMENT', ctx.record.assigned ? 'PASS' : 'INFO', 'Record assignment', ctx.record.assigned ? 'Directly assigned.' : 'Not directly assigned.'));
            out.push(L('CONFIDENTIALITY', ctx.record.confidential ? 'FAIL' : 'PASS', 'Confidentiality', ctx.record.confidential ? 'Confidential: organization scopes never reach it; only direct participants do.' : 'Not confidential.'));
        }
        out.push(L('FINAL', row.side.allowed ? 'ALLOW' : 'DENY', 'Final decision',
            !applyOrg ? 'Organization policies are not applied under the current rollout; the role and individual layers decide.' : `${row.side.source}.`,
            { scope: row.side.scope }));
        return out;
    }

    /** Record checks (ORG 11C): the real relations, a copied actor with the simulated facts. */
    private static async recordCheck(companyId: string, s: SubjectFacts, resource: NonNullable<SimulationRequest['resource']>) {
        let target: TaskTarget | null = null;
        let kind: 'PROJECT' | 'TASK';
        if (resource.taskId) { kind = 'TASK'; target = isOid(resource.taskId) ? await TaskAccessService.loadTask(resource.taskId) : null; }
        else { kind = 'PROJECT'; target = isOid(resource.projectId) ? await TaskAccessService.loadProject(resource.projectId) : null; }
        if (!target || String((target.project as any).companyId) !== companyId) throw fail(404, kind === 'TASK' ? 'Task not found' : 'Project not found', 'RESOURCE_NOT_FOUND');
        const real = await ProjectAccessService.actor({ userId: s.userId, companyId, role: s.role } as any);
        const projectId = String((target.project as any)._id);
        const relations: ProjectRelations = await ProjectAccessService.relationsFor(real, [projectId]);
        const contexts = relations.orgContexts ?? (real.isAdmin ? new Map() : await OrgPermissionEngine.projectContexts(companyId, s.userId, [target.project as any], relations));
        return { kind, target, real, relations: { ...relations, orgContexts: contexts } as ProjectRelations, projectId, ctx: contexts.get(projectId) ?? null };
    }

    /** A copy of the actor with simulated organization facts (the real one is never changed). */
    private static actorWith(real: ProjectActor, computed: EffectivePermissions, rows: Map<string, EvalRow>, applyOrg: boolean): ProjectActor {
        if (real.isAdmin || !real.hasAccess) return { ...real };
        const decisions = new Map<string, OrgDecision>();
        rows.forEach((r, p) => { if (r.decision) decisions.set(p, r.decision); });
        const legacy = new Set(computed.effectivePermissions);
        const general = new Set(legacy);
        if (applyOrg) rows.forEach((r, p) => { if (r.side.allowed) general.add(p); else general.delete(p); });
        return {
            ...real,
            effective: general,
            granted: new Set(computed.grantedPermissions),
            revoked: new Set(computed.revokedPermissions),
            org: applyOrg ? { mode: 'enforce', decisions, legacyEffective: legacy } : undefined,
        };
    }

    // ── Simulation ───────────────────────────────────────────────────────────────

    static async simulate(companyId: string, actor: { userId: string; role: string }, req: SimulationRequest) {
        const s = await this.subjectFacts(companyId, req.companyMemberId);
        const facts = await this.overlayFacts(companyId);
        await this.validateChanges(companyId, req.changes, facts, req.mode);
        const at = req.at ? new Date(req.at) : null;
        if (at && Number.isNaN(at.getTime())) throw fail(400, 'Invalid evaluation date', 'DATE_NOT_VALID');
        const future = at && at.getTime() > Date.now() + 60_000 ? at : null;

        const orgMode = OrgPermissionEngine.mode(companyId);
        const delegationMode = OrgPermissionEngine.delegationMode(companyId);
        // ENFORCED: what the current rollout applies. Proposed / hypothetical: as if enforced (both sides).
        const applyOrg = req.mode === 'ENFORCED' ? orgMode === 'enforce' : true;
        const withDelegations = req.mode === 'ENFORCED' ? delegationMode === 'enforce' : true;

        // Real facts (read only).
        const realPaths = s.hasAccess && !s.isAdmin ? await OrgPermissionEngine.paths(companyId, s.userId) : [];
        const nowDelegated = withDelegations && !s.isAdmin ? await this.delegatedAt(companyId, s, null) : { paths: [], expiry: new Map<string, string>() };
        const atDelegated = future && withDelegations && !s.isAdmin ? await this.delegatedAt(companyId, s, future) : nowDelegated;
        const baseSet = await OrgPermissionEngine.policySet(companyId);

        // Overlay (new arrays only).
        let overlay: { paths: OrgPath[]; notes: OverlayNote[] };
        try {
            overlay = applyOrganizationChanges(realPaths, req.changes, facts);
        } catch (error) {
            if (error instanceof OverlayError) throw fail(400, error.message, error.code);
            throw error;
        }
        let afterDelegated = [...atDelegated.paths];
        const expiry = new Map([...nowDelegated.expiry, ...atDelegated.expiry]);
        for (const c of req.changes) {
            if (c.kind === 'END_DELEGATION') afterDelegated = withoutDelegation(afterDelegated, c.delegationId);
            if (c.kind === 'DELEGATION') {
                const source: any = await CompanyMember.findOne({ _id: toOid(c.sourceCompanyMemberId), companyId: toOid(companyId) }, 'userId', { lean: true });
                const sourceUserId = String(source.userId);
                const member = await OrgPermissionEngine.member(companyId, sourceUserId);
                const sourcePaths = member?.status === 'ACTIVE' ? await OrgPermissionEngine.paths(companyId, sourceUserId) : [];
                const delegated = delegatedPathsOf(sourcePaths, {
                    id: 'simulated', type: c.type as any, departmentId: c.departmentId ?? null, teamId: c.teamId ?? null,
                    permissions: c.permissions, resourceScope: (c.resourceScope as ResourceScope) ?? 'DEPARTMENT', sourceUserId,
                }, member?.revoked ?? []);
                if (!delegated.length) overlay.notes.push({ change: req.changes.indexOf(c), code: 'NOTHING_DELEGATED', message: 'The source does not hold this position or these permissions here: the delegation would give nothing.' });
                if (!withDelegations) overlay.notes.push({ change: req.changes.indexOf(c), code: 'DELEGATION_NOT_APPLIED', message: 'Delegations are not applied under the current rollout.' });
                afterDelegated.push(...delegated);
            }
        }
        const { set: afterSet, targets } = await this.proposedSet(companyId, baseSet, req.changes);

        // Individual overrides (a copied subject; the account is untouched).
        let afterComputed = s.computed;
        const individual = req.changes.filter((c): c is Extract<SimulationChange, { kind: 'INDIVIDUAL' }> => c.kind === 'INDIVIDUAL');
        if (individual.length) {
            const granted = new Set(s.computed.grantedPermissions);
            const revoked = new Set(s.computed.revokedPermissions);
            for (const c of individual) {
                c.clear.forEach((p) => { granted.delete(p); revoked.delete(p); });
                c.grant.forEach((p) => { granted.add(p); revoked.delete(p); });
                c.revoke.forEach((p) => { revoked.add(p); granted.delete(p); });
            }
            afterComputed = withTaskCreateDefault(computeEffectivePermissions({ ...s.subjectUser, grantedPermissions: [...granted], revokedPermissions: [...revoked] }), s.isClient);
        }

        // Record or unit context.
        const record = req.resource && (req.resource.projectId || req.resource.taskId) ? await this.recordCheck(companyId, s, req.resource) : null;
        let unitCtx: ResourceOrgContext | null = record?.ctx ?? null;
        if (!record && req.context && (req.context.departmentId || req.context.teamId)) {
            const teamId = req.context.teamId ?? null;
            if (teamId && !facts.teamDepartment.has(teamId)) throw fail(404, 'Team not found or not active', 'TEAM_NOT_FOUND');
            const departmentId = req.context.departmentId ?? (teamId ? facts.teamDepartment.get(teamId) ?? null : null);
            if (departmentId && !facts.tree.has(departmentId)) throw fail(404, 'Department not found', 'DEPARTMENT_NOT_FOUND');
            unitCtx = unitContext(facts.tree, departmentId, teamId);
        }

        // Decide: the same resolver both sides.
        const before = evaluate(s, { set: baseSet, paths: [...realPaths, ...(future ? atDelegated.paths : nowDelegated.paths)], computed: s.computed, applyOrg, unitCtx });
        const afterPaths = [...overlay.paths, ...afterDelegated];
        const after = evaluate(s, { set: afterSet, paths: afterPaths, computed: afterComputed, applyOrg, unitCtx });
        // What is applied today (never shown as the simulated answer).
        const appliedNow = req.mode === 'ENFORCED' && !future ? before : evaluate(s, { set: baseSet, paths: [...realPaths, ...(delegationMode === 'enforce' ? nowDelegated.paths : [])], computed: s.computed, applyOrg: orgMode === 'enforce', unitCtx });

        // Explanations.
        const catalogue = new Map(permissionCatalogue().permissions.map((p) => [p.key, p]));
        const modules = await this.moduleStatus(companyId, s.userId, ORG_EDITABLE_PERMISSIONS.map((p) => catalogue.get(p)?.module ?? '').filter(Boolean));
        const keys = new Set<string>();
        [before, after].forEach((m) => m.forEach((r) => r.decision?.trail.forEach((pd) => pd.trail.forEach((st) => st.targetKey && keys.add(st.targetKey)))));
        const labels = await OrgPermissionPolicyService.keyLabels(companyId, [...keys]);
        targets.forEach((t) => { labels[t.key] = `${t.label} (${t.source === 'DRAFT' ? 'draft' : 'proposed'})`; });

        const rows: PermissionComparison[] = ORG_EDITABLE_PERMISSIONS.map((permission) => {
            const b = before.get(permission)!; const a = after.get(permission)!;
            const module = catalogue.get(permission)?.module ?? null;
            const moduleOk = module ? modules.get(module) ?? null : null;
            const recordSpecific = ORG_INTEGRATIONS[permission]?.resource === 'PROJECT';
            const conflicts: string[] = [];
            if (moduleOk === false) conflicts.push('Module Access or the plan turns this module off for this person.');
            if (a.side.organization === 'HELD' && a.side.individual === 'REVOKED') conflicts.push('An individual revoke blocks the organization grant.');
            if (a.side.organization === 'HELD' && s.isClient && !a.side.allowed) conflicts.push('Clients only use permissions granted to them individually.');
            const deny = a.decision?.denies.find((d) => !d.teamOnly);
            if (deny && a.side.organization === 'NOT_HELD') conflicts.push('A company or department restriction refuses it.');
            if (!s.hasAccess) conflicts.push('The membership is not active.');
            if (record?.ctx?.confidential && recordSpecific) conflicts.push('The record is confidential: organization scopes do not reach it.');
            const ectx = { module: moduleOk, labels, expiry, record: record?.ctx ?? null };
            // Module Access / plan gates both sides alike; the difference is measured after it.
            const current: AccessSide = { ...b.side, allowed: moduleOk === false ? false : b.side.allowed };
            const simulated: AccessSide = { ...a.side, allowed: moduleOk === false ? false : a.side.allowed };
            return {
                permission, label: catalogue.get(permission)?.label ?? permission, module, recordSpecific,
                needsRecord: recordSpecific && !record && !unitCtx,
                current,
                simulated,
                difference: differenceOf(current, simulated),
                conflicts,
                explanation: {
                    current: this.explain(permission, b, s, s.computed, applyOrg, ectx),
                    simulated: this.explain(permission, a, s, afterComputed, applyOrg, ectx),
                },
                appliedNow: appliedNow.get(permission)!.side.allowed,
            };
        });

        const summary: SimulationSummary = {
            gained: rows.filter((r) => r.difference === 'GAINED').length,
            lost: rows.filter((r) => r.difference === 'LOST').length,
            unchanged: rows.filter((r) => r.difference === 'UNCHANGED').length,
            scopeExpanded: rows.filter((r) => r.difference === 'SCOPE_EXPANDED').length,
            scopeReduced: rows.filter((r) => r.difference === 'SCOPE_REDUCED').length,
            conflicts: rows.filter((r) => r.conflicts.length > 0).length,
        };

        // Record actions (ProjectAccessService / TaskAccessService with copied actors).
        let recordResult: null | { kind: 'PROJECT' | 'TASK'; confidential: boolean; actions: Array<{ action: string; current: boolean; simulated: boolean }> } = null;
        if (record) {
            const beforeActor = this.actorWith(record.real, s.computed, before, applyOrg);
            const afterActor = this.actorWith(record.real, afterComputed, after, applyOrg);
            const actions: Array<{ action: string; current: boolean; simulated: boolean }> = [];
            for (const action of ['EDIT', 'MANAGE', 'DELETE'] as const) {
                actions.push({ action: `PROJECT_${action}`, current: ProjectAccessService.decide(beforeActor, record.relations, record.target.project as any, action, applyOrg), simulated: ProjectAccessService.decide(afterActor, record.relations, record.target.project as any, action, applyOrg) });
            }
            for (const action of (record.kind === 'TASK' ? ['VIEW', 'WORK', 'EDIT', 'ASSIGN', 'DELETE'] : ['CREATE']) as TaskAction[]) {
                actions.push({ action: `TASK_${action}`, current: TaskAccessService.decide(beforeActor, record.relations, record.target, action, applyOrg), simulated: TaskAccessService.decide(afterActor, record.relations, record.target, action, applyOrg) });
            }
            recordResult = { kind: record.kind, confidential: Boolean(record.ctx?.confidential), actions };
        }

        // Leadership replacement: the outgoing leader too.
        const related: Array<{ role: 'OUTGOING_LEADER'; companyMemberId: string; name: string | null; summary: SimulationSummary; changes: Array<{ permission: string; label: string; difference: Difference }> }> = [];
        for (const c of req.changes) {
            if (c.kind !== 'REPLACE_LEADER') continue;
            const holder = await this.currentLeader(companyId, c.unit);
            if (!holder || holder.companyMemberId === s.companyMemberId) continue;
            const hs = await this.subjectFacts(companyId, holder.companyMemberId);
            const hPaths = hs.hasAccess && !hs.isAdmin ? await OrgPermissionEngine.paths(companyId, hs.userId) : [];
            const hb = evaluate(hs, { set: baseSet, paths: hPaths, computed: hs.computed, applyOrg, unitCtx });
            const ha = evaluate(hs, { set: afterSet, paths: outgoingLeaderPaths(hPaths, c.unit), computed: hs.computed, applyOrg, unitCtx });
            const changes = ORG_EDITABLE_PERMISSIONS.map((p) => ({ permission: p, label: catalogue.get(p)?.label ?? p, difference: differenceOf(hb.get(p)!.side, ha.get(p)!.side) })).filter((x) => x.difference !== 'UNCHANGED');
            related.push({
                role: 'OUTGOING_LEADER', companyMemberId: holder.companyMemberId, name: holder.name,
                summary: { gained: changes.filter((x) => x.difference === 'GAINED').length, lost: changes.filter((x) => x.difference === 'LOST').length, unchanged: ORG_EDITABLE_PERMISSIONS.length - changes.length, scopeExpanded: changes.filter((x) => x.difference === 'SCOPE_EXPANDED').length, scopeReduced: changes.filter((x) => x.difference === 'SCOPE_REDUCED').length, conflicts: 0 },
                changes,
            });
        }

        const person: any = await User.findById(s.userId, 'name avatar', { lean: true });
        const result = {
            simulationOnly: true as const,
            notice: SIMULATION_NOTICE,
            mode: req.mode,
            basis: req.mode === 'ENFORCED' ? 'CURRENT_ROLLOUT' : 'AS_IF_ENFORCED',
            rollout: { organizationPermissions: label(orgMode), delegation: label(delegationMode) },
            hypothetical: req.mode !== 'ENFORCED' || req.changes.length > 0,
            projection: future ? { at: future.toISOString(), note: 'Projection from information known today (scheduled delegations and their end dates). Changes not yet recorded are not included.' } : null,
            subject: {
                companyMemberId: s.companyMemberId, name: person?.name ?? null, avatar: person?.avatar ?? null, role: s.role, memberType: s.memberType,
                status: s.status, isCompanyAdmin: s.isAdmin, membershipActive: s.hasAccess,
            },
            positions: {
                current: await this.labelPaths(companyId, [...realPaths, ...nowDelegated.paths], facts.teamNames),
                proposed: await this.labelPaths(companyId, afterPaths, facts.teamNames),
            },
            context: unitCtx && !record ? { departmentId: [...unitCtx.departmentIds][0] ?? null, teamId: [...unitCtx.teamIds][0] ?? null } : null,
            policyTargets: targets.map((t) => ({ label: t.label, source: t.source })),
            notes: overlay.notes,
            rows,
            summary,
            record: recordResult,
            related,
            generatedAt: new Date().toISOString(),
        };
        await this.audit(companyId, actor, 'simulate', { mode: req.mode, changes: req.changes.map((c) => c.kind), summary, record: recordResult?.kind ?? null, projection: Boolean(future) });
        return result;
    }

    private static async currentLeader(companyId: string, unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string }): Promise<{ companyMemberId: string; name: string | null } | null> {
        if (unit.kind === 'DEPARTMENT') {
            const m: any = await DepartmentMembership.findOne({ companyId: toOid(companyId), departmentId: toOid(unit.id), organizationalPosition: 'HEAD', status: 'ACTIVE' }, 'companyMemberId', { lean: true });
            if (!m) return null;
            const cm: any = await CompanyMember.findOne({ _id: m.companyMemberId, companyId: toOid(companyId) }, 'userId', { lean: true });
            const u: any = cm?.userId ? await User.findById(cm.userId, 'name', { lean: true }) : null;
            return { companyMemberId: String(m.companyMemberId), name: u?.name ?? null };
        }
        const t: any = await Team.findOne({ _id: toOid(unit.id), companyId: toOid(companyId) }, 'leadId', { lean: true });
        if (!t?.leadId) return null;
        const cm: any = await CompanyMember.findOne({ companyId: toOid(companyId), userId: t.leadId }, '_id', { lean: true });
        const u: any = await User.findById(t.leadId, 'name', { lean: true });
        return cm ? { companyMemberId: String(cm._id), name: u?.name ?? null } : null;
    }

    /** Employee comparison (scenario 20): two people's current access, side by side. */
    static async compare(companyId: string, actor: { userId: string; role: string }, req: { companyMemberIds: [string, string]; resource?: SimulationRequest['resource']; context?: SimulationRequest['context'] }) {
        const [a, b] = await Promise.all(req.companyMemberIds.map((id) => this.simulate(companyId, actor, { companyMemberId: id, mode: 'ENFORCED', changes: [], resource: req.resource, context: req.context })));
        const rows = a.rows.map((ra) => {
            const rb = b.rows.find((x) => x.permission === ra.permission)!;
            return { permission: ra.permission, label: ra.label, module: ra.module, recordSpecific: ra.recordSpecific, needsRecord: ra.needsRecord, first: ra.current, second: rb.current, difference: differenceOf(ra.current, rb.current), explanation: { first: ra.explanation.current, second: rb.explanation.current } };
        });
        return {
            simulationOnly: true as const, notice: SIMULATION_NOTICE, rollout: a.rollout,
            first: { subject: a.subject, positions: a.positions.current }, second: { subject: b.subject, positions: b.positions.current },
            rows, differences: rows.filter((r) => r.difference !== 'UNCHANGED').length, generatedAt: new Date().toISOString(),
        };
    }

    // ── Bulk impact (ORG 11E) ────────────────────────────────────────────────────

    /**
     * Who a change would affect, with exact totals. Same evaluation as the policy preview
     * (OrgPermissionPolicyService.companyFacts / summaryOf: the organization layer and individual
     * revokes; Company Admins excluded). Pages list people; totals cover everyone.
     */
    static async impact(companyId: string, actor: { userId: string; role: string }, req: {
        population: { departmentId?: string | null; teamId?: string | null; position?: string | null; companyMemberIds?: string[] | null; policyTarget?: boolean };
        change: Extract<SimulationChange, { kind: 'POLICY' | 'CHANGE_POSITION' | 'TEAM_TRANSFER' | 'ADD_MEMBERSHIP' | 'REMOVE_MEMBERSHIP' }>;
        filter?: 'ALL' | 'GAINED' | 'LOST' | 'SCOPE' | 'CONFLICT' | 'UNCHANGED'; page?: number; limit?: number;
    }) {
        const facts = await this.overlayFacts(companyId);
        await this.validateChanges(companyId, [req.change], facts, 'HYPOTHETICAL');
        const pop = req.population;
        if (pop.departmentId && !facts.tree.has(pop.departmentId)) throw fail(404, 'Department not found', 'DEPARTMENT_NOT_FOUND');
        if (pop.teamId && !facts.teamDepartment.has(pop.teamId)) throw fail(404, 'Team not found or not active', 'TEAM_NOT_FOUND');
        const company = await OrgPermissionPolicyService.companyFacts(companyId);
        const baseSet = await OrgPermissionEngine.policySet(companyId);
        const { set: afterSet } = await this.proposedSet(companyId, baseSet, [req.change]);
        const target = req.change.kind === 'POLICY' ? await OrgPermissionPolicyService.resolveTarget(companyId, req.change.target as any) : null;
        const chosen = pop.companyMemberIds?.length ? new Set(pop.companyMemberIds.filter(isOid)) : null;
        const leaf = (p: OrgPath) => p.departmentChain[p.departmentChain.length - 1];

        const inPopulation = (paths: OrgPath[], companyMemberId: string) => {
            if (chosen) return chosen.has(companyMemberId);
            if (pop.teamId) return paths.some((p) => p.teamId === pop.teamId && (!pop.position || p.position === pop.position));
            if (pop.departmentId) return paths.some((p) => p.departmentChain.includes(pop.departmentId!) && (!pop.position || p.position === pop.position));
            if (pop.position) return paths.some((p) => p.position === pop.position);
            if (target) return OrgPermissionPolicyService.reaches(target, paths);
            return false;
        };
        const permissions = req.change.kind === 'POLICY'
            ? [...new Set([...(afterSet.byKey.get(target!.key)?.rules.keys() ?? []), ...(baseSet.byKey.get(target!.key)?.rules.keys() ?? [])])].filter((p) => ORG_INTEGRATIONS[p])
            : ORG_EDITABLE_PERMISSIONS;
        type PersonImpact = { companyMemberId: string; userId: string; gained: string[]; lost: string[]; scopeChanged: string[]; conflicts: string[]; leader: boolean; notes: string[] };
        const all: PersonImpact[] = [];
        const restricted = new Map<string, number>();
        const unresolved = new Map<string, number>();
        let reached = 0;
        for (const person of company.people) {
            if (!inPopulation(person.paths, person.companyMemberId)) continue;
            reached++;
            let afterPaths = person.paths;
            const notes: string[] = [];
            if (req.change.kind !== 'POLICY') {
                try {
                    const r = applyOrganizationChanges(person.paths, [req.change], facts);
                    afterPaths = r.paths;
                    r.notes.forEach((n) => { notes.push(n.code); unresolved.set(n.code, (unresolved.get(n.code) ?? 0) + 1); });
                } catch (error) {
                    if (!(error instanceof OverlayError)) throw error;
                    notes.push(error.code); unresolved.set(error.code, (unresolved.get(error.code) ?? 0) + 1);
                    continue;
                }
            }
            const imp: PersonImpact = { companyMemberId: person.companyMemberId, userId: person.userId, gained: [], lost: [], scopeChanged: [], conflicts: [], leader: person.paths.some((p) => p.position === 'HEAD' || p.position === 'ASSISTANT_HEAD' || p.position === 'TEAM_LEAD' || p.position === 'TEAM_OPERATOR'), notes };
            for (const permission of permissions) {
                const b = OrgPermissionPolicyService.summaryOf(baseSet, person.paths, permission);
                const a = OrgPermissionPolicyService.summaryOf(afterSet, afterPaths, permission);
                const blocked = person.revoked.has(permission) || (person.isClient && a.hold === 'HELD');
                if (a.hold === 'NOT_HELD') restricted.set(permission, (restricted.get(permission) ?? 0) + 1);
                if (b.hold !== 'HELD' && a.hold === 'HELD') { if (blocked) imp.conflicts.push(permission); else imp.gained.push(permission); }
                else if ((b.hold === 'HELD' && a.hold !== 'HELD') || (b.hold === 'NONE' && a.hold === 'NOT_HELD')) imp.lost.push(permission);
                else if (b.hold === 'HELD' && a.hold === 'HELD' && b.scope !== a.scope) imp.scopeChanged.push(permission);
            }
            all.push(imp);
        }
        const totals = {
            affected: all.filter((p) => p.gained.length || p.lost.length || p.scopeChanged.length).length,
            reached,
            gained: all.filter((p) => p.gained.length).length,
            lost: all.filter((p) => p.lost.length).length,
            scopeChanged: all.filter((p) => p.scopeChanged.length).length,
            conflicts: all.filter((p) => p.conflicts.length).length,
            unchanged: all.filter((p) => !p.gained.length && !p.lost.length && !p.scopeChanged.length && !p.conflicts.length).length,
            leadersAffected: all.filter((p) => p.leader && (p.gained.length || p.lost.length || p.scopeChanged.length)).length,
        };
        const filter = req.filter ?? 'ALL';
        const filtered = all.filter((p) => filter === 'ALL' ? true
            : filter === 'GAINED' ? p.gained.length > 0
                : filter === 'LOST' ? p.lost.length > 0
                    : filter === 'SCOPE' ? p.scopeChanged.length > 0
                        : filter === 'CONFLICT' ? p.conflicts.length > 0
                            : !p.gained.length && !p.lost.length && !p.scopeChanged.length && !p.conflicts.length);
        const limit = Math.max(1, Math.min(100, req.limit ?? 25));
        const page = Math.max(1, req.page ?? 1);
        const slice = filtered.slice((page - 1) * limit, page * limit);
        const users: any[] = slice.length ? await User.find({ _id: { $in: slice.map((p) => toOid(p.userId)) } }, 'name avatar', { lean: true }) : [];
        const names = new Map(users.map((u) => [String(u._id), { name: u.name ?? null, avatar: u.avatar ?? null }]));
        const catalogue = new Map(permissionCatalogue().permissions.map((p) => [p.key, p.label]));
        const word = (k: string) => catalogue.get(k) ?? k;
        await this.audit(companyId, actor, 'impact', { change: req.change.kind, totals });
        return {
            simulationOnly: true as const, notice: SIMULATION_NOTICE,
            basis: 'ORGANIZATION_LAYER',
            note: 'Organization policies and individual revokes, as the policy preview evaluates them. Company Admins are not included. Module Access and record confidentiality still apply to each request.',
            rollout: { organizationPermissions: label(OrgPermissionEngine.mode(companyId)) },
            totals,
            restricted: [...restricted.entries()].map(([permission, count]) => ({ permission, label: word(permission), count })).sort((x, y) => y.count - x.count).slice(0, 20),
            unresolved: [...unresolved.entries()].map(([code, count]) => ({ code, count })),
            items: slice.map((p) => ({
                companyMemberId: p.companyMemberId, name: names.get(p.userId)?.name ?? null, avatar: names.get(p.userId)?.avatar ?? null, leader: p.leader,
                gained: p.gained.map(word), lost: p.lost.map(word), scopeChanged: p.scopeChanged.map(word), conflicts: p.conflicts.map(word), notes: p.notes,
            })),
            pagination: { page, limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / limit)), hasNextPage: page * limit < filtered.length },
            generatedAt: new Date().toISOString(),
        };
    }

    private static async audit(companyId: string, actor: { userId: string; role: string }, kind: string, metadata: Record<string, unknown>) {
        const [{ AuditLogService }, { AuditAction }] = await Promise.all([import('../../audit-logs/audit-log.service.js'), import('../../audit-logs/audit-log.types.js')]);
        await AuditLogService.log({
            action: AuditAction.ORG_PERMISSION_SIMULATED, actorId: actor.userId, actorRole: actor.role, companyId,
            description: `Permission simulation (${kind}); nothing was changed`, metadata: { kind, ...metadata },
        } as any).catch(() => undefined);
    }
}

export default PermissionSimulatorService;
