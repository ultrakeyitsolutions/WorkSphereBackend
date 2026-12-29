/**
 * Approval workflow configuration (ORG 9B). Company Admins only.
 *
 * Versioning: every saved change increments `revision` and stores the full configuration in
 * OrgApprovalWorkflowRevision. Requests keep a snapshot of the revision they were submitted with,
 * so editing, disabling or restoring a workflow never changes what an existing request needs.
 *
 * Deterministic selection (one workflow per request, never ambiguous):
 *   1. only ENABLED, not archived workflows of the request type
 *   2. the most specific scope wins: team (3) > department of the unit (2) > an ancestor department
 *      with includeSubdepartments (1, nearest ancestor first) > company-wide (0)
 *   3. units are considered in order: source team, destination team, source department,
 *      destination department (the source side decides when both sides match equally)
 *   4. ties cannot happen: two enabled workflows with the same type and the same scope are refused
 *      when saved (OVERLAPPING_WORKFLOW).
 */
import { Types } from 'mongoose';
import { Team } from '../../teams/team.model';
import { userNames } from '../../teams/organization/team-organization.queries';
import { fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { departmentTree, DeptNode } from '../memberships/membership.queries';
import { OrgApprovalRequest, OrgApprovalWorkflow, OrgApprovalWorkflowRevision } from './approval.models';
import { OPEN_STATUSES, REQUEST_TYPE_INFO, RequestType, WorkflowConfig, WorkflowView } from './approval.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);

export interface WorkflowSummary { id: string; name: string; revision: number; config: WorkflowConfig }

/** The configuration fields of a workflow document (ids as strings). */
export function configOf(doc: any): WorkflowConfig {
    return {
        name: doc.name, requestType: doc.requestType, departmentId: doc.departmentId ? String(doc.departmentId) : null, teamId: doc.teamId ? String(doc.teamId) : null,
        includeSubdepartments: doc.includeSubdepartments !== false, enabled: Boolean(doc.enabled), stageMode: doc.stageMode ?? 'SEQUENTIAL',
        stages: (doc.stages ?? []).map((s: any) => ({
            key: s.key, name: s.name, order: s.order, strategy: s.strategy ?? 'ANY_ONE', deadlineHours: s.deadlineHours ?? null,
            approvers: (s.approvers ?? []).map((a: any) => ({ type: a.type, companyMemberId: a.companyMemberId ? String(a.companyMemberId) : null })),
        })).sort((a: any, b: any) => a.order - b.order),
        reminder: { enabled: doc.reminder?.enabled !== false, everyHours: doc.reminder?.everyHours ?? 24, maxReminders: doc.reminder?.maxReminders ?? 3 },
        escalation: { enabled: Boolean(doc.escalation?.enabled), afterHours: doc.escalation?.afterHours ?? 72, to: doc.escalation?.to ?? 'COMPANY_ADMIN' },
        reasons: { submit: Boolean(doc.reasons?.submit), approve: Boolean(doc.reasons?.approve) },
        cancellation: { requesterMayWithdraw: doc.cancellation?.requesterMayWithdraw !== false, adminMayCancel: doc.cancellation?.adminMayCancel !== false },
        requireForCompanyAdmins: Boolean(doc.requireForCompanyAdmins),
        expireAfterDays: doc.expireAfterDays ?? null,
        separateApprovers: doc.separateApprovers !== false,
    };
}

const storable = (c: WorkflowConfig) => ({
    ...c,
    departmentId: c.departmentId ? toOid(c.departmentId) : null,
    teamId: c.teamId ? toOid(c.teamId) : null,
    stages: c.stages.map((s, i) => ({ ...s, order: i + 1, approvers: s.approvers.map((a) => ({ type: a.type, companyMemberId: a.companyMemberId ? toOid(a.companyMemberId) : null })) })),
});

export class ApprovalWorkflowService {
    // ── Validation ───────────────────────────────────────────────────────────

    private static async validate(companyId: string, c: WorkflowConfig, excludeId?: string) {
        if (!REQUEST_TYPE_INFO[c.requestType]?.supported) throw fail(400, `${REQUEST_TYPE_INFO[c.requestType]?.label ?? c.requestType} has no approval integration yet.`, 'REQUEST_TYPE_NOT_SUPPORTED');
        if (!c.stages.length) throw fail(400, 'Add at least one approval stage.', 'STAGES_REQUIRED');
        if (c.stages.length > 10) throw fail(400, 'A workflow has at most 10 stages.', 'TOO_MANY_STAGES');
        const keys = new Set<string>();
        for (const s of c.stages) {
            if (!s.approvers.length) throw fail(400, `Stage "${s.name}" needs at least one approver.`, 'APPROVERS_REQUIRED');
            if (keys.has(s.key)) throw fail(400, 'Stage keys must be unique.', 'DUPLICATE_STAGE');
            keys.add(s.key);
            for (const a of s.approvers) if (a.type === 'EXPLICIT_EMPLOYEE' && !a.companyMemberId) throw fail(400, `Choose the employee for stage "${s.name}".`, 'EMPLOYEE_REQUIRED');
        }
        if (c.departmentId && c.teamId) throw fail(400, 'Choose a department or a team, not both.', 'ONE_SCOPE');
        const company = toOid(companyId);
        if (c.departmentId) {
            const tree = await departmentTree(companyId);
            if (!tree.get(c.departmentId)) throw fail(404, 'Department not found.', 'DEPARTMENT_NOT_FOUND');
        }
        if (c.teamId && !(await Team.exists({ _id: toOid(c.teamId), companyId: company }))) throw fail(404, 'Team not found.', 'TEAM_NOT_FOUND');
        const explicit = c.stages.flatMap((s) => s.approvers).filter((a) => a.type === 'EXPLICIT_EMPLOYEE').map((a) => a.companyMemberId!);
        if (explicit.length) {
            const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
            const found = await CompanyMember.countDocuments({ companyId: company, _id: { $in: [...new Set(explicit)].map(toOid) }, status: 'ACTIVE', memberType: { $ne: 'CLIENT' } });
            if (found !== new Set(explicit).size) throw fail(400, 'Every named approver must be an active employee of your organization.', 'APPROVER_NOT_ELIGIBLE');
        }
        if (c.enabled) {
            const overlap = await OrgApprovalWorkflow.findOne({
                companyId: company, requestType: c.requestType, enabled: true, archived: { $ne: true },
                departmentId: c.departmentId ? toOid(c.departmentId) : null, teamId: c.teamId ? toOid(c.teamId) : null,
                ...(c.departmentId ? { includeSubdepartments: c.includeSubdepartments } : {}),
                ...(excludeId ? { _id: { $ne: toOid(excludeId) } } : {}),
            }).select('name').lean();
            if (overlap) throw fail(409, `"${(overlap as any).name}" already applies to the same requests and scope. Disable it or change the scope.`, 'OVERLAPPING_WORKFLOW', { workflowId: String((overlap as any)._id) });
        }
    }

    private static async snapshot(companyId: string, doc: any, change: string, actorId: string, restoredFrom: number | null = null) {
        await OrgApprovalWorkflowRevision.create({
            companyId: toOid(companyId), workflowId: doc._id, revision: doc.revision, config: configOf(doc), change: change as any, restoredFrom, actorId: toOid(actorId),
        });
    }

    // ── Writes ───────────────────────────────────────────────────────────────

    static async create(companyId: string, actorId: string, c: WorkflowConfig) {
        await this.validate(companyId, c);
        const [doc] = await OrgApprovalWorkflow.create([{ companyId: toOid(companyId), ...storable(c), revision: 1, createdBy: toOid(actorId), updatedBy: toOid(actorId) }]);
        await this.snapshot(companyId, doc.toObject(), 'CREATED', actorId);
        return this.get(companyId, String(doc._id));
    }

    static async update(companyId: string, actorId: string, id: string, c: WorkflowConfig, version: number, change: 'UPDATED' | 'RESTORED' = 'UPDATED', restoredFrom: number | null = null) {
        const doc = await this.load(companyId, id);
        await this.validate(companyId, c, id);
        const res = await OrgApprovalWorkflow.updateOne(
            { _id: doc._id, companyId: doc.companyId, version },
            { $set: { ...storable(c), updatedBy: toOid(actorId) }, $inc: { revision: 1, version: 1 } },
        );
        if (res.modifiedCount !== 1) throw fail(409, 'This workflow was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const fresh: any = await OrgApprovalWorkflow.findById(doc._id).lean();
        await this.snapshot(companyId, fresh, change, actorId, restoredFrom);
        return this.get(companyId, id);
    }

    static async setEnabled(companyId: string, actorId: string, id: string, enabled: boolean, version: number) {
        const doc = await this.load(companyId, id);
        const c = { ...configOf(doc), enabled };
        if (enabled) await this.validate(companyId, c, id);
        const res = await OrgApprovalWorkflow.updateOne({ _id: doc._id, companyId: doc.companyId, version }, { $set: { enabled, updatedBy: toOid(actorId) }, $inc: { revision: 1, version: 1 } });
        if (res.modifiedCount !== 1) throw fail(409, 'This workflow was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const fresh: any = await OrgApprovalWorkflow.findById(doc._id).lean();
        await this.snapshot(companyId, fresh, enabled ? 'ENABLED' : 'DISABLED', actorId);
        return this.get(companyId, id);
    }

    /** A copy, disabled (it would overlap the original otherwise). */
    static async duplicate(companyId: string, actorId: string, id: string) {
        const doc = await this.load(companyId, id);
        const c = { ...configOf(doc), name: `${doc.name} (copy)`.slice(0, 120), enabled: false };
        const [copy] = await OrgApprovalWorkflow.create([{ companyId: toOid(companyId), ...storable(c), revision: 1, createdBy: toOid(actorId), updatedBy: toOid(actorId) }]);
        await this.snapshot(companyId, copy.toObject(), 'DUPLICATED', actorId);
        return this.get(companyId, String(copy._id));
    }

    /** Restores an earlier revision as a NEW revision (history stays intact). */
    static async restore(companyId: string, actorId: string, id: string, revision: number, version: number) {
        const doc = await this.load(companyId, id);
        const old: any = await OrgApprovalWorkflowRevision.findOne({ companyId: toOid(companyId), workflowId: doc._id, revision }).lean();
        if (!old) throw fail(404, 'Revision not found.', 'REVISION_NOT_FOUND');
        const c = { ...(old.config as WorkflowConfig), enabled: false };
        return this.update(companyId, actorId, id, c, version, 'RESTORED', revision);
    }

    /** Archive (soft delete): disabled and hidden; requests that used it keep their snapshot. */
    static async archive(companyId: string, actorId: string, id: string, version: number) {
        const doc = await this.load(companyId, id);
        const res = await OrgApprovalWorkflow.updateOne({ _id: doc._id, companyId: doc.companyId, version }, { $set: { archived: true, enabled: false, updatedBy: toOid(actorId) }, $inc: { revision: 1, version: 1 } });
        if (res.modifiedCount !== 1) throw fail(409, 'This workflow was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const fresh: any = await OrgApprovalWorkflow.findById(doc._id).lean();
        await this.snapshot(companyId, fresh, 'ARCHIVED', actorId);
        return { id, archived: true };
    }

    // ── Reads ────────────────────────────────────────────────────────────────

    private static async load(companyId: string, id: string): Promise<any> {
        if (!isObjectId(id)) throw fail(404, 'Workflow not found.', 'WORKFLOW_NOT_FOUND');
        const doc: any = await OrgApprovalWorkflow.findOne({ _id: toOid(id), companyId: toOid(companyId), archived: { $ne: true } }).lean();
        if (!doc) throw fail(404, 'Workflow not found.', 'WORKFLOW_NOT_FOUND');
        return doc;
    }

    private static async views(companyId: string, docs: any[]): Promise<WorkflowView[]> {
        if (!docs.length) return [];
        const [tree, teams, names, open] = await Promise.all([
            departmentTree(companyId),
            Team.find({ companyId: toOid(companyId), _id: { $in: docs.filter((d) => d.teamId).map((d) => d.teamId) } }).select('name').lean(),
            userNames(docs.flatMap((d) => [d.createdBy, d.updatedBy]).filter(Boolean).map(String)),
            OrgApprovalRequest.aggregate([{ $match: { companyId: toOid(companyId), workflowId: { $in: docs.map((d) => d._id) }, status: { $in: OPEN_STATUSES } } }, { $group: { _id: '$workflowId', n: { $sum: 1 } } }]),
        ]);
        const teamName = new Map((teams as any[]).map((t) => [String(t._id), t.name]));
        const openBy = new Map((open as any[]).map((o) => [String(o._id), o.n]));
        return docs.map((d) => ({
            id: String(d._id), ...configOf(d), revision: d.revision ?? 1, version: d.version ?? 0,
            department: d.departmentId ? { id: String(d.departmentId), name: tree.get(String(d.departmentId))?.name ?? 'Department' } : null,
            team: d.teamId ? { id: String(d.teamId), name: teamName.get(String(d.teamId)) ?? 'Team' } : null,
            createdBy: { id: d.createdBy ? String(d.createdBy) : null, name: d.createdBy ? names.get(String(d.createdBy)) ?? null : null },
            updatedBy: d.updatedBy ? { id: String(d.updatedBy), name: names.get(String(d.updatedBy)) ?? null } : null,
            createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt), openRequests: openBy.get(String(d._id)) ?? 0,
        }));
    }

    static async get(companyId: string, id: string): Promise<WorkflowView> {
        return (await this.views(companyId, [await this.load(companyId, id)]))[0];
    }

    static async list(companyId: string, q: { requestType?: string; enabled?: boolean; departmentId?: string; teamId?: string; search?: string; page?: number; limit?: number }) {
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 100);
        const filter: Record<string, unknown> = { companyId: toOid(companyId), archived: { $ne: true } };
        if (q.requestType) filter.requestType = q.requestType;
        if (q.enabled !== undefined) filter.enabled = q.enabled;
        if (q.departmentId && isObjectId(q.departmentId)) filter.departmentId = toOid(q.departmentId);
        if (q.teamId && isObjectId(q.teamId)) filter.teamId = toOid(q.teamId);
        if (q.search?.trim()) {
            const { buildSearchRegex } = await import('../../../utils/regex.js');
            filter.name = buildSearchRegex(q.search.trim());
        }
        const [docs, total] = await Promise.all([
            OrgApprovalWorkflow.find(filter).sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgApprovalWorkflow.countDocuments(filter),
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items: await this.views(companyId, docs as any[]), pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages } };
    }

    static async revisions(companyId: string, id: string, q: { page?: number; limit?: number }) {
        const doc = await this.load(companyId, id);
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 100);
        const filter = { companyId: toOid(companyId), workflowId: doc._id };
        const [rows, total] = await Promise.all([
            OrgApprovalWorkflowRevision.find(filter).sort({ revision: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgApprovalWorkflowRevision.countDocuments(filter),
        ]);
        const names = await userNames((rows as any[]).map((r) => String(r.actorId)));
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return {
            items: (rows as any[]).map((r) => ({ revision: r.revision, change: r.change, restoredFrom: r.restoredFrom ?? null, config: r.config, actor: { id: String(r.actorId), name: names.get(String(r.actorId)) ?? null }, createdAt: iso(r.createdAt) })),
            pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages },
        };
    }

    // ── Selection ────────────────────────────────────────────────────────────

    /** The one applicable enabled workflow for a request (see the header), or null. */
    static async select(companyId: string, requestType: RequestType, units: { sourceTeamId?: string | null; destinationTeamId?: string | null; sourceDepartmentId?: string | null; destinationDepartmentId?: string | null; departmentIds?: string[]; teamIds?: string[] }): Promise<WorkflowSummary | null> {
        const docs: any[] = await OrgApprovalWorkflow.find({ companyId: toOid(companyId), requestType, enabled: true, archived: { $ne: true } }).lean();
        if (!docs.length) return null;
        const tree = await departmentTree(companyId);
        const teamDept = new Map<string, string | null>();
        const teamIds = [...new Set([units.sourceTeamId, units.destinationTeamId, ...(units.teamIds ?? [])].filter(Boolean) as string[])];
        if (teamIds.length) {
            const teams: any[] = await Team.find({ companyId: toOid(companyId), _id: { $in: teamIds.filter(isObjectId).map(toOid) } }).select('organizationDepartmentId').lean();
            for (const t of teams) teamDept.set(String(t._id), t.organizationDepartmentId ? String(t.organizationDepartmentId) : null);
        }
        const orderedTeams = [units.sourceTeamId, units.destinationTeamId, ...(units.teamIds ?? [])].filter(Boolean) as string[];
        const orderedDepts = [
            units.sourceDepartmentId, units.sourceTeamId ? teamDept.get(units.sourceTeamId) : null,
            units.destinationDepartmentId, units.destinationTeamId ? teamDept.get(units.destinationTeamId) : null,
            ...(units.departmentIds ?? []),
        ].filter(Boolean) as string[];
        let best: { doc: any; rank: number; position: number; distance: number } | null = null;
        const consider = (doc: any, rank: number, position: number, distance: number) => {
            if (!best || rank > best.rank || (rank === best.rank && (position < best.position || (position === best.position && distance < best.distance)))) best = { doc, rank, position, distance };
        };
        for (const doc of docs) {
            if (doc.teamId) {
                const at = orderedTeams.indexOf(String(doc.teamId));
                if (at >= 0) consider(doc, 3, at, 0);
                continue;
            }
            if (doc.departmentId) {
                const id = String(doc.departmentId);
                orderedDepts.forEach((deptId, position) => {
                    if (deptId === id) consider(doc, 2, position, 0);
                    else if (doc.includeSubdepartments !== false) {
                        const distance = ancestorDistance(tree, deptId, id);
                        if (distance > 0) consider(doc, 1, position, distance);
                    }
                });
                continue;
            }
            consider(doc, 0, 0, 0);
        }
        const chosen = best as { doc: any } | null;
        return chosen ? { id: String(chosen.doc._id), name: chosen.doc.name, revision: chosen.doc.revision ?? 1, config: configOf(chosen.doc) } : null;
    }
}

/** How many levels `ancestorId` is above `deptId` (0: not an ancestor). */
function ancestorDistance(tree: Map<string, DeptNode>, deptId: string, ancestorId: string): number {
    let current = tree.get(deptId);
    for (let d = 1; current?.parentId && d < 50; d++) {
        if (current.parentId === ancestorId) return d;
        current = tree.get(current.parentId);
    }
    return 0;
}

export default ApprovalWorkflowService;
