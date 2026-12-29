/**
 * ORG 9C–9F: approval requests.
 *
 * Lifecycle
 *   DRAFT ─submit→ PENDING_APPROVAL ─(a stage approved, more to go)→ PARTIALLY_APPROVED
 *         ─(every stage approved)→ APPROVED ─(claimed once)→ EXECUTING → COMPLETED
 *                                                                     └→ EXECUTION_FAILED (retry: admin)
 *                                                                     └→ NEEDS_REVIEW (state changed)
 *   any rejection → REJECTED; requester withdraws / admin cancels → CANCELLED; expireAfterDays → EXPIRED;
 *   overdue + escalation → ESCALATED (still decidable); nobody can decide → NEEDS_REVIEW.
 *   REJECTED / CANCELLED / EXPIRED / EXECUTION_FAILED / NEEDS_REVIEW → resubmit (a NEW request, revision + 1).
 *
 * Guarantees
 *   - The operation payload never changes after submission (payloadHash; the basis is refreshed
 *     only by an explicit admin retry, which validates again).
 *   - The workflow revision is snapshotted: later edits never change what a request needs.
 *   - Every decision is a conditional update on the request version: two approvers deciding at
 *     once never both count, a decision never lands on a closed request.
 *   - Approver eligibility is checked again at decision time (ApprovalApprovers.eligibleNow).
 *   - Execution is claimed APPROVED → EXECUTING by one conditional update: exactly once across
 *     workers and retries. Nothing is ever approved automatically (expiry, escalation and the
 *     scheduler only close, remind, escalate or reassign).
 *   - Notifications only while the rule is enforced (publishOrgNotification), once per eventId.
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { Team } from '../../teams/team.model';
import { userNames } from '../../teams/organization/team-organization.queries';
import { fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { departmentTree } from '../memberships/membership.queries';
import { emitOrgEvent, publishOrgNotification } from '../org-notifications';
import type { NotificationType } from '../../notifications/notification.types';
import type { SwapInput, TransferInput } from '../transfers/org-transfer.types';
import type { BulkMembershipInput, MembershipBasis, MembershipChange } from '../memberships/membership.types';
import type { TransferBasis } from '../transfers/org-transfer.types';
import { ApprovalApprovers, RequestScope, scopeOf } from './approval-approvers';
import { executePayload, outcomeOf } from './approval-executors';
import { ApprovalGate, Classified } from './approval-gate';
import { configOf, WorkflowSummary } from './approval-workflow.service';
import { OrgApprovalCounter, OrgApprovalEvent, OrgApprovalRequest, OrgApprovalWorkflow } from './approval.models';
import {
    OPEN_STATUSES, REQUEST_TYPE_INFO, RequestCapabilities, RequestPayload, RequestStatus, RequestType, RequestView, ResolvedApprover, RESUBMITTABLE,
    StageView, TeamCreationInput, TimelineEntry, WorkflowConfig,
} from './approval.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);
const HOUR = 60 * 60 * 1000;
const STUCK_EXECUTION_MS = 10 * 60 * 1000;

export interface RequestActor { companyId: string; userId: string; role: string; isAdmin: boolean }

export const REQUEST_TABS = ['MINE', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'OVERDUE', 'HISTORY'] as const;
export type RequestTab = (typeof REQUEST_TABS)[number];

const TAB_STATUS: Partial<Record<RequestTab, RequestStatus[]>> = {
    APPROVED: ['APPROVED', 'EXECUTING', 'COMPLETED'],
    REJECTED: ['REJECTED'],
    CANCELLED: ['CANCELLED', 'EXPIRED'],
};

/** Stable JSON (sorted keys) for hashing. */
function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value as any).sort().map((k) => `${JSON.stringify(k)}:${stable((value as any)[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}

/** The operation's identity: type + payload WITHOUT the basis (the same change asked twice is one request). */
export function payloadHashOf(companyId: string, requestType: RequestType, payload: RequestPayload): string {
    const { basis: _basis, delegationVersion: _v, ...rest } = payload as any;
    return createHash('sha256').update(`${companyId}|${requestType}|${stable(rest)}`).digest('hex');
}

/** Payload kinds a person resubmits from the request itself (delegations are resubmitted from the delegation). */
const RESUBMITTABLE_KINDS: readonly string[] = ['TRANSFER', 'MEMBERSHIP', 'BULK_MEMBERSHIP', 'TEAM_CREATION'];

const lastDecider = (doc: any): string => {
    const all = (doc.stages ?? []).flatMap((s: any) => s.decisions ?? []).sort((a: any, b: any) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return all.length ? String(all[all.length - 1].userId) : String(doc.requesterUserId);
};

const decidedBy = (doc: any, exceptStage: number | null = null) => new Set<string>(
    (doc.stages ?? []).filter((s: any) => s.index !== exceptStage).flatMap((s: any) => (s.decisions ?? []).map((d: any) => String(d.userId))),
);

export class ApprovalRequestService {
    // ── Creation ─────────────────────────────────────────────────────────────

    private static async nextNumber(companyId: string): Promise<string> {
        const row: any = await OrgApprovalCounter.findOneAndUpdate({ companyId: toOid(companyId) }, { $inc: { seq: 1 } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
        return `REQ-${String(row.seq).padStart(6, '0')}`;
    }

    private static async event(companyId: string, requestId: unknown, type: string, e: { actorId?: string | null; actingFor?: { userId: string; delegationId: string } | null; stageIndex?: number | null; fromStatus?: string | null; toStatus?: string | null; decision?: string | null; comment?: string | null; details?: Record<string, unknown> | null } = {}) {
        await OrgApprovalEvent.create({
            companyId: toOid(companyId), requestId: toOid(requestId), type: type as any, actorId: e.actorId ? toOid(e.actorId) : null,
            actingFor: e.actingFor ? { userId: toOid(e.actingFor.userId), delegationId: toOid(e.actingFor.delegationId) } : null,
            stageIndex: e.stageIndex ?? null, fromStatus: e.fromStatus ?? null, toStatus: e.toStatus ?? null, decision: e.decision ?? null,
            comment: e.comment ?? null, details: e.details ?? null,
        }).catch(() => undefined);
    }

    private static storedApprover(a: ResolvedApprover) {
        return {
            userId: toOid(a.userId), companyMemberId: a.companyMemberId ? toOid(a.companyMemberId) : null, ruleType: a.ruleType,
            actingFor: a.actingFor ? { userId: toOid(a.actingFor.userId), delegationId: toOid(a.actingFor.delegationId) } : null, fallback: a.fallback,
        };
    }

    /** Approvers for a stage now; Company Admins when nobody else is eligible; [] when nobody at all. */
    private static async approversFor(scope: RequestScope, rules: any[], decided: Set<string>): Promise<ResolvedApprover[]> {
        const resolved = await ApprovalApprovers.resolve(scope, rules.map((r: any) => ({ type: r.type, companyMemberId: r.companyMemberId ? String(r.companyMemberId) : null })), decided);
        return resolved.length ? resolved : ApprovalApprovers.fallback(scope, decided);
    }

    /** Starts a stage (approvers, deadline). Mutates the stage object. */
    private static async startStage(scope: RequestScope, stage: any, decided: Set<string>, now: Date) {
        const approvers = await this.approversFor(scope, stage.rules, decided);
        stage.status = 'PENDING';
        stage.startedAt = now;
        stage.dueAt = stage.deadlineHours ? new Date(now.getTime() + stage.deadlineHours * HOUR) : null;
        stage.approvers = approvers.map((a) => this.storedApprover(a));
        return approvers;
    }

    private static dueOf(stages: any[]): Date | null {
        const due = stages.filter((s) => s.status === 'PENDING' && s.dueAt).map((s) => new Date(s.dueAt).getTime());
        return due.length ? new Date(Math.min(...due)) : null;
    }

    /**
     * Creates and submits a request (or a draft). `workflow` must be the applicable one; the
     * caller has checked who may submit. Duplicate open requests for the same operation: 409.
     */
    private static async open(actor: RequestActor, data: {
        requestType: RequestType; title: string; payload: RequestPayload; summary: Record<string, unknown> | null; units: Classified['units'];
        subjectUserIds: string[]; reason: string | null; workflow: WorkflowSummary; delegationId?: string | null; previousRequestId?: string | null; revision?: number; draft?: boolean;
    }) {
        const config = data.workflow.config;
        if (config.reasons.submit && !data.reason?.trim()) throw fail(400, 'Give a reason for this request.', 'REASON_REQUIRED');
        const now = new Date();
        const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
        const member: any = await CompanyMember.findOne({ companyId: toOid(actor.companyId), userId: toOid(actor.userId), status: 'ACTIVE' }).select('_id').lean();
        const units = {
            departmentIds: data.units.departmentIds.filter(isObjectId).map(toOid), teamIds: data.units.teamIds.filter(isObjectId).map(toOid),
            sourceDepartmentId: data.units.sourceDepartmentId ? toOid(data.units.sourceDepartmentId) : null, destinationDepartmentId: data.units.destinationDepartmentId ? toOid(data.units.destinationDepartmentId) : null,
            sourceTeamId: data.units.sourceTeamId ? toOid(data.units.sourceTeamId) : null, destinationTeamId: data.units.destinationTeamId ? toOid(data.units.destinationTeamId) : null,
        };
        const doc: any = {
            companyId: toOid(actor.companyId), requestType: data.requestType, title: data.title.slice(0, 300), status: 'DRAFT',
            requesterUserId: toOid(actor.userId), requesterCompanyMemberId: member?._id ?? null, subjectUserIds: data.subjectUserIds.filter(isObjectId).map(toOid),
            payload: data.payload, payloadHash: payloadHashOf(actor.companyId, data.requestType, data.payload), summary: data.summary, units,
            reason: data.reason?.trim() || null, workflowId: toOid(data.workflow.id), workflowRevision: data.workflow.revision, workflowSnapshot: config,
            stages: config.stages.map((s, index) => ({ index, key: s.key, name: s.name, strategy: s.strategy, rules: s.approvers.map((a) => ({ type: a.type, companyMemberId: a.companyMemberId ? toOid(a.companyMemberId) : null })), status: 'WAITING', deadlineHours: s.deadlineHours ?? null })),
            revision: data.revision ?? 1, previousRequestId: data.previousRequestId ? toOid(data.previousRequestId) : null,
            delegationId: data.delegationId ? toOid(data.delegationId) : null,
        };
        let started: Array<{ index: number; approvers: ResolvedApprover[] }> = [];
        if (!data.draft) {
            const scope = scopeOf(doc);
            const first = config.stageMode === 'PARALLEL' ? doc.stages : doc.stages.slice(0, 1);
            for (const stage of first) started.push({ index: stage.index, approvers: await this.startStage(scope, stage, new Set(), now) });
            const nobody = started.some((s) => !s.approvers.length);
            doc.status = nobody ? 'NEEDS_REVIEW' : 'PENDING_APPROVAL';
            doc.submittedAt = now;
            doc.dueAt = this.dueOf(doc.stages);
            doc.expiresAt = config.expireAfterDays ? new Date(now.getTime() + config.expireAfterDays * 24 * HOUR) : null;
            if (nobody) started = [];
        }
        doc.number = await this.nextNumber(actor.companyId);
        let created: any;
        try {
            [created] = (await OrgApprovalRequest.create([doc] as any[])) as unknown as any[];
        } catch (error: any) {
            if (error?.code === 11000 && /open_payload_unique/.test(String(error?.message))) {
                const existing: any = await OrgApprovalRequest.findOne({ companyId: doc.companyId, payloadHash: doc.payloadHash, status: { $in: ['PENDING_APPROVAL', 'PARTIALLY_APPROVED', 'ESCALATED', 'APPROVED', 'EXECUTING'] } }).select('number').lean();
                throw fail(409, `This change was already requested${existing ? ` (${existing.number})` : ''}.`, 'DUPLICATE_REQUEST', { requestId: existing ? String(existing._id) : null });
            }
            throw error;
        }
        const id = String(created._id);
        await this.event(actor.companyId, id, data.previousRequestId ? 'RESUBMITTED' : 'CREATED', { actorId: actor.userId, toStatus: doc.status, comment: doc.reason, details: { workflowId: data.workflow.id, workflowRevision: data.workflow.revision, previousRequestId: data.previousRequestId ?? null } });
        if (!data.draft) {
            await this.event(actor.companyId, id, 'SUBMITTED', { actorId: actor.userId, fromStatus: 'DRAFT', toStatus: doc.status });
            if (doc.status === 'NEEDS_REVIEW') await this.event(actor.companyId, id, 'NEEDS_REVIEW', { details: { code: 'NO_ELIGIBLE_APPROVER' } });
            for (const s of started) await this.event(actor.companyId, id, 'STAGE_STARTED', { stageIndex: s.index, details: { approvers: s.approvers.map((a) => a.userId), fallback: s.approvers.some((a) => a.fallback) } });
            const fresh: any = await OrgApprovalRequest.findById(created._id).lean();
            for (const s of started) await this.notifyStage(fresh, s.index, actor.userId);
            await this.notifySubmitted(fresh, actor.userId, started);
            this.emit(fresh);
        }
        return id;
    }

    // ── Typed submissions ──────────────────────────────────────────────────────

    /** The workflow that must decide, or 409 when the caller may execute directly / nothing applies. */
    private static async workflowFor(actor: RequestActor, c: Classified): Promise<WorkflowSummary> {
        const r = await ApprovalGate.requirement(actor.companyId, { requestType: c.requestType, ...c.units }, { isAdmin: actor.isAdmin, userId: actor.userId });
        if (r.mode !== 'enforce') throw fail(404, 'Approval workflows are not available for your organization yet.', 'APPROVALS_DISABLED');
        if (!r.workflow) throw fail(409, `No approval workflow applies to ${REQUEST_TYPE_INFO[c.requestType].label.toLowerCase()} here.`, 'NO_WORKFLOW');
        if (!r.required) throw fail(409, 'You can make this change directly; it does not need approval.', 'APPROVAL_NOT_REQUIRED');
        return r.workflow;
    }

    static async submitTransfer(actor: RequestActor, input: TransferInput | SwapInput, swap: boolean, basis: TransferBasis, reason: string | null, draft = false) {
        const c = await ApprovalGate.classifyTransfer(actor.companyId, input, swap);
        if (!actor.isAdmin) {
            let directlyAllowed = false;
            try {
                const { authorizeTransfer } = await import('../transfers/org-transfer.authorization.js');
                directlyAllowed = (await authorizeTransfer({ userId: actor.userId, companyId: actor.companyId, role: actor.role }, input, swap)) === 'DELEGATED';
            } catch { directlyAllowed = false; }
            const may = await ApprovalGate.mayRequest(actor.companyId, actor.userId, c, directlyAllowed);
            if (!may.ok) throw fail(403, may.reason ?? 'You cannot request this change.', 'REQUEST_NOT_ALLOWED');
        }
        const workflow = await this.workflowFor(actor, c);
        const { OrgTransferService } = await import('../transfers/org-transfer.service.js');
        const preview = await OrgTransferService.preview(actor.companyId, input, swap, 1);
        const block = preview.issues.find((i) => i.severity === 'BLOCKING');
        if (block) throw fail(409, block.message, block.code, { issues: preview.issues });
        if (stable(preview.basis) !== stable(basis)) throw fail(409, 'Something changed since the preview. Review the new preview and submit again.', 'STALE_PREVIEW', { basis: preview.basis });
        const summary = {
            operation: preview.operation, kind: preview.kind, mode: preview.mode, text: preview.summary, source: preview.source, destination: preview.destination,
            people: preview.subjectTotals.total, gaining: preview.subjectTotals.gaining, losing: preview.subjectTotals.losing, blocked: preview.subjectTotals.blocked,
            subjects: preview.subjects.slice(0, 20).map((s) => ({ companyMemberId: s.companyMemberId, name: s.name })),
            warnings: preview.issues.filter((i) => i.severity === 'WARNING').slice(0, 20).map((i) => i.message), basis: preview.rolloutMode,
        };
        return this.open(actor, { requestType: c.requestType, title: c.title, payload: { kind: 'TRANSFER', swap, input, basis: preview.basis }, summary, units: c.units, subjectUserIds: c.subjectUserIds, reason, workflow, draft });
    }

    static async submitMembership(actor: RequestActor, change: MembershipChange, basis: MembershipBasis, reason: string | null, draft = false) {
        const c = await ApprovalGate.classifyMembership(actor.companyId, change);
        if (!actor.isAdmin) {
            const may = await ApprovalGate.mayRequest(actor.companyId, actor.userId, c, false);
            if (!may.ok) throw fail(403, may.reason ?? 'You cannot request this change.', 'REQUEST_NOT_ALLOWED');
        }
        const workflow = await this.workflowFor(actor, c);
        const { MembershipService } = await import('../memberships/membership.service.js');
        const preview = await MembershipService.preview(actor.companyId, change);
        const block = preview.issues.find((i) => i.severity === 'BLOCKING');
        if (block) throw fail(409, block.message, block.code, { issues: preview.issues });
        if (stable(preview.basis) !== stable(basis)) throw fail(409, 'Something changed since the preview. Review the new preview and submit again.', 'STALE_PREVIEW', { basis: preview.basis });
        const summary = {
            kind: preview.kind, text: preview.summary, person: preview.person, before: preview.before.map((b) => ({ departmentName: b.departmentName, isPrimary: b.isPrimary, status: b.status })),
            after: preview.after, gained: preview.permissions.gained.length, lost: preview.permissions.lost.length,
            warnings: preview.issues.filter((i) => i.severity === 'WARNING').slice(0, 20).map((i) => i.message),
        };
        return this.open(actor, { requestType: c.requestType, title: `${c.title}: ${preview.summary}`, payload: { kind: 'MEMBERSHIP', change, basis: preview.basis }, summary, units: c.units, subjectUserIds: c.subjectUserIds, reason, workflow, draft });
    }

    /**
     * ORG 10A: a bulk department assignment for approval. The preview (eligible / skipped) is the
     * one the requester saw (basis); at execution MembershipService.bulkApply checks it again and
     * adds only the entries still eligible.
     */
    static async submitBulkMembership(actor: RequestActor, bulk: BulkMembershipInput, basis: MembershipBasis, reason: string | null, draft = false) {
        if (bulk.membershipType === 'PRIMARY' && new Set(bulk.departmentIds).size > 1) throw fail(400, 'A primary department assignment names one department.', 'ONE_PRIMARY');
        const c = await ApprovalGate.classifyBulkMembership(actor.companyId, bulk);
        if (!actor.isAdmin) {
            const may = await ApprovalGate.mayRequest(actor.companyId, actor.userId, c, false);
            if (!may.ok) throw fail(403, may.reason ?? 'You cannot request this change.', 'REQUEST_NOT_ALLOWED');
        }
        const workflow = await this.workflowFor(actor, c);
        const { MembershipService } = await import('../memberships/membership.service.js');
        const preview = await MembershipService.bulkPreview(actor.companyId, bulk, 1, 'ALL');
        if (!preview.totals.eligible) throw fail(409, 'None of the selected assignments can be made.', 'NOTHING_TO_ADD');
        if (stable(preview.basis.departments) !== stable(basis?.departments ?? {})) throw fail(409, 'Something changed since the preview. Review the new preview and submit again.', 'STALE_PREVIEW', { basis: preview.basis });
        const summary = {
            kind: 'BULK', membershipType: bulk.membershipType, text: c.title, totals: preview.totals,
            departmentIds: c.units.departmentIds, issues: preview.issueSummary.slice(0, 20).map((i) => ({ code: i.code, count: i.count, message: i.message })),
        };
        return this.open(actor, { requestType: c.requestType, title: c.title, payload: { kind: 'BULK_MEMBERSHIP', bulk, basis: preview.basis }, summary, units: c.units, subjectUserIds: c.subjectUserIds, reason, workflow, draft });
    }

    /**
     * ORG 10A: a team to create, decided by the TEAM_CREATION workflow. Validated now (department
     * active, name and code free) so obvious conflicts are refused at once; validated again by
     * TeamOrganizationService.create at execution. No team exists until then.
     */
    static async submitTeamCreation(actor: RequestActor, team: TeamCreationInput, reason: string | null, draft = false) {
        if (!actor.isAdmin) throw fail(403, 'Team creation is requested by Company Admins only.', 'REQUEST_NOT_ALLOWED');
        const c = ApprovalGate.classifyTeamCreation(team);
        const workflow = await this.workflowFor(actor, c);
        const { TeamOrganizationService } = await import('../../teams/organization/team-organization.service.js');
        await TeamOrganizationService.checkCreatable(actor.companyId, team);
        const people = (team.leadCompanyMemberId ? 1 : 0) + (team.operatorCompanyMemberIds?.length ?? 0) + (team.memberCompanyMemberIds?.length ?? 0);
        const summary = {
            kind: 'TEAM_CREATION', text: c.title, name: team.name, code: team.code ?? null, departmentId: team.departmentId, subDepartmentId: team.subDepartmentId ?? null,
            people, projects: team.projectIds?.length ?? 0, hasLead: !!team.leadCompanyMemberId,
        };
        return this.open(actor, { requestType: 'TEAM_CREATION', title: c.title, payload: { kind: 'TEAM_CREATION', team }, summary, units: c.units, subjectUserIds: c.subjectUserIds, reason, workflow, draft });
    }

    private static async delegationFacts(companyId: string, delegationId: string) {
        const { OrgDelegation } = await import('../delegations/delegation.model.js');
        const doc: any = await OrgDelegation.findOne({ _id: toOid(delegationId), companyId: toOid(companyId) }).lean();
        if (!doc) throw fail(404, 'Delegation not found.', 'DELEGATION_NOT_FOUND');
        const { POSITION_OF_TYPE } = await import('../delegations/delegation.types.js');
        const names = await userNames([String(doc.sourceUserId), String(doc.delegateUserId)]);
        const label = (POSITION_OF_TYPE as any)[doc.type]?.label ?? 'Delegation';
        const units = {
            departmentIds: doc.departmentId ? [String(doc.departmentId)] : [], teamIds: doc.teamId ? [String(doc.teamId)] : [],
            sourceDepartmentId: doc.departmentId ? String(doc.departmentId) : null, destinationDepartmentId: null,
            sourceTeamId: doc.teamId ? String(doc.teamId) : null, destinationTeamId: null,
        };
        const summary = {
            type: doc.type, label, source: { userId: String(doc.sourceUserId), name: names.get(String(doc.sourceUserId)) ?? null },
            delegate: { userId: String(doc.delegateUserId), name: names.get(String(doc.delegateUserId)) ?? null },
            startAt: iso(doc.startAt), endAt: iso(doc.endAt), timezone: doc.timezone ?? null, permissions: doc.permissions ?? [], resourceScope: doc.resourceScope ?? null,
        };
        return { doc, label, units, summary, names };
    }

    /**
     * ORG 8 → ORG 9: a pending delegation decided by the applicable workflow. Links the request to
     * the delegation (approvalRequestId) so a Company Admin cannot approve around it.
     */
    static async createForDelegation(actor: { companyId: string; userId: string; role: string; isAdmin: boolean }, delegationId: string, kind: 'TEMPORARY_DELEGATION' | 'SELECTED_PERMISSION_REQUEST') {
        const { doc, label, units, summary, names } = await this.delegationFacts(actor.companyId, delegationId);
        if (doc.status !== 'PENDING_APPROVAL') throw fail(409, 'Only pending delegations are decided through requests.', 'NOT_PENDING');
        const r = await ApprovalGate.requirement(actor.companyId, { requestType: kind, ...units }, { isAdmin: actor.isAdmin, userId: actor.userId });
        if (!r.workflow) throw fail(409, 'No approval workflow applies.', 'NO_WORKFLOW');
        const id = await this.open(actor, {
            requestType: kind, title: `${label}: ${names.get(String(doc.delegateUserId)) ?? 'delegate'} for ${names.get(String(doc.sourceUserId)) ?? 'holder'}`,
            payload: { kind: 'DELEGATION', delegationId, delegationVersion: doc.version ?? 0 }, summary, units,
            subjectUserIds: [String(doc.delegateUserId)], reason: doc.reason ?? null, workflow: r.workflow, delegationId,
        });
        const { OrgDelegation } = await import('../delegations/delegation.model.js');
        await OrgDelegation.updateOne({ _id: doc._id, status: 'PENDING_APPROVAL' }, { $set: { approvalRequestId: toOid(id) } }, { timestamps: false });
        return { id };
    }

    /** ORG 8 → ORG 9: extending a delegation through the applicable workflow. */
    static async createForDelegationExtension(actor: { companyId: string; userId: string; role: string; isAdmin: boolean }, delegationId: string, endAtIso: string, version: number, reason: string | null) {
        const { doc, label, units, summary, names } = await this.delegationFacts(actor.companyId, delegationId);
        if (!['SCHEDULED', 'ACTIVE'].includes(doc.status)) throw fail(409, 'Only scheduled or active delegations can be extended.', 'NOT_EXTENDABLE');
        const r = await ApprovalGate.requirement(actor.companyId, { requestType: 'DELEGATION_EXTENSION', ...units }, { isAdmin: actor.isAdmin, userId: actor.userId });
        if (!r.workflow) throw fail(409, 'No approval workflow applies.', 'NO_WORKFLOW');
        const id = await this.open(actor, {
            requestType: 'DELEGATION_EXTENSION', title: `Extend ${label.toLowerCase()} of ${names.get(String(doc.delegateUserId)) ?? 'delegate'}`,
            payload: { kind: 'DELEGATION_EXTENSION', delegationId, endAt: endAtIso, delegationVersion: version }, summary: { ...summary, newEndAt: endAtIso },
            units, subjectUserIds: [String(doc.delegateUserId)], reason, workflow: r.workflow, delegationId,
        });
        return { id };
    }

    /** The linked delegation was cancelled / its leave ended: the open request closes (never approves). */
    static async cancelLinked(companyId: string, requestId: string, reason: string) {
        if (!isObjectId(requestId)) return { changed: false };
        const doc: any = await OrgApprovalRequest.findOne({ _id: toOid(requestId), companyId: toOid(companyId) }).lean();
        if (!doc || !['DRAFT', ...OPEN_STATUSES, 'NEEDS_REVIEW'].includes(doc.status)) return { changed: false };
        const ok = await this.transition(doc, 'CANCELLED', { decidedAt: new Date() });
        if (ok) {
            await this.event(companyId, requestId, 'CANCELLED', { fromStatus: doc.status, toStatus: 'CANCELLED', comment: reason, details: { linked: true } });
            this.emit({ ...doc, status: 'CANCELLED' });
        }
        return { changed: ok };
    }

    /** Submits a draft (validated again against the current workflow selection). */
    static async submitDraft(actor: RequestActor, id: string, version: number) {
        const doc = await this.load(actor.companyId, id);
        if (doc.status !== 'DRAFT') throw fail(409, 'This request was already submitted.', 'NOT_DRAFT');
        if (String(doc.requesterUserId) !== actor.userId) throw fail(403, 'Only the requester can submit this draft.', 'NOT_AUTHORIZED');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed. Reload it.', 'VERSION_CONFLICT');
        // A draft is re-created as a submitted request (same validation as a new one); the draft closes.
        const created = await this.recreate(actor, doc, null);
        await OrgApprovalRequest.updateOne({ _id: doc._id, status: 'DRAFT', version: doc.version }, { $set: { status: 'CANCELLED' }, $inc: { version: 1 } });
        await this.event(actor.companyId, id, 'STATUS_CHANGED', { actorId: actor.userId, fromStatus: 'DRAFT', toStatus: 'CANCELLED', details: { submittedAs: created } });
        return created;
    }

    private static async recreate(actor: RequestActor, doc: any, previousRequestId: string | null): Promise<string> {
        const p = doc.payload as RequestPayload;
        const revision = previousRequestId ? (doc.revision ?? 1) + 1 : doc.revision ?? 1;
        if (p.kind === 'TRANSFER') {
            const { OrgTransferService } = await import('../transfers/org-transfer.service.js');
            const preview = await OrgTransferService.preview(actor.companyId, p.input, p.swap, 1);
            const id = await this.submitTransfer(actor, p.input, p.swap, preview.basis, doc.reason ?? null);
            if (previousRequestId) await OrgApprovalRequest.updateOne({ _id: toOid(id) }, { $set: { previousRequestId: toOid(previousRequestId), revision } }, { timestamps: false });
            return id;
        }
        if (p.kind === 'MEMBERSHIP') {
            const { MembershipService } = await import('../memberships/membership.service.js');
            const preview = await MembershipService.preview(actor.companyId, p.change);
            const id = await this.submitMembership(actor, p.change, preview.basis, doc.reason ?? null);
            if (previousRequestId) await OrgApprovalRequest.updateOne({ _id: toOid(id) }, { $set: { previousRequestId: toOid(previousRequestId), revision } }, { timestamps: false });
            return id;
        }
        if (p.kind === 'BULK_MEMBERSHIP') {
            const { MembershipService } = await import('../memberships/membership.service.js');
            const preview = await MembershipService.bulkPreview(actor.companyId, p.bulk, 1, 'ALL');
            const id = await this.submitBulkMembership(actor, p.bulk, preview.basis, doc.reason ?? null);
            if (previousRequestId) await OrgApprovalRequest.updateOne({ _id: toOid(id) }, { $set: { previousRequestId: toOid(previousRequestId), revision } }, { timestamps: false });
            return id;
        }
        if (p.kind === 'TEAM_CREATION') {
            const id = await this.submitTeamCreation(actor, p.team, doc.reason ?? null);
            if (previousRequestId) await OrgApprovalRequest.updateOne({ _id: toOid(id) }, { $set: { previousRequestId: toOid(previousRequestId), revision } }, { timestamps: false });
            return id;
        }
        throw fail(409, 'Delegation requests are resubmitted from the delegation itself.', 'RESUBMIT_FROM_DELEGATION');
    }

    /** A new revision of a closed request (the original stays as it was). */
    static async resubmit(actor: RequestActor, id: string) {
        const doc = await this.load(actor.companyId, id);
        if (String(doc.requesterUserId) !== actor.userId && !actor.isAdmin) throw fail(403, 'Only the requester can resubmit this request.', 'NOT_AUTHORIZED');
        if (!RESUBMITTABLE.includes(doc.status) || doc.status === 'DRAFT') throw fail(409, 'Only rejected, cancelled, expired or failed requests can be resubmitted.', 'NOT_RESUBMITTABLE');
        const newId = await this.recreate(actor, doc, id);
        await this.event(actor.companyId, id, 'RESUBMITTED', { actorId: actor.userId, details: { newRequestId: newId } });
        return newId;
    }

    // ── Decisions ────────────────────────────────────────────────────────────

    private static async load(companyId: string, id: string): Promise<any> {
        if (!isObjectId(id)) throw fail(404, 'Request not found.', 'REQUEST_NOT_FOUND');
        const doc: any = await OrgApprovalRequest.findOne({ _id: toOid(id), companyId: toOid(companyId) }).lean();
        if (!doc) throw fail(404, 'Request not found.', 'REQUEST_NOT_FOUND');
        return doc;
    }

    /** Conditional status change on the version read. */
    private static async transition(doc: any, to: RequestStatus, set: Record<string, unknown> = {}): Promise<boolean> {
        const res = await OrgApprovalRequest.updateOne({ _id: doc._id, status: doc.status, version: doc.version ?? 0 }, { $set: { status: to, ...set }, $inc: { version: 1 } });
        return res.modifiedCount === 1;
    }

    /**
     * Approve or reject as an eligible approver of a pending stage. Version-checked; eligibility
     * re-resolved now; separation of duties applied. The final approval executes right away.
     */
    static async decide(actor: RequestActor, id: string, decision: 'APPROVED' | 'REJECTED', reason: string | null, version: number) {
        const doc = await this.load(actor.companyId, id);
        if (!OPEN_STATUSES.includes(doc.status)) throw fail(409, `This request is ${String(doc.status).toLowerCase().replace(/_/g, ' ')}.`, 'NOT_OPEN');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        if (String(doc.requesterUserId) === actor.userId) throw fail(403, 'You cannot decide your own request.', 'SELF_APPROVAL');
        if ((doc.subjectUserIds ?? []).map(String).includes(actor.userId)) throw fail(403, 'You cannot decide a request that changes your own placement.', 'SELF_APPROVAL');
        const config: WorkflowConfig = doc.workflowSnapshot;
        if (decision === 'REJECTED' && !reason?.trim()) throw fail(400, 'Give a reason for the rejection.', 'REASON_REQUIRED');
        if (decision === 'APPROVED' && config?.reasons?.approve && !reason?.trim()) throw fail(400, 'Give a reason for the approval.', 'REASON_REQUIRED');
        const scope = scopeOf(doc);
        const pending = (doc.stages as any[]).filter((s) => s.status === 'PENDING');
        let stage: any = null;
        let approver: ResolvedApprover | null = null;
        for (const s of pending) {
            if ((s.decisions ?? []).some((d: any) => String(d.userId) === actor.userId)) continue;
            const decided = config?.separateApprovers === false ? new Set<string>() : decidedBy(doc, s.index);
            const found = await ApprovalApprovers.eligibleNow(scope, s, actor.userId, decided);
            if (found) { stage = s; approver = found; break; }
        }
        if (!stage || !approver) {
            const already = pending.some((s) => (s.decisions ?? []).some((d: any) => String(d.userId) === actor.userId));
            throw fail(403, already ? 'You already decided this stage.' : 'You are not an approver of the current stage.', already ? 'ALREADY_DECIDED' : 'NOT_AN_APPROVER');
        }
        const now = new Date();
        const stages = (doc.stages as any[]).map((s) => ({ ...s, decisions: [...(s.decisions ?? [])] }));
        const target = stages.find((s) => s.index === stage.index)!;
        target.decisions.push({ userId: toOid(actor.userId), decision, reason: reason?.trim() || null, at: now, actingFor: approver.actingFor ? { userId: toOid(approver.actingFor.userId), delegationId: toOid(approver.actingFor.delegationId) } : null });
        let status: RequestStatus = doc.status;
        const startedNow: Array<{ index: number; approvers: ResolvedApprover[] }> = [];
        if (decision === 'REJECTED') {
            target.status = 'REJECTED';
            target.completedAt = now;
            for (const s of stages) if (s.status === 'WAITING' || s.status === 'PENDING') s.status = s.index === target.index ? 'REJECTED' : 'SKIPPED';
            status = 'REJECTED';
        } else {
            const approvedBy = new Set(target.decisions.filter((d: any) => d.decision === 'APPROVED').map((d: any) => String(d.userId)));
            const stageDone = target.strategy === 'ANY_ONE' || (target.approvers ?? []).every((a: any) => approvedBy.has(String(a.userId)));
            if (stageDone) {
                target.status = 'APPROVED';
                target.completedAt = now;
                if (config.stageMode !== 'PARALLEL') {
                    const next = stages.find((s) => s.status === 'WAITING');
                    if (next) {
                        const decided = config.separateApprovers === false ? new Set<string>() : new Set([...decidedBy({ stages }), actor.userId]);
                        const approvers = await this.startStage(scope, next, decided, now);
                        if (!approvers.length) status = 'NEEDS_REVIEW';
                        else startedNow.push({ index: next.index, approvers });
                    }
                }
            }
            if (status !== 'NEEDS_REVIEW') status = stages.every((s) => s.status === 'APPROVED') ? 'APPROVED' : stages.some((s) => s.status === 'APPROVED') ? 'PARTIALLY_APPROVED' : doc.status;
        }
        const final = status === 'APPROVED' || status === 'REJECTED';
        const res = await OrgApprovalRequest.updateOne(
            { _id: doc._id, status: doc.status, version: doc.version ?? 0 },
            { $set: { stages, status, dueAt: this.dueOf(stages), ...(final ? { decidedAt: now } : {}) }, $inc: { version: 1 } },
        );
        if (res.modifiedCount !== 1) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(actor.companyId, id, decision, { actorId: actor.userId, actingFor: approver.actingFor ? { userId: approver.actingFor.userId, delegationId: approver.actingFor.delegationId } : null, stageIndex: target.index, fromStatus: doc.status, toStatus: status, decision, comment: reason?.trim() || null });
        for (const s of startedNow) await this.event(actor.companyId, id, 'STAGE_STARTED', { stageIndex: s.index, details: { approvers: s.approvers.map((a) => a.userId), fallback: s.approvers.some((a) => a.fallback) } });
        if (status === 'NEEDS_REVIEW') await this.event(actor.companyId, id, 'NEEDS_REVIEW', { details: { code: 'NO_ELIGIBLE_APPROVER' } });
        const fresh: any = await OrgApprovalRequest.findById(doc._id).lean();
        for (const s of startedNow) await this.notifyStage(fresh, s.index, actor.userId);
        if (status === 'REJECTED') {
            this.notify(fresh, 'ORG_REQUEST_REJECTED', [String(doc.requesterUserId)], actor.userId, 'rejected', { reason: reason?.trim() ?? '' });
            if (doc.payload?.kind === 'DELEGATION') {
                const { DelegationService } = await import('../delegations/delegation.service.js');
                await DelegationService.reject(actor.companyId, String(doc.payload.delegationId), actor.userId, { actor: null, reason: reason?.trim() || 'Rejected', requestId: id }).catch(() => undefined);
            }
        }
        if (status === 'APPROVED') {
            this.notify(fresh, 'ORG_REQUEST_APPROVED', [String(doc.requesterUserId)], actor.userId, 'approved');
            await this.execute(actor.companyId, id);
        }
        this.emit(fresh);
        return { id, status: (await OrgApprovalRequest.findById(doc._id).select('status').lean() as any)?.status ?? status, stageIndex: target.index, actingFor: approver.actingFor };
    }

    /**
     * Executes an APPROVED request once (claim APPROVED → EXECUTING). Safe to call from several
     * workers: only one claim succeeds. Never throws for the operation's own errors.
     */
    static async execute(companyId: string, id: string): Promise<{ executed: boolean; status: RequestStatus }> {
        const now = new Date();
        const claimed: any = await OrgApprovalRequest.findOneAndUpdate(
            { _id: toOid(id), companyId: toOid(companyId), status: 'APPROVED', 'execution.status': { $in: ['NOT_STARTED', 'FAILED'] } },
            { $set: { status: 'EXECUTING', 'execution.status': 'EXECUTING', 'execution.claimedAt': now, 'execution.error': null }, $inc: { 'execution.attempts': 1, version: 1 } },
            { new: true },
        ).lean();
        if (!claimed) {
            const current: any = await OrgApprovalRequest.findById(id).select('status').lean();
            return { executed: false, status: current?.status ?? 'APPROVED' };
        }
        await this.event(companyId, id, 'EXECUTION_STARTED', { details: { attempt: claimed.execution?.attempts ?? 1 } });
        const approverUserId = lastDecider(claimed);
        try {
            const result = await executePayload({ companyId, requestId: id, requestNumber: claimed.number, approverUserId, requesterUserId: String(claimed.requesterUserId), reason: claimed.reason ?? null }, claimed.payload);
            await OrgApprovalRequest.updateOne({ _id: claimed._id, status: 'EXECUTING' }, { $set: { status: 'COMPLETED', 'execution.status': 'COMPLETED', 'execution.result': result, 'execution.completedAt': new Date() }, $inc: { version: 1 } });
            await this.event(companyId, id, 'EXECUTED', { actorId: approverUserId, fromStatus: 'EXECUTING', toStatus: 'COMPLETED', details: result });
            this.notify(claimed, 'ORG_REQUEST_COMPLETED', [String(claimed.requesterUserId)], null, 'completed');
            this.emit({ ...claimed, status: 'COMPLETED' });
            return { executed: true, status: 'COMPLETED' };
        } catch (error: any) {
            const outcome = outcomeOf(error);
            await OrgApprovalRequest.updateOne({ _id: claimed._id, status: 'EXECUTING' }, { $set: { status: outcome.status, 'execution.status': 'FAILED', 'execution.error': { code: outcome.code, message: outcome.message } }, $inc: { version: 1 } });
            await this.event(companyId, id, outcome.status === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'EXECUTION_FAILED', { fromStatus: 'EXECUTING', toStatus: outcome.status, details: { code: outcome.code, message: outcome.message } });
            const { DeletionLogService } = await import('../../deletion-log/deletion-log.service.js');
            const admins = await DeletionLogService.companyAdminIds(companyId).catch(() => [] as string[]);
            this.notify(claimed, 'ORG_REQUEST_EXECUTION_FAILED', [String(claimed.requesterUserId), ...admins], null, `failed:${claimed.execution?.attempts ?? 1}`, { reason: outcome.message });
            this.emit({ ...claimed, status: outcome.status });
            return { executed: false, status: outcome.status };
        }
    }

    /**
     * Company Admins: carry out an approved request again after EXECUTION_FAILED / NEEDS_REVIEW
     * (every stage approved). Transfers and memberships are previewed again; blocking issues
     * refuse it (the request stays for review).
     */
    static async retryExecution(actor: RequestActor, id: string, version: number) {
        if (!actor.isAdmin) throw fail(403, 'Only Company Admins can retry a request.', 'NOT_AUTHORIZED');
        const doc = await this.load(actor.companyId, id);
        if (!['EXECUTION_FAILED', 'NEEDS_REVIEW'].includes(doc.status) || !(doc.stages as any[]).every((s) => s.status === 'APPROVED')) throw fail(409, 'Only approved requests that could not be carried out can be retried.', 'NOT_RETRYABLE');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const payload = { ...doc.payload };
        if (payload.kind === 'TRANSFER') {
            const { OrgTransferService } = await import('../transfers/org-transfer.service.js');
            const preview = await OrgTransferService.preview(actor.companyId, payload.input, payload.swap, 1);
            const block = preview.issues.find((i) => i.severity === 'BLOCKING');
            if (block) throw fail(409, block.message, block.code, { issues: preview.issues });
            payload.basis = preview.basis;
        } else if (payload.kind === 'MEMBERSHIP') {
            const { MembershipService } = await import('../memberships/membership.service.js');
            const preview = await MembershipService.preview(actor.companyId, payload.change);
            const block = preview.issues.find((i) => i.severity === 'BLOCKING');
            if (block) throw fail(409, block.message, block.code, { issues: preview.issues });
            payload.basis = preview.basis;
        } else if (payload.kind === 'BULK_MEMBERSHIP') {
            const { MembershipService } = await import('../memberships/membership.service.js');
            const preview = await MembershipService.bulkPreview(actor.companyId, payload.bulk, 1, 'ALL');
            if (!preview.totals.eligible) throw fail(409, 'None of the requested assignments can be made any more.', 'NOTHING_TO_ADD');
            payload.basis = preview.basis;
        }
        const ok = await this.transition(doc, 'APPROVED', { payload });
        if (!ok) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(actor.companyId, id, 'STATUS_CHANGED', { actorId: actor.userId, fromStatus: doc.status, toStatus: 'APPROVED', details: { retry: true } });
        return this.execute(actor.companyId, id);
    }

    // ── Other actions ────────────────────────────────────────────────────────

    static async comment(actor: RequestActor, id: string, text: string) {
        const doc = await this.load(actor.companyId, id);
        if (!(await this.canSee(actor, doc))) throw fail(404, 'Request not found.', 'REQUEST_NOT_FOUND');
        await this.event(actor.companyId, id, 'COMMENTED', { actorId: actor.userId, comment: text.trim().slice(0, 2000) });
        this.emit(doc);
        return { id, commented: true };
    }

    /** The requester takes the request back (workflow permitting). */
    static async withdraw(actor: RequestActor, id: string, version: number, reason: string | null) {
        const doc = await this.load(actor.companyId, id);
        if (String(doc.requesterUserId) !== actor.userId) throw fail(403, 'Only the requester can withdraw this request.', 'NOT_AUTHORIZED');
        if (doc.workflowSnapshot?.cancellation?.requesterMayWithdraw === false) throw fail(409, 'This workflow does not allow withdrawing requests. Ask a Company Admin.', 'WITHDRAW_NOT_ALLOWED');
        if (!['DRAFT', ...OPEN_STATUSES, 'NEEDS_REVIEW'].includes(doc.status)) throw fail(409, 'Only drafts and pending requests can be withdrawn.', 'NOT_WITHDRAWABLE');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        if (!(await this.transition(doc, 'CANCELLED', { decidedAt: new Date() }))) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(actor.companyId, id, 'WITHDRAWN', { actorId: actor.userId, fromStatus: doc.status, toStatus: 'CANCELLED', comment: reason });
        await this.closeLinkedDelegation(actor, doc, reason ?? 'The approval request was withdrawn.');
        this.emit({ ...doc, status: 'CANCELLED' });
        return { id, status: 'CANCELLED' as const };
    }

    /** A Company Admin cancels (never while executing or after completion). */
    static async cancel(actor: RequestActor, id: string, version: number, reason: string | null) {
        if (!actor.isAdmin) throw fail(403, 'Only Company Admins can cancel requests.', 'NOT_AUTHORIZED');
        const doc = await this.load(actor.companyId, id);
        if (doc.workflowSnapshot?.cancellation?.adminMayCancel === false && OPEN_STATUSES.includes(doc.status)) throw fail(409, 'This workflow does not allow cancelling pending requests.', 'CANCEL_NOT_ALLOWED');
        if (!['DRAFT', ...OPEN_STATUSES, 'APPROVED', 'NEEDS_REVIEW', 'EXECUTION_FAILED'].includes(doc.status)) throw fail(409, 'This request can no longer be cancelled.', 'NOT_CANCELLABLE');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        if (!(await this.transition(doc, 'CANCELLED', { decidedAt: new Date() }))) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(actor.companyId, id, 'CANCELLED', { actorId: actor.userId, fromStatus: doc.status, toStatus: 'CANCELLED', comment: reason });
        await this.closeLinkedDelegation(actor, doc, reason ?? 'The approval request was cancelled.');
        this.notify(doc, 'ORG_REQUEST_REJECTED', [String(doc.requesterUserId)], actor.userId, 'cancelled', { reason: reason ?? 'Cancelled by a Company Admin' });
        this.emit({ ...doc, status: 'CANCELLED' });
        return { id, status: 'CANCELLED' as const };
    }

    /** A delegation waiting for this request ends with it (cancelled, never approved). */
    private static async closeLinkedDelegation(actor: RequestActor, doc: any, reason: string) {
        if (doc.payload?.kind !== 'DELEGATION') return;
        const { OrgDelegation } = await import('../delegations/delegation.model.js');
        const { DelegationService } = await import('../delegations/delegation.service.js');
        const d: any = await OrgDelegation.findOne({ _id: toOid(doc.payload.delegationId), companyId: toOid(actor.companyId) }).select('status version').lean();
        if (d?.status !== 'PENDING_APPROVAL') return;
        // Cancelled as the same person (author / source holder / admin); rejected when that is refused.
        try {
            await DelegationService.cancel(actor, String(d._id), d.version ?? 0, reason);
        } catch {
            await DelegationService.reject(actor.companyId, String(d._id), actor.userId, { actor: null, reason, requestId: String(doc._id) }).catch(() => undefined);
        }
    }

    /**
     * Escalation (requester or admin when overdue, the scheduler automatically): the stage gets
     * the workflow's escalation approvers in addition (Company Admins, or the parent department's
     * head). Status ESCALATED; nothing is approved.
     */
    static async escalate(actor: RequestActor | null, companyId: string, id: string, reason: string | null) {
        const doc = await this.load(companyId, id);
        if (!OPEN_STATUSES.includes(doc.status)) throw fail(409, 'Only pending requests can be escalated.', 'NOT_OPEN');
        if (actor && !actor.isAdmin) {
            if (String(doc.requesterUserId) !== actor.userId) throw fail(403, 'Only the requester or a Company Admin can escalate.', 'NOT_AUTHORIZED');
            if (!doc.dueAt || new Date(doc.dueAt).getTime() > Date.now()) throw fail(409, 'A request can be escalated once it is overdue.', 'NOT_OVERDUE');
        }
        const scope = scopeOf(doc);
        const config: WorkflowConfig = doc.workflowSnapshot;
        const target = config?.escalation?.to ?? 'COMPANY_ADMIN';
        const stages = (doc.stages as any[]).map((s) => ({ ...s, approvers: [...(s.approvers ?? [])] }));
        const now = new Date();
        let added: ResolvedApprover[] = [];
        for (const s of stages.filter((x) => x.status === 'PENDING')) {
            const decided = config?.separateApprovers === false ? new Set<string>() : decidedBy({ stages }, s.index);
            let extra: ResolvedApprover[] = [];
            if (target === 'PARENT_DEPARTMENT_HEAD' && scope.units.sourceDepartmentId) {
                const tree = await departmentTree(companyId);
                const parent = tree.get(scope.units.sourceDepartmentId)?.parentId ?? null;
                if (parent) extra = await ApprovalApprovers.resolve({ ...scope, units: { ...scope.units, sourceDepartmentId: parent } }, [{ type: 'SOURCE_DEPARTMENT_HEAD' }], decided);
            }
            if (!extra.length) extra = await ApprovalApprovers.fallback(scope, decided);
            const existing = new Set(s.approvers.map((a: any) => String(a.userId)));
            const fresh = extra.filter((a) => !existing.has(a.userId)).map((a) => ({ ...a, fallback: true }));
            s.approvers.push(...fresh.map((a) => this.storedApprover(a)));
            s.escalationLevel = (s.escalationLevel ?? 0) + 1;
            s.escalatedAt = now;
            added = added.concat(fresh);
        }
        const res = await OrgApprovalRequest.updateOne({ _id: doc._id, status: doc.status, version: doc.version ?? 0 }, { $set: { stages, status: 'ESCALATED' }, $inc: { version: 1 } });
        if (res.modifiedCount !== 1) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(companyId, id, 'ESCALATED', { actorId: actor?.userId ?? null, fromStatus: doc.status, toStatus: 'ESCALATED', comment: reason, details: { to: target, added: added.map((a) => a.userId), automatic: !actor } });
        const fresh: any = await OrgApprovalRequest.findById(doc._id).lean();
        const level = Math.max(0, ...stages.map((s) => s.escalationLevel ?? 0));
        this.notify(fresh, 'ORG_REQUEST_ESCALATED', [...added.map((a) => a.userId), String(doc.requesterUserId)], actor?.userId ?? null, `escalated:${level}`, { reason: reason ?? 'Overdue' });
        this.emit(fresh);
        return { id, status: 'ESCALATED' as const, added: added.length };
    }

    /** A Company Admin adds a named approver to the current stage (the original approvers stay). */
    static async reassign(actor: RequestActor, id: string, companyMemberId: string, version: number, reason: string | null) {
        if (!actor.isAdmin) throw fail(403, 'Only Company Admins can reassign approvals.', 'NOT_AUTHORIZED');
        const doc = await this.load(actor.companyId, id);
        if (!OPEN_STATUSES.includes(doc.status) && doc.status !== 'NEEDS_REVIEW') throw fail(409, 'Only pending requests can be reassigned.', 'NOT_OPEN');
        if ((doc.version ?? 0) !== version) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const { peopleOf } = await import('../../teams/organization/team-organization.queries.js');
        const person = (await peopleOf(actor.companyId, { memberIds: [companyMemberId] })).byMember.get(companyMemberId);
        if (!person || person.status !== 'ACTIVE' || person.memberType === 'CLIENT' || person.issue) throw fail(400, 'Choose an active employee.', 'APPROVER_NOT_ELIGIBLE');
        const scope = scopeOf(doc);
        if ([scope.requesterUserId, ...scope.subjectUserIds].includes(person.userId)) throw fail(400, 'The requester and the people the request changes cannot approve it.', 'SELF_APPROVAL');
        const stages = (doc.stages as any[]).map((s) => ({ ...s, approvers: [...(s.approvers ?? [])] }));
        let stage = stages.find((s) => s.status === 'PENDING');
        const now = new Date();
        if (!stage) {
            // NEEDS_REVIEW because nobody could decide: the first stage not yet approved starts with this person.
            stage = stages.find((s) => s.status === 'WAITING' || (s.status === 'PENDING'));
            if (!stage) throw fail(409, 'There is no stage to reassign.', 'NO_OPEN_STAGE');
            stage.status = 'PENDING';
            stage.startedAt = now;
            stage.dueAt = stage.deadlineHours ? new Date(now.getTime() + stage.deadlineHours * HOUR) : null;
        }
        const config: WorkflowConfig = doc.workflowSnapshot;
        if (config?.separateApprovers !== false && decidedBy({ stages }, stage.index).has(person.userId)) throw fail(400, 'This person already decided another stage of this request.', 'SEPARATION_OF_DUTIES');
        if (!stage.approvers.some((a: any) => String(a.userId) === person.userId)) {
            stage.approvers.push(this.storedApprover({ userId: person.userId, companyMemberId: person.companyMemberId, name: person.name, ruleType: 'EXPLICIT_EMPLOYEE', actingFor: null, fallback: true }));
        }
        const status: RequestStatus = doc.status === 'NEEDS_REVIEW' ? 'PENDING_APPROVAL' : doc.status;
        const res = await OrgApprovalRequest.updateOne({ _id: doc._id, status: doc.status, version: doc.version ?? 0 }, { $set: { stages, status, dueAt: this.dueOf(stages) }, $inc: { version: 1 } });
        if (res.modifiedCount !== 1) throw fail(409, 'This request was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(actor.companyId, id, 'REASSIGNED', { actorId: actor.userId, stageIndex: stage.index, fromStatus: doc.status, toStatus: status, comment: reason, details: { added: person.userId } });
        const fresh: any = await OrgApprovalRequest.findById(doc._id).lean();
        this.notify(fresh, 'ORG_APPROVAL_REQUIRED', [person.userId], actor.userId, `reassigned:${stage.index}:${person.userId}`, { stageName: stage.name });
        this.emit(fresh);
        return { id, status };
    }

    // ── Scheduler work (ApprovalScheduler) ─────────────────────────────────────

    /** Companies where the rule is not enforced are left alone (no change, no notification). */
    private static active(doc: any) { return ApprovalGate.mode(String(doc.companyId)) === 'enforce'; }

    /** Open requests past expiresAt → EXPIRED (never approved). */
    static async expireDue(limit = 100) {
        const rows: any[] = await OrgApprovalRequest.find({ status: { $in: [...OPEN_STATUSES, 'NEEDS_REVIEW'] }, expiresAt: { $ne: null, $lte: new Date() } }).limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            if (!this.active(doc)) continue;
            if (!(await this.transition(doc, 'EXPIRED', { decidedAt: new Date() }))) continue;
            n++;
            await this.event(String(doc.companyId), doc._id, 'EXPIRED', { fromStatus: doc.status, toStatus: 'EXPIRED' });
            if (doc.payload?.kind === 'DELEGATION') {
                const { DelegationService } = await import('../delegations/delegation.service.js');
                await DelegationService.reject(String(doc.companyId), String(doc.payload.delegationId), null, { actor: null, reason: 'The approval request expired.', requestId: String(doc._id) }).catch(() => undefined);
            }
            this.notify(doc, 'ORG_REQUEST_REJECTED', [String(doc.requesterUserId)], null, 'expired', { reason: 'The request expired without a decision.' });
            this.emit({ ...doc, status: 'EXPIRED' });
        }
        return n;
    }

    /** Reminders to the approvers of pending stages (claimed per reminder number: once each). */
    static async remindDue(limit = 200) {
        const now = Date.now();
        const rows: any[] = await OrgApprovalRequest.find({ status: { $in: OPEN_STATUSES }, 'workflowSnapshot.reminder.enabled': true }).select('companyId number title status stages workflowSnapshot requesterUserId').limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            if (!this.active(doc)) continue;
            const r = doc.workflowSnapshot?.reminder;
            for (const s of (doc.stages ?? []) as any[]) {
                if (s.status !== 'PENDING' || (s.remindersSent ?? 0) >= (r?.maxReminders ?? 0)) continue;
                const last = new Date(s.lastReminderAt ?? s.startedAt ?? 0).getTime();
                if (!last || last + (r?.everyHours ?? 24) * HOUR > now) continue;
                const sent = s.remindersSent ?? 0;
                const res = await OrgApprovalRequest.updateOne(
                    { _id: doc._id, stages: { $elemMatch: { index: s.index, status: 'PENDING', remindersSent: sent } } },
                    { $set: { 'stages.$.lastReminderAt': new Date(now) }, $inc: { 'stages.$.remindersSent': 1 } },
                    { timestamps: false },
                );
                if (res.modifiedCount !== 1) continue;
                n++;
                const decided = new Set((s.decisions ?? []).map((d: any) => String(d.userId)));
                const recipients = (s.approvers ?? []).map((a: any) => String(a.userId)).filter((u: string) => !decided.has(u));
                await this.event(String(doc.companyId), doc._id, 'REMINDER_SENT', { stageIndex: s.index, details: { number: sent + 1, recipients: recipients.length } });
                this.notify(doc, 'ORG_APPROVAL_REQUIRED', recipients, null, `reminder:${s.index}:${sent + 1}`, { stageName: s.name, dueAt: iso(s.dueAt) ?? '' });
            }
        }
        return n;
    }

    /** Overdue stages: noted once; escalated automatically when the workflow says so. */
    static async overdueDue(limit = 100) {
        const now = new Date();
        const rows: any[] = await OrgApprovalRequest.find({ status: { $in: ['PENDING_APPROVAL', 'PARTIALLY_APPROVED'] }, dueAt: { $ne: null, $lte: now } }).limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            if (!this.active(doc)) continue;
            const key = `overdue:${new Date(doc.dueAt).getTime()}`;
            const claimed = await OrgApprovalRequest.updateOne({ _id: doc._id, notifiedKeys: { $ne: key } }, { $addToSet: { notifiedKeys: key } }, { timestamps: false });
            if (claimed.modifiedCount === 1) {
                n++;
                await this.event(String(doc.companyId), doc._id, 'OVERDUE', { details: { dueAt: iso(doc.dueAt) } });
            }
            const esc = doc.workflowSnapshot?.escalation;
            if (!esc?.enabled) continue;
            const started = Math.min(...(doc.stages as any[]).filter((s) => s.status === 'PENDING' && s.startedAt).map((s) => new Date(s.startedAt).getTime()));
            if (!Number.isFinite(started) || started + (esc.afterHours ?? 72) * HOUR > now.getTime()) continue;
            await this.escalate(null, String(doc.companyId), String(doc._id), 'The request is overdue.').catch(() => undefined);
        }
        return n;
    }

    /**
     * Reassignment: pending stages re-resolved (a head changed, a delegation started or ended,
     * someone left). Stored approvers who are no longer eligible are removed (fallback entries stay
     * while still valid); nobody left → Company Admins; nobody at all → NEEDS_REVIEW.
     */
    static async refreshApprovers(limit = 50) {
        const rows: any[] = await OrgApprovalRequest.find({ status: { $in: OPEN_STATUSES } }).sort({ updatedAt: 1 }).limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            if (!this.active(doc)) continue;
            const scope = scopeOf(doc);
            const config: WorkflowConfig = doc.workflowSnapshot;
            let changed = false;
            let nobody = false;
            const stages = (doc.stages as any[]).map((s) => ({ ...s }));
            const added: string[] = [];
            for (const s of stages) {
                if (s.status !== 'PENDING') continue;
                const decided = config?.separateApprovers === false ? new Set<string>() : decidedBy({ stages }, s.index);
                const resolved = await ApprovalApprovers.resolve(scope, (s.rules ?? []).map((r: any) => ({ type: r.type, companyMemberId: r.companyMemberId ? String(r.companyMemberId) : null })), decided);
                const fallbacks = (s.approvers ?? []).filter((a: any) => a.fallback);
                let keepFallback: any[] = [];
                if (fallbacks.length) {
                    const { peopleOf } = await import('../../teams/organization/team-organization.queries.js');
                    const people = await peopleOf(scope.companyId, { userIds: fallbacks.map((a: any) => String(a.userId)) });
                    keepFallback = fallbacks.filter((a: any) => { const p = people.byUser.get(String(a.userId)); return p && p.status === 'ACTIVE' && !p.issue; });
                }
                let next = [...resolved.map((a) => this.storedApprover(a)), ...keepFallback.filter((f: any) => !resolved.some((r) => r.userId === String(f.userId)))];
                if (!next.length) next = (await ApprovalApprovers.fallback(scope, decided)).map((a) => this.storedApprover(a));
                if (!next.length) { nobody = true; continue; }
                const before = new Set((s.approvers ?? []).map((a: any) => String(a.userId)));
                const after = new Set(next.map((a: any) => String(a.userId)));
                if (before.size !== after.size || [...after].some((u) => !before.has(u))) {
                    changed = true;
                    added.push(...[...after].filter((u) => !before.has(u)));
                    s.approvers = next;
                }
            }
            if (!changed && !nobody) continue;
            const status: RequestStatus = nobody ? 'NEEDS_REVIEW' : doc.status;
            const res = await OrgApprovalRequest.updateOne({ _id: doc._id, status: doc.status, version: doc.version ?? 0 }, { $set: { stages, status }, $inc: { version: 1 } });
            if (res.modifiedCount !== 1) continue;
            n++;
            await this.event(String(doc.companyId), doc._id, nobody ? 'NEEDS_REVIEW' : 'REASSIGNED', { fromStatus: doc.status, toStatus: status, details: { automatic: true, added, code: nobody ? 'NO_ELIGIBLE_APPROVER' : null } });
            const fresh: any = await OrgApprovalRequest.findById(doc._id).lean();
            if (added.length) this.notify(fresh, 'ORG_APPROVAL_REQUIRED', added, null, `reassigned:${fresh.version}`);
            this.emit(fresh);
        }
        return n;
    }

    /** Approved but not executed (a worker stopped in between): executed now (claim: once). Stuck EXECUTING → NEEDS_REVIEW. */
    static async recoverExecution(limit = 50) {
        const now = Date.now();
        const approved: any[] = await OrgApprovalRequest.find({ status: 'APPROVED', 'execution.status': 'NOT_STARTED', updatedAt: { $lte: new Date(now - 2 * 60 * 1000) } }).select('companyId').limit(limit).lean();
        for (const doc of approved) if (this.active(doc)) await this.execute(String(doc.companyId), String(doc._id)).catch(() => undefined);
        const stuck: any[] = await OrgApprovalRequest.find({ status: 'EXECUTING', 'execution.claimedAt': { $lte: new Date(now - STUCK_EXECUTION_MS) } }).limit(limit).lean();
        for (const doc of stuck) {
            // The executor writes in one transaction: it either committed or not. A person checks.
            const res = await OrgApprovalRequest.updateOne({ _id: doc._id, status: 'EXECUTING', version: doc.version ?? 0 }, { $set: { status: 'NEEDS_REVIEW', 'execution.status': 'FAILED', 'execution.error': { code: 'EXECUTION_INTERRUPTED', message: 'The change was interrupted. Check the organization before retrying.' } }, $inc: { version: 1 } });
            if (res.modifiedCount === 1) await this.event(String(doc.companyId), doc._id, 'NEEDS_REVIEW', { fromStatus: 'EXECUTING', toStatus: 'NEEDS_REVIEW', details: { code: 'EXECUTION_INTERRUPTED' } });
        }
        return approved.length + stuck.length;
    }

    // ── Notifications and realtime ─────────────────────────────────────────────

    private static notify(doc: any, type: NotificationType, recipients: string[], actorId: string | null, key: string, extra: Record<string, unknown> = {}) {
        publishOrgNotification('organization-approvals', {
            type, companyId: String(doc.companyId), recipientUserIds: recipients, actorId, entityId: String(doc._id), entityType: 'ORG_APPROVAL_REQUEST',
            eventId: `approval:${doc._id}:${key}`, actionUrl: `/requests/${doc._id}`,
            metadata: { requestTitle: doc.title, requestNumber: doc.number, dueAt: iso(doc.dueAt) ?? '', reason: '', stageName: '', ...extra },
        });
    }

    /**
     * ORG 10A: ORG_REQUEST_SUBMITTED to the Company Admins who are not already told to decide
     * (approvers get ORG_APPROVAL_REQUIRED instead, the requester is the actor). One per request
     * (eventId), only while the rule is enforced (publishOrgNotification).
     */
    private static async notifySubmitted(doc: any, actorId: string, started: Array<{ approvers: ResolvedApprover[] }>) {
        try {
            const { DeletionLogService } = await import('../../deletion-log/deletion-log.service.js');
            const admins = await DeletionLogService.companyAdminIds(String(doc.companyId)).catch(() => [] as string[]);
            const approvers = new Set(started.flatMap((s) => s.approvers.map((a) => a.userId)));
            const recipients = admins.map(String).filter((id) => !approvers.has(id) && id !== actorId);
            if (recipients.length) this.notify(doc, 'ORG_REQUEST_SUBMITTED', recipients, actorId, 'submitted');
        } catch { /* a notification never blocks a request */ }
    }

    private static async notifyStage(doc: any, stageIndex: number, actorId: string | null) {
        const stage = (doc.stages as any[]).find((s) => s.index === stageIndex);
        if (!stage) return;
        this.notify(doc, 'ORG_APPROVAL_REQUIRED', (stage.approvers ?? []).map((a: any) => String(a.userId)), actorId, `stage:${stageIndex}`, { stageName: stage.name, dueAt: iso(stage.dueAt) ?? '' });
    }

    private static emit(doc: any) {
        const approvers = (doc.stages ?? []).flatMap((s: any) => (s.approvers ?? []).map((a: any) => String(a.userId)));
        emitOrgEvent('company:approvals_updated', String(doc.companyId), [String(doc.requesterUserId), ...approvers], { requestId: String(doc._id), status: doc.status });
    }

    // ── Reads ────────────────────────────────────────────────────────────────

    /** Requester, any approver (stored), anyone who decided, Company Admins. */
    private static async canSee(actor: RequestActor, doc: any): Promise<boolean> {
        if (actor.isAdmin || String(doc.requesterUserId) === actor.userId) return true;
        return (doc.stages ?? []).some((s: any) => (s.approvers ?? []).some((a: any) => String(a.userId) === actor.userId) || (s.decisions ?? []).some((d: any) => String(d.userId) === actor.userId));
    }

    private static tabFilter(actor: RequestActor, tab: RequestTab): Record<string, unknown> {
        const me = toOid(actor.userId);
        const participant = { $or: [{ requesterUserId: me }, { 'stages.approvers.userId': me }, { 'stages.decisions.userId': me }] };
        switch (tab) {
            case 'MINE': return { requesterUserId: me };
            case 'PENDING': return { status: { $in: OPEN_STATUSES }, stages: { $elemMatch: { status: 'PENDING', 'approvers.userId': me, 'decisions.userId': { $ne: me } } } };
            case 'OVERDUE': return { status: { $in: OPEN_STATUSES }, dueAt: { $ne: null, $lte: new Date() }, ...(actor.isAdmin ? {} : participant) };
            case 'HISTORY': return actor.isAdmin ? {} : participant;
            default: return { status: { $in: TAB_STATUS[tab] ?? [] }, ...(actor.isAdmin ? {} : participant) };
        }
    }

    static async list(actor: RequestActor, q: { tab?: RequestTab; requestType?: string; status?: string; departmentId?: string; teamId?: string; search?: string; page?: number; limit?: number }) {
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 100);
        const filter: Record<string, unknown> = { companyId: toOid(actor.companyId), ...this.tabFilter(actor, q.tab ?? 'MINE') };
        if (q.requestType) filter.requestType = q.requestType;
        if (q.status && (q.tab === 'HISTORY' || q.tab === 'MINE' || !q.tab)) filter.status = q.status;
        if (q.departmentId && isObjectId(q.departmentId)) filter['units.departmentIds'] = toOid(q.departmentId);
        if (q.teamId && isObjectId(q.teamId)) filter['units.teamIds'] = toOid(q.teamId);
        if (q.search?.trim()) {
            const { buildSearchRegex } = await import('../../../utils/regex.js');
            const rx = buildSearchRegex(q.search.trim());
            filter.$and = [{ $or: [{ title: rx }, { number: rx }] }];
        }
        const [docs, total] = await Promise.all([
            OrgApprovalRequest.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgApprovalRequest.countDocuments(filter),
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items: await this.views(actor, docs as any[]), pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages } };
    }

    /** Counts per tab (one aggregation). */
    static async counts(actor: RequestActor): Promise<Record<RequestTab, number>> {
        const facets: Record<string, any[]> = {};
        for (const tab of REQUEST_TABS) facets[tab] = [{ $match: this.tabFilter(actor, tab) }, { $count: 'n' }];
        const [row]: any[] = await OrgApprovalRequest.aggregate([{ $match: { companyId: toOid(actor.companyId) } }, { $facet: facets }]);
        return Object.fromEntries(REQUEST_TABS.map((t) => [t, row?.[t]?.[0]?.n ?? 0])) as Record<RequestTab, number>;
    }

    static async get(actor: RequestActor, id: string): Promise<RequestView> {
        const doc = await this.load(actor.companyId, id);
        if (!(await this.canSee(actor, doc))) throw fail(404, 'Request not found.', 'REQUEST_NOT_FOUND');
        return (await this.views(actor, [doc]))[0];
    }

    static async timeline(actor: RequestActor, id: string): Promise<TimelineEntry[]> {
        const doc = await this.load(actor.companyId, id);
        if (!(await this.canSee(actor, doc))) throw fail(404, 'Request not found.', 'REQUEST_NOT_FOUND');
        const rows: any[] = await OrgApprovalEvent.find({ companyId: toOid(actor.companyId), requestId: doc._id }).sort({ createdAt: 1, _id: 1 }).limit(500).lean();
        const names = await userNames(rows.flatMap((r) => [r.actorId ? String(r.actorId) : null, r.actingFor?.userId ? String(r.actingFor.userId) : null]));
        return rows.map((r) => ({
            id: String(r._id), type: r.type,
            actor: r.actorId ? { id: String(r.actorId), name: names.get(String(r.actorId)) ?? null } : null,
            actingFor: r.actingFor?.userId ? { userId: String(r.actingFor.userId), name: names.get(String(r.actingFor.userId)) ?? null, delegationId: r.actingFor.delegationId ? String(r.actingFor.delegationId) : null } : null,
            stageIndex: r.stageIndex ?? null, fromStatus: r.fromStatus ?? null, toStatus: r.toStatus ?? null, decision: r.decision ?? null, comment: r.comment ?? null,
            details: r.details ?? null, createdAt: iso(r.createdAt),
        }));
    }

    /** Request views (names, units, capabilities) in a fixed number of queries. */
    private static async views(actor: RequestActor, docs: any[]): Promise<RequestView[]> {
        if (!docs.length) return [];
        const teamIds = [...new Set(docs.flatMap((d) => [d.units?.sourceTeamId, d.units?.destinationTeamId]).filter(Boolean).map(String))];
        const userIds = docs.flatMap((d) => [String(d.requesterUserId), ...(d.stages ?? []).flatMap((s: any) => [
            ...(s.approvers ?? []).flatMap((a: any) => [String(a.userId), a.actingFor?.userId ? String(a.actingFor.userId) : null]),
            ...(s.decisions ?? []).map((x: any) => String(x.userId)),
        ])]);
        const [tree, teams, names] = await Promise.all([
            departmentTree(actor.companyId),
            teamIds.length ? Team.find({ companyId: toOid(actor.companyId), _id: { $in: teamIds.map(toOid) } }).select('name').lean() : Promise.resolve([] as any[]),
            userNames(userIds),
        ]);
        const teamName = new Map((teams as any[]).map((t) => [String(t._id), t.name as string]));
        const now = Date.now();
        const unit = (deptId: unknown, teamId: unknown) => (deptId || teamId ? {
            departmentId: deptId ? String(deptId) : null, departmentName: deptId ? tree.get(String(deptId))?.name ?? null : null,
            teamId: teamId ? String(teamId) : null, teamName: teamId ? teamName.get(String(teamId)) ?? null : null,
        } : null);
        return docs.map((d) => {
            const config: WorkflowConfig | null = d.workflowSnapshot ?? null;
            const stages: StageView[] = (d.stages ?? []).map((s: any) => ({
                index: s.index, key: s.key, name: s.name, strategy: s.strategy, status: s.status,
                approvers: (s.approvers ?? []).map((a: any) => ({
                    userId: String(a.userId), companyMemberId: a.companyMemberId ? String(a.companyMemberId) : null, name: names.get(String(a.userId)) ?? null, ruleType: a.ruleType,
                    actingFor: a.actingFor?.userId ? { userId: String(a.actingFor.userId), name: names.get(String(a.actingFor.userId)) ?? null, delegationId: String(a.actingFor.delegationId) } : null, fallback: Boolean(a.fallback),
                })),
                decisions: (s.decisions ?? []).map((x: any) => ({
                    userId: String(x.userId), name: names.get(String(x.userId)) ?? null, decision: x.decision, reason: x.reason ?? null, at: iso(x.at) ?? '',
                    actingFor: x.actingFor?.userId ? { userId: String(x.actingFor.userId), delegationId: String(x.actingFor.delegationId) } : null,
                })),
                startedAt: iso(s.startedAt), dueAt: iso(s.dueAt), overdue: s.status === 'PENDING' && !!s.dueAt && new Date(s.dueAt).getTime() < now,
                escalationLevel: s.escalationLevel ?? 0, remindersSent: s.remindersSent ?? 0,
            }));
            const pendingStages = stages.filter((s) => s.status === 'PENDING');
            const decidedHere = (s: StageView) => s.decisions.some((x) => x.userId === actor.userId);
            const listedApprover = pendingStages.some((s) => s.approvers.some((a) => a.userId === actor.userId) && !decidedHere(s));
            const open = OPEN_STATUSES.includes(d.status);
            const isRequester = String(d.requesterUserId) === actor.userId;
            const subject = (d.subjectUserIds ?? []).map(String).includes(actor.userId);
            const blocked = !open ? 'This request is not waiting for a decision.' : isRequester || subject ? 'You cannot decide a request you made or one that changes your placement.'
                : !listedApprover ? 'You are not an approver of the current stage.' : null;
            const allApproved = stages.length > 0 && stages.every((s) => s.status === 'APPROVED');
            const capabilities: RequestCapabilities = {
                canApprove: open && listedApprover && !isRequester && !subject,
                canReject: open && listedApprover && !isRequester && !subject,
                canComment: true,
                canWithdraw: isRequester && config?.cancellation?.requesterMayWithdraw !== false && ['DRAFT', ...OPEN_STATUSES, 'NEEDS_REVIEW'].includes(d.status),
                canCancel: actor.isAdmin && ['DRAFT', ...OPEN_STATUSES, 'APPROVED', 'NEEDS_REVIEW', 'EXECUTION_FAILED'].includes(d.status) && !(OPEN_STATUSES.includes(d.status) && config?.cancellation?.adminMayCancel === false),
                canResubmit: (isRequester || actor.isAdmin) && RESUBMITTABLE.includes(d.status) && d.status !== 'DRAFT' && RESUBMITTABLE_KINDS.includes(d.payload?.kind),
                canReassign: actor.isAdmin && (open || d.status === 'NEEDS_REVIEW'),
                canEscalate: open && (actor.isAdmin || (isRequester && !!d.dueAt && new Date(d.dueAt).getTime() < now)),
                canRetryExecution: actor.isAdmin && ['EXECUTION_FAILED', 'NEEDS_REVIEW'].includes(d.status) && allApproved,
                decisionBlockedReason: blocked,
            };
            const current = new Map<string, string | null>();
            for (const s of pendingStages) for (const a of s.approvers) if (!s.decisions.some((x) => x.userId === a.userId)) current.set(a.userId, a.name);
            return {
                id: String(d._id), number: d.number, requestType: d.requestType, typeLabel: REQUEST_TYPE_INFO[d.requestType as RequestType]?.label ?? d.requestType, title: d.title, status: d.status,
                requester: { userId: String(d.requesterUserId), name: names.get(String(d.requesterUserId)) ?? null },
                source: unit(d.units?.sourceDepartmentId, d.units?.sourceTeamId), destination: unit(d.units?.destinationDepartmentId, d.units?.destinationTeamId),
                summary: d.summary ?? null, reason: d.reason ?? null,
                workflow: d.workflowId ? { id: String(d.workflowId), name: config?.name ?? 'Workflow', revision: d.workflowRevision ?? 1, stageMode: config?.stageMode ?? 'SEQUENTIAL' } : null,
                stages, currentApprovers: [...current.entries()].map(([userId, name]) => ({ userId, name })),
                dueAt: iso(d.dueAt), overdue: open && !!d.dueAt && new Date(d.dueAt).getTime() < now,
                execution: d.execution && d.execution.status !== 'NOT_STARTED' ? { status: d.execution.status, result: d.execution.result ?? null, error: d.execution.error ?? null, completedAt: iso(d.execution.completedAt) } : null,
                revision: d.revision ?? 1, previousRequestId: d.previousRequestId ? String(d.previousRequestId) : null,
                capabilities, version: d.version ?? 0, submittedAt: iso(d.submittedAt), createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
            };
        });
    }

    /** Workflow preview for the builder: the approvers each stage would have for sample units. */
    static async previewWorkflow(companyId: string, config: WorkflowConfig, units: Classified['units'], requesterUserId: string) {
        const scope: RequestScope = {
            companyId, requesterUserId, subjectUserIds: [],
            units: { departmentIds: units.departmentIds, teamIds: units.teamIds, sourceDepartmentId: units.sourceDepartmentId ?? null, destinationDepartmentId: units.destinationDepartmentId ?? null, sourceTeamId: units.sourceTeamId ?? null, destinationTeamId: units.destinationTeamId ?? null },
        };
        const stages = [];
        for (const s of config.stages) {
            const approvers = await ApprovalApprovers.resolve(scope, s.approvers);
            const fallback = approvers.length ? [] : await ApprovalApprovers.fallback(scope);
            stages.push({ key: s.key, name: s.name, strategy: s.strategy, deadlineHours: s.deadlineHours, approvers, fallback, warning: !approvers.length ? (fallback.length ? 'Nobody matches these rules here: Company Admins would decide.' : 'Nobody could decide this stage: requests would need review.') : null });
        }
        const selected = config.enabled ? await (await import('./approval-workflow.service.js')).ApprovalWorkflowService.select(companyId, config.requestType, units) : null;
        return { stages, selectedWorkflow: selected ? { id: selected.id, name: selected.name, revision: selected.revision } : null };
    }

    /** Re-reads the workflow document (for the controller's audit of workflow changes). */
    static async workflowConfig(companyId: string, id: string) {
        const doc: any = await OrgApprovalWorkflow.findOne({ _id: toOid(id), companyId: toOid(companyId) }).lean();
        return doc ? configOf(doc) : null;
    }
}

export default ApprovalRequestService;
