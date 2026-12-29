/**
 * Organization permission policy management (ORG 5E): drafts, validation, impact preview,
 * atomic publication, restoration, history, templates, copy and bulk changes.
 *
 * - Every operation is bound to the session's company; ids from the request are checked against
 *   that company's records (a department or team of another company is "not found").
 * - Drafts never affect authorization. Publishing turns the target's draft into its next
 *   revision and archives the previous one, in one transaction guarded by the company revision
 *   (OrgPermissionState) and the draft's own version: a stale preview or a concurrent edit is
 *   refused with 409 and nothing is written.
 * - Restoring a revision publishes a NEW revision with the old rules; history is never rewritten.
 * - The impact preview runs the same resolver as authorization (org-permission-resolver.ts) over
 *   the company's organizational facts, read in a fixed number of queries.
 */
import mongoose, { ClientSession, Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { User } from '../../users/user.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { isAdminRoleName } from '../../permissions/effective-permissions';
import { getRuleMode } from '../../access-control/access-rules';
import { MembershipPermissionService } from '../../access-control/membership-permissions.service';
import { OrgPermissionPolicy, OrgPermissionState, OrgPermissionTemplate } from './org-permission.models';
import {
    ORG_EDITABLE_PERMISSIONS,
    ORG_INTEGRATIONS,
    ORG_PERMISSIONS_RULE,
    isOrgCapability,
    orgPermissionCatalogue,
    resolveOptionsFor,
    unsupportedRules,
    widestScope,
} from './org-permission-catalogue';
import { OrgPermissionEngine } from './org-permission-engine';
import {
    buildPaths,
    departmentChain,
    holdGeneral,
    parentLayersOf,
    resolveLayers,
    resolveOrg,
    usesClosest,
    type DepartmentNodeLite,
} from './org-permission-resolver';
import {
    DEPARTMENT_POSITIONS,
    ORG_POSITIONS,
    OrgPrecedence,
    OrgPath,
    OrgPosition,
    PolicyRule,
    PolicySet,
    PolicyTargetRef,
    PositionContext,
    ResourceScope,
    StoredPolicyTarget,
    TEAM_POSITIONS_ORG,
    scopeRank,
    targetKeyOf,
} from './org-permission.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const isObjectId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

export const fail = (status: number, message: string, code: string, extra?: Record<string, unknown>) =>
    new AppError(message, status, { code, ...(extra ?? {}) });

export interface PolicyActor {
    userId: string;
    companyId: string;
}

export interface RuleInput {
    permission: string;
    state: 'ALLOW' | 'DENY' | 'INHERIT';
    scope?: ResourceScope | null;
}

/** The target as the request names it (validated by org-permission.validator.ts). */
export interface TargetInput {
    targetType: StoredPolicyTarget;
    targetId?: string | null;
    position?: OrgPosition | null;
    contextType?: PositionContext | null;
    /**
     * ORG 6C: the department the screen selected the team from (team targets and team position
     * targets). Checked against the team's actual department: 'NONE' = a team without department
     * (legacy view). Never stored: policies stay keyed by the team id.
     */
    departmentContext?: string | null;
}

export interface TargetInfo {
    ref: PolicyTargetRef;
    key: string;
    label: string;
    /** A synthetic path for the editor (inherited values): where this target sits. */
    path: OrgPath | null;
    departmentId: string | null;
    teamId: string | null;
}

const POSITION_LABELS: Record<OrgPosition, string> = {
    HEAD: 'Department Head',
    ASSISTANT_HEAD: 'Assistant Head',
    TEAM_LEAD: 'Team Lead',
    TEAM_OPERATOR: 'Team Operator',
    MEMBER: 'Member',
};

/** Rules as stored: INHERIT is the absence of a rule; DENY has no scope. Sorted for stable diffs. */
export function normalizeRules(rules: RuleInput[]): PolicyRule[] {
    const byKey = new Map<string, PolicyRule>();
    for (const rule of rules) {
        if (rule.state === 'INHERIT') { byKey.delete(rule.permission); continue; }
        byKey.set(rule.permission, { permission: rule.permission, state: rule.state, scope: rule.state === 'ALLOW' ? (rule.scope ?? null) : null });
    }
    return [...byKey.values()].sort((a, b) => a.permission.localeCompare(b.permission));
}

const rulesOf = (doc: any): PolicyRule[] => (doc?.rules ?? []).map((r: any) => ({ permission: r.permission, state: r.state, scope: r.scope ?? null }));

/** Differences between two rule lists, by permission. */
export function diffRules(before: PolicyRule[], after: PolicyRule[]): Array<{ permission: string; before: PolicyRule | null; after: PolicyRule | null }> {
    const a = new Map(before.map((r) => [r.permission, r]));
    const b = new Map(after.map((r) => [r.permission, r]));
    const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
    return keys
        .filter((key) => JSON.stringify(a.get(key) ?? null) !== JSON.stringify(b.get(key) ?? null))
        .map((key) => ({ permission: key, before: a.get(key) ?? null, after: b.get(key) ?? null }));
}

export class OrgPermissionPolicyService {
    // ── Targets ──────────────────────────────────────────────────────────────────────

    static async resolveTarget(companyId: string, input: TargetInput): Promise<TargetInfo> {
        const company = toOid(companyId);
        const tree = await this.departmentTree(companyId);
        const nameOf = async (departmentId: string) => ((await Department.findOne({ _id: toOid(departmentId), companyId: company }, 'name', { lean: true })) as any)?.name ?? 'Department';
        switch (input.targetType) {
            case 'COMPANY':
                return { ref: { targetType: 'COMPANY', targetId: null, position: null, contextType: null }, key: 'COMPANY', label: 'Company', path: null, departmentId: null, teamId: null };
            case 'DEPARTMENT':
            case 'SUB_DEPARTMENT': {
                const id = String(input.targetId ?? '');
                const node = isObjectId(id) ? tree.get(id) : undefined;
                if (!node || node.status === 'ARCHIVED') throw fail(404, 'Department not found', 'TARGET_NOT_FOUND');
                const chain = departmentChain(id, tree, false) ?? [id];
                const targetType: StoredPolicyTarget = node.parentId ? 'SUB_DEPARTMENT' : 'DEPARTMENT';
                const ref: PolicyTargetRef = { targetType, targetId: id, position: null, contextType: null };
                return { ref, key: targetKeyOf(ref), label: await nameOf(id), path: { kind: 'DEPARTMENT', departmentChain: chain, teamId: null, position: 'MEMBER' }, departmentId: id, teamId: null };
            }
            case 'TEAM': {
                const id = String(input.targetId ?? '');
                const team: any = isObjectId(id) ? await Team.findOne({ _id: toOid(id), companyId: company }, 'name organizationDepartmentId isArchived', { lean: true }) : null;
                if (!team || team.isArchived) throw fail(404, 'Team not found', 'TARGET_NOT_FOUND');
                const deptId = team.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
                const chain = deptId ? (departmentChain(deptId, tree, false) ?? []) : [];
                // ORG 6C: the team must belong to the department it was selected from (or its subtree).
                if (input.departmentContext) {
                    const ok = input.departmentContext === 'NONE' ? !deptId : chain.includes(input.departmentContext);
                    if (!ok) throw fail(409, 'This team no longer belongs to the selected department. Reload the team list.', 'TEAM_DEPARTMENT_MISMATCH', { departmentId: deptId });
                }
                const ref: PolicyTargetRef = { targetType: 'TEAM', targetId: id, position: null, contextType: null };
                return { ref, key: targetKeyOf(ref), label: team.name, path: { kind: 'TEAM', departmentChain: chain, teamId: id, position: 'MEMBER' }, departmentId: deptId, teamId: id };
            }
            case 'ORGANIZATION_POSITION': {
                const position = input.position as OrgPosition;
                const contextType = (input.contextType ?? 'COMPANY') as PositionContext;
                if (!ORG_POSITIONS.includes(position)) throw fail(400, 'Unknown position', 'INVALID_POSITION');
                if (contextType === 'COMPANY') {
                    const ref: PolicyTargetRef = { targetType: 'ORGANIZATION_POSITION', targetId: null, position, contextType };
                    const kind = DEPARTMENT_POSITIONS.includes(position) && position !== 'MEMBER' ? 'DEPARTMENT' : 'TEAM';
                    return { ref, key: targetKeyOf(ref), label: `${POSITION_LABELS[position]} (company)`, path: { kind, departmentChain: [], teamId: null, position }, departmentId: null, teamId: null };
                }
                if (contextType === 'DEPARTMENT') {
                    const base = await this.resolveTarget(companyId, { targetType: 'DEPARTMENT', targetId: input.targetId });
                    const ref: PolicyTargetRef = { targetType: 'ORGANIZATION_POSITION', targetId: base.ref.targetId, position, contextType };
                    const kind = DEPARTMENT_POSITIONS.includes(position) && position !== 'MEMBER' ? 'DEPARTMENT' : 'TEAM';
                    return { ref, key: targetKeyOf(ref), label: `${POSITION_LABELS[position]} · ${base.label}`, path: { kind, departmentChain: base.path!.departmentChain, teamId: null, position }, departmentId: base.departmentId, teamId: null };
                }
                if (!TEAM_POSITIONS_ORG.includes(position)) throw fail(400, 'This position does not exist in teams', 'INVALID_POSITION');
                const base = await this.resolveTarget(companyId, { targetType: 'TEAM', targetId: input.targetId, departmentContext: input.departmentContext });
                const ref: PolicyTargetRef = { targetType: 'ORGANIZATION_POSITION', targetId: base.ref.targetId, position, contextType: 'TEAM' };
                return { ref, key: targetKeyOf(ref), label: `${POSITION_LABELS[position]} · ${base.label}`, path: { ...base.path!, position }, departmentId: base.departmentId, teamId: base.teamId };
            }
        }
        throw fail(400, 'Unknown policy target', 'INVALID_TARGET');
    }

    private static async departmentTree(companyId: string): Promise<Map<string, DepartmentNodeLite>> {
        return OrgPermissionEngine.departments(companyId);
    }

    // ── Reads ────────────────────────────────────────────────────────────────────────

    /**
     * One target for the editor: published and draft rules, and for every editable permission
     * what the parents decide (inherited value, lock by a parent DENY, scope ceiling).
     */
    static async view(companyId: string, input: TargetInput) {
        const target = await this.resolveTarget(companyId, input);
        const [set, published, draft] = await Promise.all([
            OrgPermissionEngine.policySet(companyId),
            OrgPermissionPolicy.findOne({ companyId: toOid(companyId), targetKey: target.key, status: 'PUBLISHED' }).lean(),
            OrgPermissionPolicy.findOne({ companyId: toOid(companyId), targetKey: target.key, status: 'DRAFT' }).lean(),
        ]);
        const draftRules = draft ? rulesOf(draft) : null;
        const publishedRules = published ? rulesOf(published) : [];
        const working = new Map((draftRules ?? publishedRules).map((r) => [r.permission, r]));
        const permissions = ORG_EDITABLE_PERMISSIONS.map((permission) => {
            const widest = widestScope(permission);
            const inherited = target.key === 'COMPANY' ? { state: 'NONE' as const, scope: null, origin: null } : this.inheritedFor(set, target, permission);
            const own = working.get(permission) ?? null;
            // Closest setting wins: a wider level never locks a closer one.
            const closest = usesClosest(set, resolveOptionsFor(permission));
            const locked = !closest && inherited.state === 'DENY';
            const ceiling: ResourceScope = !closest && inherited.state === 'ALLOW' && inherited.scope ? inherited.scope : widest;
            let effectiveState: 'ALLOW' | 'DENY' | 'NONE' = inherited.state;
            let effectiveScope: ResourceScope | null = inherited.scope;
            if (!locked && own) {
                effectiveState = own.state === 'DENY' ? 'DENY' : 'ALLOW';
                effectiveScope = own.state === 'ALLOW' ? (scopeRank(own.scope ?? widest) <= scopeRank(ceiling) ? (own.scope ?? ceiling) : ceiling) : null;
            }
            return {
                permission,
                rule: own,
                inherited: { state: inherited.state, scope: inherited.scope, from: inherited.origin?.targetKey ?? null },
                locked,
                lockedBy: locked ? inherited.origin?.targetKey ?? null : null,
                scopeCeiling: ceiling,
                effective: { state: effectiveState, scope: effectiveScope },
                // A rule that the lock or the ceiling will change, shown before publishing.
                warning: own && locked && own.state === 'ALLOW' ? 'PARENT_DENY' as const
                    : own?.state === 'ALLOW' && own.scope && scopeRank(own.scope) > scopeRank(ceiling) ? 'SCOPE_NARROWED' as const : null,
            };
        });
        const labels = await this.keyLabels(companyId, [...new Set(permissions.flatMap((p) => [p.inherited.from, p.lockedBy]).filter(Boolean) as string[])]);
        return {
            target: { ...target.ref, key: target.key, label: target.label },
            rolloutMode: getRuleMode(ORG_PERMISSIONS_RULE, companyId),
            enforced: OrgPermissionEngine.mode(companyId) === 'enforce',
            companyRevision: set.companyRevision,
            precedence: set.closest ? 'CLOSEST' as const : 'DENY_WINS' as const,
            published: published ? this.policySummary(published) : null,
            draft: draft ? { ...this.policySummary(draft), draftVersion: (draft as any).draftVersion, baseRevision: (draft as any).baseRevision, outdated: (draft as any).baseRevision !== ((published as any)?.revision ?? 0) } : null,
            permissions,
            labels,
        };
    }

    /** What the levels above a target give for one permission. */
    static inheritedFor(set: PolicySet, target: Pick<TargetInfo, 'path' | 'key'>, permission: string) {
        const closest = usesClosest(set, resolveOptionsFor(permission));
        return resolveLayers(parentLayersOf(set, target.path, target.key, closest), permission, widestScope(permission), closest);
    }

    private static policySummary(doc: any) {
        return {
            id: String(doc._id),
            status: doc.status,
            revision: doc.revision,
            rules: rulesOf(doc),
            changeReason: doc.changeReason ?? null,
            publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : null,
            publishedBy: doc.publishedBy ? String(doc.publishedBy) : null,
            updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
            restoredFromRevision: doc.restoredFromRevision ?? null,
        };
    }

    /** Readable names for target keys (departments and teams of this company only). */
    static async keyLabels(companyId: string, keys: string[]): Promise<Record<string, string>> {
        const deptIds = new Set<string>();
        const teamIds = new Set<string>();
        for (const key of keys) {
            const parts = key.split(':');
            if (parts[0] === 'DEPARTMENT') deptIds.add(parts[1]);
            if (parts[0] === 'TEAM') teamIds.add(parts[1]);
            if (parts[0] === 'POSITION' && parts[1] === 'DEPARTMENT') deptIds.add(parts[2]);
            if (parts[0] === 'POSITION' && parts[1] === 'TEAM') teamIds.add(parts[2]);
        }
        const [depts, teams] = await Promise.all([
            deptIds.size ? Department.find({ companyId: toOid(companyId), _id: { $in: [...deptIds].filter(isObjectId).map(toOid) } }, 'name', { lean: true }) : [],
            teamIds.size ? Team.find({ companyId: toOid(companyId), _id: { $in: [...teamIds].filter(isObjectId).map(toOid) } }, 'name', { lean: true }) : [],
        ]);
        const dn = new Map((depts as any[]).map((d) => [String(d._id), d.name]));
        const tn = new Map((teams as any[]).map((t) => [String(t._id), t.name]));
        const out: Record<string, string> = {};
        for (const key of keys) {
            const parts = key.split(':');
            if (key === 'COMPANY') out[key] = 'Company';
            else if (parts[0] === 'DEPARTMENT') out[key] = dn.get(parts[1]) ?? 'Department';
            else if (parts[0] === 'TEAM') out[key] = tn.get(parts[1]) ?? 'Team';
            else if (parts[0] === 'POSITION') {
                const position = POSITION_LABELS[parts[3] as OrgPosition] ?? parts[3];
                const where = parts[1] === 'COMPANY' ? 'company' : parts[1] === 'DEPARTMENT' ? dn.get(parts[2]) ?? 'Department' : tn.get(parts[2]) ?? 'Team';
                out[key] = `${position} · ${where}`;
            }
        }
        return out;
    }

    /** Overview tab: counts and status. */
    static async overview(companyId: string) {
        const company = toOid(companyId);
        const [counts, drafts, state, templates] = await Promise.all([
            OrgPermissionPolicy.aggregate([{ $match: { companyId: company, status: 'PUBLISHED' } }, { $group: { _id: '$targetType', count: { $sum: 1 }, rules: { $sum: { $size: '$rules' } } } }]),
            OrgPermissionPolicy.find({ companyId: company, status: 'DRAFT' }, 'targetKey targetType updatedAt updatedBy rules', { lean: true }).sort({ updatedAt: -1 }).limit(50),
            OrgPermissionState.findOne({ companyId: company }).lean(),
            OrgPermissionTemplate.countDocuments({ companyId: company, isArchived: false }),
        ]);
        const catalogue = orgPermissionCatalogue(companyId);
        const labels = await this.keyLabels(companyId, (drafts as any[]).map((d) => d.targetKey));
        return {
            rolloutMode: catalogue.rolloutMode,
            enforced: OrgPermissionEngine.mode(companyId) === 'enforce',
            companyRevision: (state as any)?.revision ?? 0,
            precedence: (state as any)?.precedence === 'CLOSEST' ? 'CLOSEST' : 'DENY_WINS',
            lastPublishedAt: (state as any)?.lastPublishedAt ? new Date((state as any).lastPublishedAt).toISOString() : null,
            publishedByTarget: Object.fromEntries((counts as any[]).map((c) => [c._id, { policies: c.count, rules: c.rules }])),
            drafts: (drafts as any[]).map((d) => ({ key: d.targetKey, label: labels[d.targetKey] ?? d.targetKey, targetType: d.targetType, rules: (d.rules ?? []).length, updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null })),
            templates,
            permissions: {
                editable: catalogue.permissions.filter((p) => p.availability !== 'READ_ONLY').length,
                readOnly: catalogue.permissions.filter((p) => p.availability === 'READ_ONLY').length,
            },
        };
    }

    /** All targets that have a published policy or a draft (for the lists in each tab). */
    static async targets(companyId: string) {
        const rows: any[] = await OrgPermissionPolicy.find({ companyId: toOid(companyId), status: { $in: ['PUBLISHED', 'DRAFT'] } }, 'targetKey targetType targetId position contextType status revision rules', { lean: true });
        const labels = await this.keyLabels(companyId, rows.map((r) => r.targetKey));
        const byKey = new Map<string, any>();
        for (const r of rows) {
            const entry = byKey.get(r.targetKey) ?? { key: r.targetKey, label: labels[r.targetKey] ?? r.targetKey, targetType: r.targetType, targetId: r.targetId ? String(r.targetId) : null, position: r.position ?? null, contextType: r.contextType ?? null, publishedRevision: null, publishedRules: 0, hasDraft: false };
            if (r.status === 'PUBLISHED') { entry.publishedRevision = r.revision; entry.publishedRules = (r.rules ?? []).length; }
            else entry.hasDraft = true;
            byKey.set(r.targetKey, entry);
        }
        return [...byKey.values()];
    }

    // ── Validation ───────────────────────────────────────────────────────────────────

    /** Unsupported keys and scopes are refused; locks and narrowed scopes are reported. */
    static async validate(companyId: string, input: TargetInput, rules: RuleInput[]) {
        const target = await this.resolveTarget(companyId, input);
        const unsupported = unsupportedRules(rules.filter((r) => r.state !== 'INHERIT'));
        const set = await OrgPermissionEngine.policySet(companyId);
        const conflicts: Array<{ permission: string; type: 'PARENT_DENY' | 'SCOPE_NARROWED'; by: string | null; ceiling?: ResourceScope }> = [];
        for (const rule of normalizeRules(rules)) {
            if (!ORG_INTEGRATIONS[rule.permission] || target.key === 'COMPANY') continue;
            if (usesClosest(set, resolveOptionsFor(rule.permission))) continue; // the closer setting simply wins
            const inherited = this.inheritedFor(set, target, rule.permission);
            if (inherited.state === 'DENY' && rule.state === 'ALLOW') conflicts.push({ permission: rule.permission, type: 'PARENT_DENY', by: inherited.origin?.targetKey ?? null });
            if (inherited.state === 'ALLOW' && rule.state === 'ALLOW' && rule.scope && inherited.scope && scopeRank(rule.scope) > scopeRank(inherited.scope)) {
                conflicts.push({ permission: rule.permission, type: 'SCOPE_NARROWED', by: inherited.origin?.targetKey ?? null, ceiling: inherited.scope });
            }
        }
        return { valid: unsupported.length === 0, unsupported, conflicts, target };
    }

    // ── Drafts ───────────────────────────────────────────────────────────────────────

    /**
     * Creates or replaces the target's draft. `expectedDraftVersion`: null when the editor had no
     * draft (refused if one appeared meanwhile), else the version it edited.
     */
    static async saveDraft(actor: PolicyActor, input: TargetInput, rules: RuleInput[], expectedDraftVersion: number | null, reason: string | null) {
        const { valid, unsupported, target } = await this.validate(actor.companyId, input, rules);
        if (!valid) throw fail(400, 'Some permissions cannot be configured in organization policies.', 'UNSUPPORTED_PERMISSIONS', { unsupported });
        const company = toOid(actor.companyId);
        const normalized = normalizeRules(rules);
        const published: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'PUBLISHED' }, 'revision rules', { lean: true });
        const baseRevision = published?.revision ?? 0;
        const now = new Date();
        let doc: any;
        if (expectedDraftVersion === null) {
            try {
                doc = await OrgPermissionPolicy.create({
                    companyId: company, targetType: target.ref.targetType, targetId: target.ref.targetId ? toOid(target.ref.targetId) : null,
                    position: target.ref.position, contextType: target.ref.contextType, targetKey: target.key, status: 'DRAFT',
                    revision: baseRevision + 1, baseRevision, draftVersion: 1, rules: normalized,
                    createdBy: toOid(actor.userId), updatedBy: toOid(actor.userId), changeReason: reason,
                });
            } catch (error: any) {
                if (error?.code === 11000) throw fail(409, 'Someone else started a draft for this policy. Reload it and make your change again.', 'DRAFT_CONFLICT');
                throw error;
            }
        } else {
            doc = await OrgPermissionPolicy.findOneAndUpdate(
                { companyId: company, targetKey: target.key, status: 'DRAFT', draftVersion: expectedDraftVersion },
                { $set: { rules: normalized, updatedBy: toOid(actor.userId), changeReason: reason, baseRevision, revision: baseRevision + 1, updatedAt: now }, $inc: { draftVersion: 1 } },
                { new: true, lean: true },
            );
            if (!doc) throw fail(409, 'This draft was changed by someone else. Reload it and make your change again.', 'DRAFT_CONFLICT');
        }
        return { draftVersion: doc.draftVersion, baseRevision, rules: normalized, changes: diffRules(published ? rulesOf(published) : [], normalized), target };
    }

    static async discardDraft(actor: PolicyActor, input: TargetInput, expectedDraftVersion: number) {
        const target = await this.resolveTarget(actor.companyId, input);
        const removed = await OrgPermissionPolicy.findOneAndDelete({ companyId: toOid(actor.companyId), targetKey: target.key, status: 'DRAFT', draftVersion: expectedDraftVersion }).lean();
        if (!removed) throw fail(409, 'This draft was changed or removed by someone else. Reload it.', 'DRAFT_CONFLICT');
        return { target, rules: rulesOf(removed) };
    }

    /** Changes applied to several targets' drafts (bulk, copy, templates). Each draft saved separately. */
    static async applyToTargets(actor: PolicyActor, inputs: TargetInput[], build: (current: PolicyRule[]) => RuleInput[], reason: string | null) {
        const results: Array<{ key: string; label: string; ok: boolean; code?: string; message?: string; draftVersion?: number }> = [];
        for (const input of inputs) {
            try {
                const target = await this.resolveTarget(actor.companyId, input);
                const draft: any = await OrgPermissionPolicy.findOne({ companyId: toOid(actor.companyId), targetKey: target.key, status: { $in: ['DRAFT', 'PUBLISHED'] } }).sort({ status: 1 }).lean();
                // status 'DRAFT' sorts before 'PUBLISHED': the draft when there is one.
                const current = draft ? rulesOf(draft) : [];
                const expected = draft?.status === 'DRAFT' ? draft.draftVersion : null;
                const saved = await this.saveDraft(actor, input, build(current), expected, reason);
                results.push({ key: target.key, label: target.label, ok: true, draftVersion: saved.draftVersion });
            } catch (error: any) {
                results.push({ key: input.targetType, label: String(input.targetId ?? input.targetType), ok: false, code: error?.errors?.code ?? 'FAILED', message: error?.message });
            }
        }
        return results;
    }

    static async bulk(actor: PolicyActor, inputs: TargetInput[], changes: RuleInput[], reason: string | null) {
        const unsupported = unsupportedRules(changes.filter((c) => c.state !== 'INHERIT'));
        if (unsupported.length) throw fail(400, 'Some permissions cannot be configured in organization policies.', 'UNSUPPORTED_PERMISSIONS', { unsupported });
        return this.applyToTargets(actor, inputs, (current) => [...current, ...changes], reason);
    }

    /** Copies the source's rules (published, or its draft) into drafts of the targets. Rules only. */
    static async copy(actor: PolicyActor, source: TargetInput, inputs: TargetInput[], fromDraft: boolean, reason: string | null) {
        const target = await this.resolveTarget(actor.companyId, source);
        const doc: any = await OrgPermissionPolicy.findOne({ companyId: toOid(actor.companyId), targetKey: target.key, status: fromDraft ? 'DRAFT' : 'PUBLISHED' }).lean();
        if (!doc) throw fail(404, fromDraft ? 'The source has no draft to copy' : 'The source has no published policy to copy', 'SOURCE_EMPTY');
        const rules = rulesOf(doc).filter((r) => ORG_INTEGRATIONS[r.permission]);
        return this.applyToTargets(actor, inputs.filter((i) => targetKeyOf({ targetType: i.targetType, targetId: i.targetId ?? null, position: i.position ?? null, contextType: i.contextType ?? null }) !== target.key), () => rules, reason);
    }

    // ── Impact preview ──────────────────────────────────────────────────────────────

    /** Organizational facts of the whole company in a fixed number of queries. */
    /** Also used, read only, by the permission simulator's bulk impact (ORG 11E). */
    static async companyFacts(companyId: string) {
        const company = toOid(companyId);
        const [tree, members, deptMemberships, teams, positions] = await Promise.all([
            this.departmentTree(companyId),
            CompanyMember.find({ companyId: company, status: 'ACTIVE' }, '_id userId memberType revokedPermissions', { lean: true }),
            // ORG 7E: SUSPENDED memberships too (they give no path, and remove department-derived team access).
            DepartmentMembership.find({ companyId: company, status: { $in: ['ACTIVE', 'SUSPENDED'] } }, 'companyMemberId departmentId organizationalPosition isPrimary status', { lean: true }),
            Team.find({ companyId: company, isArchived: { $ne: true }, isActive: { $ne: false } }, '_id name leadId memberIds organizationDepartmentId', { lean: true }),
            TeamMembership.find({ companyId: company, status: 'ACTIVE', position: 'TEAM_OPERATOR' }, 'companyMemberId teamId position', { lean: true }),
        ]);
        // Company Admins are never subject to organization policies: excluded from the impact.
        // ORG 6I: an admin account counts as admin here only when it is an admin OF THIS company
        // (CompanyActorService, as authorization decides), not because of its account role alone.
        const accounts: any[] = (members as any[]).length
            ? await User.find({ _id: { $in: (members as any[]).map((m) => m.userId) } }, 'role companyId').populate('role', 'name').lean()
            : [];
        const adminCandidates = accounts.filter((a) => isAdminRoleName(typeof a.role === 'string' ? a.role : a.role?.name));
        const { CompanyActorService } = await import('../../access-control/actor.service.js');
        const resolved = await Promise.all(adminCandidates.map(async (a) => {
            try {
                const actor = await CompanyActorService.resolve(a, companyId);
                return actor.hasAccess && isAdminRoleName(actor.role) ? String(a._id) : null;
            } catch {
                return String(a._id); // as before: an admin account stays excluded when the check fails
            }
        }));
        const adminUsers = new Set(resolved.filter((id): id is string => Boolean(id)));
        const deptByMember = new Map<string, Array<{ departmentId: string; position: string | null; isPrimary: boolean }>>();
        const suspendedByMember = new Map<string, Set<string>>();
        for (const m of deptMemberships as any[]) {
            if (m.status === 'SUSPENDED') {
                (suspendedByMember.get(String(m.companyMemberId)) ?? suspendedByMember.set(String(m.companyMemberId), new Set()).get(String(m.companyMemberId))!).add(String(m.departmentId));
                continue;
            }
            const list = deptByMember.get(String(m.companyMemberId)) ?? [];
            list.push({ departmentId: String(m.departmentId), position: m.organizationalPosition ?? null, isPrimary: Boolean(m.isPrimary) });
            deptByMember.set(String(m.companyMemberId), list);
        }
        const teamsByUser = new Map<string, Array<{ id: string; leadId: string | null; memberIds: string[]; departmentId: string | null }>>();
        for (const t of teams as any[]) {
            const lite = { id: String(t._id), leadId: t.leadId ? String(t.leadId) : null, memberIds: (t.memberIds ?? []).map(String), departmentId: t.organizationDepartmentId ? String(t.organizationDepartmentId) : null };
            for (const uid of new Set([...(lite.leadId ? [lite.leadId] : []), ...lite.memberIds])) {
                const list = teamsByUser.get(uid) ?? [];
                list.push(lite);
                teamsByUser.set(uid, list);
            }
        }
        const positionsByMember = new Map<string, Map<string, string>>();
        for (const p of positions as any[]) {
            const map = positionsByMember.get(String(p.companyMemberId)) ?? new Map<string, string>();
            map.set(String(p.teamId), String(p.position));
            positionsByMember.set(String(p.companyMemberId), map);
        }
        const people = (members as any[])
            .filter((m) => !adminUsers.has(String(m.userId)))
            .map((m) => {
                const userId = String(m.userId);
                const paths = buildPaths({
                    userId,
                    departmentMemberships: deptByMember.get(String(m._id)) ?? [],
                    suspendedDepartmentIds: suspendedByMember.get(String(m._id)),
                    teams: teamsByUser.get(userId) ?? [],
                    teamPositions: positionsByMember.get(String(m._id)) ?? new Map(),
                    tree,
                });
                return { userId, companyMemberId: String(m._id), isClient: m.memberType === 'CLIENT', revoked: new Set<string>(m.revokedPermissions ?? []), paths };
            });
        return { tree, people, teams: teams as any[] };
    }

    /** Whether a person's paths reach a target (who a target's change can affect). */
    static reaches(target: TargetInfo, paths: OrgPath[]): boolean {
        const { ref } = target;
        if (ref.targetType === 'COMPANY') return true;
        return paths.some((path) => {
            if (ref.targetType === 'DEPARTMENT' || ref.targetType === 'SUB_DEPARTMENT') return path.departmentChain.includes(ref.targetId!);
            if (ref.targetType === 'TEAM') return path.teamId === ref.targetId;
            if (path.position !== ref.position) return false;
            if (ref.contextType === 'COMPANY') return true;
            if (ref.contextType === 'DEPARTMENT') return path.departmentChain.includes(ref.targetId!);
            return path.teamId === ref.targetId;
        });
    }

    /** The widest scope among grants (summary of a general decision). */
    static summaryOf(set: PolicySet, paths: OrgPath[], permission: string) {
        const decision = resolveOrg(set, paths, permission, widestScope(permission), resolveOptionsFor(permission));
        const hold = holdGeneral(decision);
        const widest = decision.grants.reduce<ResourceScope | null>((acc, g) => (!acc || scopeRank(g.scope) > scopeRank(acc) ? g.scope : acc), null);
        return { hold, scope: widest };
    }

    /**
     * What publishing the target's draft (or `rules`, or restoring a revision) would change, with
     * the same resolver authorization uses. Counts are exact; people are listed up to `sample`.
     */
    static async preview(companyId: string, input: TargetInput, opts: { rules?: PolicyRule[]; sample?: number } = {}) {
        const target = await this.resolveTarget(companyId, input);
        const company = toOid(companyId);
        const [set, draft, published] = await Promise.all([
            OrgPermissionEngine.policySet(companyId),
            OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'DRAFT' }).lean(),
            OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'PUBLISHED' }).lean(),
        ]);
        const nextRules = opts.rules ?? (draft ? rulesOf(draft) : null);
        if (!nextRules) throw fail(404, 'There is no draft to preview for this policy', 'NO_DRAFT');
        const currentRules = published ? rulesOf(published) : [];
        const changes = diffRules(currentRules, nextRules);
        const unsupported = unsupportedRules(nextRules);

        // The published set with this target replaced.
        const docs = [...set.byKey.values()].filter((p) => p.key !== target.key).map((p) => ({
            _id: p.id, targetKey: p.key, revision: p.revision, rules: [...p.rules.values()],
            targetType: p.ref.targetType, targetId: p.ref.targetId, position: p.ref.position, contextType: p.ref.contextType,
        }));
        docs.push({ _id: 'preview', targetKey: target.key, revision: ((published as any)?.revision ?? 0) + 1, rules: nextRules, targetType: target.ref.targetType, targetId: target.ref.targetId, position: target.ref.position, contextType: target.ref.contextType } as any);
        const nextSet = OrgPermissionEngine.policySetFrom(companyId, set.companyRevision, docs, set.closest);

        const facts = await this.companyFacts(companyId);
        // Closest setting wins: people with their own setting are not touched by a group's.
        const ownSettings = set.closest ? await MembershipPermissionService.statesFor(companyId, facts.people.map((p) => p.userId)) : null;
        const changed = changes.map((c) => c.permission).filter((p) => ORG_INTEGRATIONS[p]);
        const sample = Math.min(opts.sample ?? 25, 100);
        const granted = new Map<string, number>();
        const removed = new Map<string, number>();
        const scopeChanged = new Map<string, number>();
        const individualConflicts = new Map<string, number>();
        const people: Array<{ userId: string; gains: string[]; losses: string[]; scopeChanges: string[] }> = [];
        const affectedTeams = new Set<string>();
        const affectedDepartments = new Set<string>();
        let affected = 0;
        let reached = 0;
        for (const person of facts.people) {
            if (!this.reaches(target, person.paths)) continue;
            reached++;
            const gains: string[] = [];
            const losses: string[] = [];
            const scopes: string[] = [];
            const own = ownSettings?.get(person.userId);
            for (const permission of changed) {
                if (own && !isOrgCapability(permission) && (own.granted.includes(permission) || own.revoked.includes(permission))) continue;
                const before = this.summaryOf(set, person.paths, permission);
                const after = this.summaryOf(nextSet, person.paths, permission);
                const blocked = person.revoked.has(permission) || (person.isClient && after.hold === 'HELD');
                if (before.hold !== 'HELD' && after.hold === 'HELD') { if (blocked) individualConflicts.set(permission, (individualConflicts.get(permission) ?? 0) + 1); else { gains.push(permission); granted.set(permission, (granted.get(permission) ?? 0) + 1); } }
                else if (before.hold === 'HELD' && after.hold !== 'HELD') { losses.push(permission); removed.set(permission, (removed.get(permission) ?? 0) + 1); }
                else if (before.hold === 'NONE' && after.hold === 'NOT_HELD') { losses.push(permission); removed.set(permission, (removed.get(permission) ?? 0) + 1); }
                else if (before.hold === 'HELD' && after.hold === 'HELD' && before.scope !== after.scope) { scopes.push(permission); scopeChanged.set(permission, (scopeChanged.get(permission) ?? 0) + 1); }
            }
            if (gains.length || losses.length || scopes.length) {
                affected++;
                for (const path of person.paths) {
                    if (path.teamId) affectedTeams.add(path.teamId);
                    path.departmentChain.forEach((d) => affectedDepartments.add(d));
                }
                if (people.length < sample) people.push({ userId: person.userId, gains, losses, scopeChanges: scopes });
            }
        }
        const users: any[] = people.length ? await User.find({ _id: { $in: people.map((p) => toOid(p.userId)) } }, 'name avatar', { lean: true }) : [];
        const names = new Map(users.map((u) => [String(u._id), { name: u.name ?? null, avatar: u.avatar ?? null }]));
        const teamNames = new Map(facts.teams.map((t: any) => [String(t._id), t.name]));
        const deptNames = await Department.find({ companyId: company, _id: { $in: [...affectedDepartments].map(toOid) } }, 'name', { lean: true });
        const parentConflicts = target.key === 'COMPANY' ? [] : nextRules
            .filter((r) => r.state === 'ALLOW' && ORG_INTEGRATIONS[r.permission] && !usesClosest(set, resolveOptionsFor(r.permission)))
            .map((r) => ({ rule: r, inherited: this.inheritedFor(set, target, r.permission) }))
            .filter((x) => x.inherited.state === 'DENY' || (x.inherited.state === 'ALLOW' && x.rule.scope && x.inherited.scope && scopeRank(x.rule.scope) > scopeRank(x.inherited.scope)))
            .map((x) => ({ permission: x.rule.permission, type: x.inherited.state === 'DENY' ? 'PARENT_DENY' : 'SCOPE_NARROWED', by: x.inherited.origin?.targetKey ?? null }));
        return {
            target: { ...target.ref, key: target.key, label: target.label },
            basis: {
                companyRevision: set.companyRevision,
                publishedRevision: (published as any)?.revision ?? 0,
                draftVersion: (draft as any)?.draftVersion ?? null,
            },
            changes,
            unsupported,
            affectedEmployeeCount: affected,
            reachedEmployeeCount: reached,
            affectedDepartments: (deptNames as any[]).map((d) => ({ id: String(d._id), name: d.name })),
            affectedTeams: [...affectedTeams].map((id) => ({ id, name: teamNames.get(id) ?? 'Team' })),
            granted: [...granted].map(([permission, count]) => ({ permission, count })),
            removed: [...removed].map(([permission, count]) => ({ permission, count })),
            scopeChanges: [...scopeChanged].map(([permission, count]) => ({ permission, count })),
            conflicts: [
                ...parentConflicts,
                ...[...individualConflicts].map(([permission, count]) => ({ permission, type: 'INDIVIDUAL_OR_CLIENT_RESTRICTION', count })),
            ],
            people: people.map((p) => ({ ...p, ...(names.get(p.userId) ?? { name: null, avatar: null }) })),
            rolloutMode: getRuleMode(ORG_PERMISSIONS_RULE, companyId),
            enforced: OrgPermissionEngine.mode(companyId) === 'enforce',
            note: 'Organization decisions only. Module Access, the subscription, confidentiality, relationships and individual revocations still apply.',
        };
    }

    // ── Publication and restoration ────────────────────────────────────────────────

    private static async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
        const session = await mongoose.startSession();
        try {
            let result: T | undefined;
            await session.withTransaction(async () => { result = await work(session); });
            return result as T;
        } catch (error: any) {
            if (error?.code === 11000) throw fail(409, 'Another change to permission policies was published at the same time. Reload and try again.', 'PUBLISH_CONFLICT');
            throw error;
        } finally {
            await session.endSession();
        }
    }

    /** Claims the next company revision if it is still `expected`. */
    private static async claimRevision(companyId: string, expected: number, actorId: string, session: ClientSession): Promise<number> {
        const company = toOid(companyId);
        const set = { lastPublishedAt: new Date(), lastPublishedBy: toOid(actorId) };
        if (expected === 0) {
            const existing: any = await OrgPermissionState.findOne({ companyId: company }, 'revision', { session, lean: true });
            if (existing && existing.revision !== 0) throw this.staleError();
            if (!existing) {
                await OrgPermissionState.create([{ companyId: company, revision: 1, ...set }], { session });
                return 1;
            }
        }
        const updated: any = await OrgPermissionState.findOneAndUpdate({ companyId: company, revision: expected }, { $inc: { revision: 1 }, $set: set }, { new: true, session, lean: true });
        if (!updated) throw this.staleError();
        return updated.revision;
    }

    static staleError() {
        return fail(409, 'Permission policies changed after this preview. Review the new preview before publishing.', 'STALE_PREVIEW');
    }

    /**
     * Publishes the target's draft. Requires the preview's basis (company revision and draft
     * version) and explicit confirmation; refused with 409 when anything changed since.
     */
    static async publish(actor: PolicyActor, input: TargetInput, body: { draftVersion: number; companyRevision: number; reason: string | null }) {
        const target = await this.resolveTarget(actor.companyId, input);
        const company = toOid(actor.companyId);
        const preview = await this.preview(actor.companyId, input);
        if (preview.basis.companyRevision !== body.companyRevision || preview.basis.draftVersion !== body.draftVersion) throw this.staleError();
        if (preview.unsupported.length) throw fail(400, 'The draft contains permissions that cannot be configured.', 'UNSUPPORTED_PERMISSIONS', { unsupported: preview.unsupported });
        const impactSummary = {
            affectedEmployees: preview.affectedEmployeeCount,
            granted: preview.granted, removed: preview.removed, scopeChanges: preview.scopeChanges,
            teams: preview.affectedTeams.length, departments: preview.affectedDepartments.length,
        };
        const result = await this.transaction(async (session) => {
            const draft: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'DRAFT', draftVersion: body.draftVersion }, null, { session, lean: true });
            if (!draft) throw fail(409, 'This draft was changed or removed. Reload it and preview again.', 'DRAFT_CONFLICT');
            const current: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'PUBLISHED' }, null, { session, lean: true });
            if ((current?.revision ?? 0) !== draft.baseRevision) throw fail(409, 'A newer revision of this policy was published. Reload the draft before publishing.', 'DRAFT_OUTDATED');
            const companyRevision = await this.claimRevision(actor.companyId, body.companyRevision, actor.userId, session);
            const now = new Date();
            if (current) await OrgPermissionPolicy.updateOne({ _id: current._id, status: 'PUBLISHED' }, { $set: { status: 'ARCHIVED', archivedAt: now } }, { session });
            const revision = (current?.revision ?? 0) + 1;
            await OrgPermissionPolicy.updateOne(
                { _id: draft._id, status: 'DRAFT' },
                { $set: { status: 'PUBLISHED', revision, publishedBy: toOid(actor.userId), publishedAt: now, changeReason: body.reason ?? draft.changeReason ?? null, companyRevision, impactSummary, updatedBy: toOid(actor.userId) } },
                { session },
            );
            return { revision, companyRevision, previous: current ? rulesOf(current) : [], next: rulesOf(draft) };
        });
        OrgPermissionEngine.invalidate(actor.companyId);
        return { ...result, target, impactSummary, preview };
    }

    /**
     * One switch of a department or team (simple switches): publishes the current rules with this one
     * changed, as a normal revision (history and restore work as for any publication). A draft someone
     * is preparing gets the same change, so it stays publishable and does not undo the switch.
     */
    static async publishChange(
        actor: PolicyActor, input: TargetInput, change: RuleInput,
        /** `inside`: the same permission in published policies below the target, changed in the same transaction. */
        body: { companyRevision: number; reason: string; impact: Record<string, unknown>; inside?: Array<{ targetKey: string; change: RuleInput }> },
    ) {
        const target = await this.resolveTarget(actor.companyId, input);
        const inside = body.inside ?? [];
        const all = [change, ...inside.map((i) => i.change)];
        const unsupported = unsupportedRules(all.filter((c) => c.state !== 'INHERIT'));
        if (unsupported.length || all.some((c) => !ORG_INTEGRATIONS[c.permission])) throw fail(400, 'This permission cannot be configured here.', 'UNSUPPORTED_PERMISSIONS', { unsupported });
        const company = toOid(actor.companyId);
        const result = await this.transaction(async (session) => {
            const companyRevision = await this.claimRevision(actor.companyId, body.companyRevision, actor.userId, session);
            const publish = async (ref: PolicyTargetRef, targetKey: string, current: any, one: RuleInput) => {
                const now = new Date();
                const previous = current ? rulesOf(current) : [];
                const rules = normalizeRules([...previous, one]);
                const baseRevision = current?.revision ?? 0;
                const revision = baseRevision + 1;
                if (current) await OrgPermissionPolicy.updateOne({ _id: current._id, status: 'PUBLISHED' }, { $set: { status: 'ARCHIVED', archivedAt: now } }, { session });
                await OrgPermissionPolicy.create([{
                    companyId: company, targetType: ref.targetType, targetId: ref.targetId ? toOid(ref.targetId) : null,
                    position: ref.position, contextType: ref.contextType, targetKey, status: 'PUBLISHED',
                    revision, baseRevision, draftVersion: 0, rules,
                    createdBy: toOid(actor.userId), updatedBy: toOid(actor.userId), publishedBy: toOid(actor.userId), publishedAt: now,
                    changeReason: body.reason, companyRevision, impactSummary: body.impact,
                }], { session });
                const draft: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey, status: 'DRAFT', baseRevision }, null, { session, lean: true });
                if (draft) {
                    await OrgPermissionPolicy.updateOne(
                        { _id: draft._id, status: 'DRAFT' },
                        { $set: { rules: normalizeRules([...rulesOf(draft), one]), baseRevision: revision, revision: revision + 1 }, $inc: { draftVersion: 1 } },
                        { session },
                    );
                }
                return { revision, previous, next: rules };
            };
            const published = (targetKey: string) => OrgPermissionPolicy.findOne({ companyId: company, targetKey, status: 'PUBLISHED' }, null, { session, lean: true }) as any;
            const own = await publish(target.ref, target.key, await published(target.key), change);
            for (const item of inside) {
                const current: any = await published(item.targetKey);
                if (!current) continue;
                const ref = { targetType: current.targetType, targetId: current.targetId ? String(current.targetId) : null, position: current.position ?? null, contextType: current.contextType ?? null } as PolicyTargetRef;
                await publish(ref, item.targetKey, current, item.change);
            }
            return { ...own, companyRevision };
        });
        OrgPermissionEngine.invalidate(actor.companyId);
        return { ...result, target };
    }

    /** How levels combine for the company. Raises the company revision, so every worker re-reads. */
    static async setPrecedence(actor: PolicyActor, precedence: OrgPrecedence, companyRevision: number) {
        const revision = await this.transaction(async (session) => {
            const next = await this.claimRevision(actor.companyId, companyRevision, actor.userId, session);
            await OrgPermissionState.updateOne({ companyId: toOid(actor.companyId) }, { $set: { precedence } }, { session });
            return next;
        });
        OrgPermissionEngine.invalidate(actor.companyId);
        return revision;
    }

    /** Publishes an earlier revision's rules as a new revision (history kept). */
    static async restore(actor: PolicyActor, input: TargetInput, body: { revision: number; companyRevision: number; reason: string | null }) {
        const target = await this.resolveTarget(actor.companyId, input);
        const company = toOid(actor.companyId);
        const old: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, revision: body.revision, status: { $in: ['ARCHIVED', 'PUBLISHED'] } }).lean();
        if (!old) throw fail(404, 'That revision does not exist', 'REVISION_NOT_FOUND');
        if (old.status === 'PUBLISHED') throw fail(400, 'That revision is already the published one', 'ALREADY_PUBLISHED');
        const rules = rulesOf(old).filter((r) => ORG_INTEGRATIONS[r.permission] && !unsupportedRules([r]).length);
        const dropped = rulesOf(old).length - rules.length;
        const preview = await this.preview(actor.companyId, input, { rules });
        if (preview.basis.companyRevision !== body.companyRevision) throw this.staleError();
        const impactSummary = { affectedEmployees: preview.affectedEmployeeCount, granted: preview.granted, removed: preview.removed, scopeChanges: preview.scopeChanges, restoredFrom: body.revision, droppedRules: dropped };
        const result = await this.transaction(async (session) => {
            const current: any = await OrgPermissionPolicy.findOne({ companyId: company, targetKey: target.key, status: 'PUBLISHED' }, null, { session, lean: true });
            const companyRevision = await this.claimRevision(actor.companyId, body.companyRevision, actor.userId, session);
            const now = new Date();
            if (current) await OrgPermissionPolicy.updateOne({ _id: current._id, status: 'PUBLISHED' }, { $set: { status: 'ARCHIVED', archivedAt: now } }, { session });
            const revision = (current?.revision ?? 0) + 1;
            await OrgPermissionPolicy.create([{
                companyId: company, targetType: old.targetType, targetId: old.targetId, position: old.position, contextType: old.contextType,
                targetKey: target.key, status: 'PUBLISHED', revision, baseRevision: current?.revision ?? 0, draftVersion: 0, rules,
                createdBy: toOid(actor.userId), updatedBy: toOid(actor.userId), publishedBy: toOid(actor.userId), publishedAt: now,
                changeReason: body.reason ?? `Restored revision ${body.revision}`, restoredFromRevision: body.revision, companyRevision, impactSummary,
            }], { session });
            return { revision, companyRevision, previous: current ? rulesOf(current) : [], next: rules };
        });
        OrgPermissionEngine.invalidate(actor.companyId);
        return { ...result, target, impactSummary, preview, droppedRules: dropped };
    }

    /** Published revisions of one target, newest first. */
    static async history(companyId: string, input: TargetInput, page = 1, limit = 20) {
        const target = await this.resolveTarget(companyId, input);
        const filter = { companyId: toOid(companyId), targetKey: target.key, status: { $in: ['PUBLISHED', 'ARCHIVED'] as Array<'PUBLISHED' | 'ARCHIVED'> } };
        const [items, total] = await Promise.all([
            OrgPermissionPolicy.find(filter).sort({ revision: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgPermissionPolicy.countDocuments(filter),
        ]);
        return { target: { ...target.ref, key: target.key, label: target.label }, items: await this.withPeople(items as any[]), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
    }

    /** Every publication of the company, newest first (History tab). */
    static async companyHistory(companyId: string, page = 1, limit = 20) {
        const filter = { companyId: toOid(companyId), status: { $in: ['PUBLISHED', 'ARCHIVED'] as Array<'PUBLISHED' | 'ARCHIVED'> } };
        const [items, total] = await Promise.all([
            OrgPermissionPolicy.find(filter).sort({ publishedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgPermissionPolicy.countDocuments(filter),
        ]);
        const labels = await this.keyLabels(companyId, (items as any[]).map((i) => i.targetKey));
        const rows = await this.withPeople(items as any[]);
        return { items: rows.map((r: any) => ({ ...r, label: labels[r.key] ?? r.key })), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
    }

    private static async withPeople(items: any[]) {
        const ids = [...new Set(items.map((i) => i.publishedBy).filter(Boolean).map(String))];
        const users: any[] = ids.length ? await User.find({ _id: { $in: ids.map(toOid) } }, 'name', { lean: true }) : [];
        const names = new Map(users.map((u) => [String(u._id), u.name ?? null]));
        return items.map((i) => ({
            ...this.policySummary(i),
            key: i.targetKey,
            targetType: i.targetType,
            publishedByName: i.publishedBy ? names.get(String(i.publishedBy)) ?? null : null,
            impactSummary: i.impactSummary ?? null,
        }));
    }

    // ── Templates ───────────────────────────────────────────────────────────────────

    static async listTemplates(companyId: string) {
        const rows: any[] = await OrgPermissionTemplate.find({ companyId: toOid(companyId), isArchived: false }).sort({ updatedAt: -1 }).limit(200).lean();
        return rows.map((t) => ({ id: String(t._id), name: t.name, description: t.description ?? null, rules: rulesOf(t), version: t.version, updatedAt: t.updatedAt ? new Date(t.updatedAt).toISOString() : null }));
    }

    static async createTemplate(actor: PolicyActor, body: { name: string; description?: string | null; rules?: RuleInput[]; fromTarget?: TargetInput | null }) {
        let rules: PolicyRule[];
        if (body.fromTarget) {
            const target = await this.resolveTarget(actor.companyId, body.fromTarget);
            const doc: any = await OrgPermissionPolicy.findOne({ companyId: toOid(actor.companyId), targetKey: target.key, status: { $in: ['DRAFT', 'PUBLISHED'] } }).sort({ status: 1 }).lean();
            rules = doc ? rulesOf(doc) : [];
        } else {
            rules = normalizeRules(body.rules ?? []);
        }
        const unsupported = unsupportedRules(rules);
        if (unsupported.length) throw fail(400, 'Some permissions cannot be configured in organization policies.', 'UNSUPPORTED_PERMISSIONS', { unsupported });
        try {
            const doc = await OrgPermissionTemplate.create({
                companyId: toOid(actor.companyId), name: body.name.trim(), normalizedName: body.name.trim().toLowerCase().replace(/\s+/g, ' '),
                description: body.description ?? null, rules, version: 1, createdBy: toOid(actor.userId), updatedBy: toOid(actor.userId),
            });
            return { id: String(doc._id), name: doc.name, rules, version: 1 };
        } catch (error: any) {
            if (error?.code === 11000) throw fail(409, 'A template with this name already exists', 'NAME_TAKEN');
            throw error;
        }
    }

    static async updateTemplate(actor: PolicyActor, id: string, body: { name?: string; description?: string | null; rules?: RuleInput[]; version: number }) {
        if (!isObjectId(id)) throw fail(404, 'Template not found', 'TEMPLATE_NOT_FOUND');
        const set: Record<string, unknown> = { updatedBy: toOid(actor.userId) };
        if (body.name) { set.name = body.name.trim(); set.normalizedName = body.name.trim().toLowerCase().replace(/\s+/g, ' '); }
        if (body.description !== undefined) set.description = body.description;
        if (body.rules) {
            const rules = normalizeRules(body.rules);
            const unsupported = unsupportedRules(rules);
            if (unsupported.length) throw fail(400, 'Some permissions cannot be configured in organization policies.', 'UNSUPPORTED_PERMISSIONS', { unsupported });
            set.rules = rules;
        }
        try {
            const doc: any = await OrgPermissionTemplate.findOneAndUpdate({ _id: toOid(id), companyId: toOid(actor.companyId), isArchived: false, version: body.version }, { $set: set, $inc: { version: 1 } }, { new: true, lean: true });
            if (!doc) throw fail(409, 'This template was changed or removed by someone else. Reload it.', 'TEMPLATE_CONFLICT');
            return { id, name: doc.name, rules: rulesOf(doc), version: doc.version };
        } catch (error: any) {
            if (error?.code === 11000) throw fail(409, 'A template with this name already exists', 'NAME_TAKEN');
            throw error;
        }
    }

    static async archiveTemplate(actor: PolicyActor, id: string) {
        if (!isObjectId(id)) throw fail(404, 'Template not found', 'TEMPLATE_NOT_FOUND');
        const doc = await OrgPermissionTemplate.findOneAndUpdate({ _id: toOid(id), companyId: toOid(actor.companyId), isArchived: false }, { $set: { isArchived: true, archivedAt: new Date(), updatedBy: toOid(actor.userId) }, $inc: { version: 1 } }, { new: true, lean: true });
        if (!doc) throw fail(404, 'Template not found', 'TEMPLATE_NOT_FOUND');
        return { id };
    }

    /** Applies a template to targets as drafts (replace: the template's rules; merge: added over the current rules). */
    static async applyTemplate(actor: PolicyActor, id: string, inputs: TargetInput[], mode: 'replace' | 'merge', reason: string | null) {
        if (!isObjectId(id)) throw fail(404, 'Template not found', 'TEMPLATE_NOT_FOUND');
        const template: any = await OrgPermissionTemplate.findOne({ _id: toOid(id), companyId: toOid(actor.companyId), isArchived: false }).lean();
        if (!template) throw fail(404, 'Template not found', 'TEMPLATE_NOT_FOUND');
        const rules = rulesOf(template).filter((r) => !unsupportedRules([r]).length);
        return this.applyToTargets(actor, inputs, (current) => (mode === 'merge' ? [...current, ...rules] : rules), reason ?? `Template: ${template.name}`);
    }
}

export default OrgPermissionPolicyService;

/** Impact of restoring a revision (the same preview as a draft's). */
export async function previewRestore(companyId: string, input: TargetInput, revision: number) {
    const target = await OrgPermissionPolicyService.resolveTarget(companyId, input);
    const old: any = await OrgPermissionPolicy.findOne({ companyId: toOid(companyId), targetKey: target.key, revision, status: { $in: ['ARCHIVED', 'PUBLISHED'] } }).lean();
    if (!old) throw fail(404, 'That revision does not exist', 'REVISION_NOT_FOUND');
    const rules = rulesOf(old).filter((r) => ORG_INTEGRATIONS[r.permission] && !unsupportedRules([r]).length);
    return { ...(await OrgPermissionPolicyService.preview(companyId, input, { rules })), restoredRevision: revision, droppedRules: rulesOf(old).length - rules.length };
}
