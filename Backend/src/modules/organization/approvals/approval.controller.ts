/**
 * Organizational approval workflows (ORG 9): /api/v1/organization-approvals.
 *
 *   GET  /access                                 enabled, rolloutMode, canManageWorkflows, counts (always 200)
 *   GET  /request-types                          supported / unsupported types (labels, executors)
 *   Workflows (Company Admins; off: 404)
 *   GET  /workflows?requestType&enabled&departmentId&teamId&search&page
 *   POST /workflows                              create (a revision is stored)
 *   POST /workflows/preview                      who would approve, for sample units
 *   GET  /workflows/:id | /workflows/:id/revisions
 *   PUT  /workflows/:id                          edit (new revision; version-checked)
 *   POST /workflows/:id/enable | disable | duplicate | restore | archive
 *   Requests (any active member; what they see is limited to their own and those they decide)
 *   POST /check                                  DIRECT / APPROVAL / NOT_ALLOWED for one operation
 *   POST /requests                               submit (or draft) a transfer / swap / membership change,
 *                                                a bulk membership assignment or a team creation (ORG 10A)
 *   GET  /requests?tab&requestType&status&departmentId&teamId&search&page
 *   GET  /requests/counts
 *   GET  /requests/:id | /requests/:id/timeline
 *   POST /requests/:id/decide | comment | withdraw | cancel | resubmit | escalate | reassign | retry | submit
 *
 * Writes need rule organization-approvals ENFORCED (shadow: reads and workflow setup only).
 * Every change is audited.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { withRequestReuse } from '../../access-control/access-context';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { authorizeTransfer, isCompanyAdminForOrganization } from '../transfers/org-transfer.authorization';
import type { SwapInput, TransferInput } from '../transfers/org-transfer.types';
import type { BulkMembershipInput, MembershipChange } from '../memberships/membership.types';
import { ApprovalGate } from './approval-gate';
import { ApprovalRequestService, RequestActor } from './approval-request.service';
import { ApprovalWorkflowService } from './approval-workflow.service';
import { REQUEST_TYPE_INFO, REQUEST_TYPES, TeamCreationInput, WorkflowConfig } from './approval.types';
import {
    checkSchema, commentSchema, createWorkflowSchema, decideSchema, escalateSchema, idSchema, previewWorkflowSchema, reassignSchema, requestListQuerySchema,
    restoreWorkflowSchema, revisionsQuerySchema, submitSchema, updateWorkflowSchema, versionReasonSchema, workflowListQuerySchema, workflowVersionSchema,
} from './approval.validator';

const parse = <T>(schema: ZodType<T>, value: unknown, body = true): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) {
        const unknownField = result.error.issues.find((i) => i.code === 'unrecognized_keys');
        const message = !body ? 'Invalid query parameters' : unknownField ? 'This request contains fields that cannot be changed here' : 'Some of the information provided is invalid';
        throw AppError.badRequest(message, result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    }
    return result.data;
};

const handle = (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(() => fn(req, res)));

const disabled = () => new AppError('Approval workflows are not available for your organization yet.', 404, { code: 'APPROVALS_DISABLED' });

async function actorOf(req: AuthenticatedRequest, write = false): Promise<RequestActor> {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    const mode = ApprovalGate.mode(companyId);
    if (mode === 'off' || (write && mode !== 'enforce')) throw disabled();
    const role = String(req.user?.role ?? '');
    return { userId, companyId, role, isAdmin: await isCompanyAdminForOrganization({ userId, companyId, role }) };
}

async function adminOf(req: AuthenticatedRequest): Promise<RequestActor> {
    const a = await actorOf(req);
    if (!a.isAdmin) throw new AppError('Only Company Admins can manage approval workflows.', 403, { code: 'NOT_AUTHORIZED' });
    return a;
}

const id = (req: AuthenticatedRequest) => parse(idSchema, req.params.id, false);

async function audit(req: AuthenticatedRequest, a: RequestActor, action: AuditAction, description: string, metadata: Record<string, unknown>) {
    await AuditLogService.log({ action, actorId: a.userId, actorRole: a.role || null, companyId: a.companyId, description, metadata, req } as any).catch(() => undefined);
}

const configFrom = (w: any): WorkflowConfig => ({
    ...w, departmentId: w.departmentId ?? null, teamId: w.teamId ?? null, expireAfterDays: w.expireAfterDays ?? null,
    stages: w.stages.map((s: any, i: number) => ({ ...s, order: i + 1, deadlineHours: s.deadlineHours ?? null, approvers: s.approvers.map((x: any) => ({ type: x.type, companyMemberId: x.companyMemberId ?? null })) })),
});

// ── Access ─────────────────────────────────────────────────────────────────

/** GET /access */
export const getApprovalAccess = handle(async (req, res) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    const mode = companyId && isOrganizationFoundationEnabled(companyId) ? ApprovalGate.mode(companyId) : 'off';
    if (!userId || mode === 'off') return sendSuccess(res, 'Approval access', { enabled: false, rolloutMode: 'off', canManageWorkflows: false, canSubmit: false, counts: null });
    const role = String(req.user?.role ?? '');
    const isAdmin = await isCompanyAdminForOrganization({ userId, companyId, role });
    const counts = await ApprovalRequestService.counts({ userId, companyId, role, isAdmin });
    return sendSuccess(res, 'Approval access', { enabled: true, rolloutMode: mode, canManageWorkflows: isAdmin, canSubmit: mode === 'enforce', counts });
});

/** GET /request-types */
export const getRequestTypes = handle(async (req, res) => {
    await actorOf(req);
    return sendSuccess(res, 'Request types', REQUEST_TYPES.map((t) => ({ requestType: t, ...REQUEST_TYPE_INFO[t] })));
});

// ── Workflows ──────────────────────────────────────────────────────────────

export const listWorkflows = handle(async (req, res) => {
    const a = await adminOf(req);
    const q = parse(workflowListQuerySchema, req.query, false);
    return sendSuccess(res, 'Approval workflows', await ApprovalWorkflowService.list(a.companyId, { ...q, enabled: q.enabled === undefined ? undefined : q.enabled === 'true' }));
});

export const getWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    return sendSuccess(res, 'Approval workflow', await ApprovalWorkflowService.get(a.companyId, id(req)));
});

export const getWorkflowRevisions = handle(async (req, res) => {
    const a = await adminOf(req);
    return sendSuccess(res, 'Workflow history', await ApprovalWorkflowService.revisions(a.companyId, id(req), parse(revisionsQuerySchema, req.query, false)));
});

export const createWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const { workflow } = parse(createWorkflowSchema, req.body);
    const view = await ApprovalWorkflowService.create(a.companyId, a.userId, configFrom(workflow));
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, `Approval workflow "${view.name}" created`, { workflowId: view.id, change: 'CREATED', revision: view.revision, requestType: view.requestType, enabled: view.enabled });
    return sendSuccess(res, 'Workflow created', view, 201);
});

export const updateWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const body = parse(updateWorkflowSchema, req.body);
    const before = await ApprovalRequestService.workflowConfig(a.companyId, id(req));
    const view = await ApprovalWorkflowService.update(a.companyId, a.userId, id(req), configFrom(body.workflow), body.version);
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, `Approval workflow "${view.name}" changed`, { workflowId: view.id, change: 'UPDATED', revision: view.revision, before, after: configFrom(body.workflow) });
    return sendSuccess(res, 'Workflow saved', view);
});

const setEnabled = (enabled: boolean) => handle(async (req, res) => {
    const a = await adminOf(req);
    const { version } = parse(workflowVersionSchema, req.body);
    const view = await ApprovalWorkflowService.setEnabled(a.companyId, a.userId, id(req), enabled, version);
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, `Approval workflow "${view.name}" ${enabled ? 'enabled' : 'disabled'}`, { workflowId: view.id, change: enabled ? 'ENABLED' : 'DISABLED', revision: view.revision });
    return sendSuccess(res, enabled ? 'Workflow enabled' : 'Workflow disabled', view);
});
export const enableWorkflow = setEnabled(true);
export const disableWorkflow = setEnabled(false);

export const duplicateWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const view = await ApprovalWorkflowService.duplicate(a.companyId, a.userId, id(req));
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, `Approval workflow "${view.name}" duplicated`, { workflowId: view.id, change: 'DUPLICATED', from: id(req) });
    return sendSuccess(res, 'Workflow duplicated', view, 201);
});

export const restoreWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const { revision, version } = parse(restoreWorkflowSchema, req.body);
    const view = await ApprovalWorkflowService.restore(a.companyId, a.userId, id(req), revision, version);
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, `Approval workflow "${view.name}" restored to revision ${revision}`, { workflowId: view.id, change: 'RESTORED', restoredFrom: revision, revision: view.revision });
    return sendSuccess(res, 'Revision restored (disabled: review and enable it)', view);
});

export const archiveWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const { version } = parse(workflowVersionSchema, req.body);
    const result = await ApprovalWorkflowService.archive(a.companyId, a.userId, id(req), version);
    await audit(req, a, AuditAction.ORG_APPROVAL_WORKFLOW_CHANGED, 'Approval workflow archived', { workflowId: result.id, change: 'ARCHIVED' });
    return sendSuccess(res, 'Workflow archived', result);
});

export const previewWorkflow = handle(async (req, res) => {
    const a = await adminOf(req);
    const { workflow, units } = parse(previewWorkflowSchema, req.body);
    return sendSuccess(res, 'Workflow preview', await ApprovalRequestService.previewWorkflow(a.companyId, configFrom(workflow), units as any, a.userId));
});

// ── Requests ───────────────────────────────────────────────────────────────

type Operation = { transfer?: TransferInput; swap?: SwapInput; membership?: MembershipChange; bulkMembership?: BulkMembershipInput; teamCreation?: TeamCreationInput };

async function classify(a: RequestActor, op: Operation) {
    if (op.membership) return { c: await ApprovalGate.classifyMembership(a.companyId, op.membership), directlyAllowed: a.isAdmin };
    // ORG 10A: bulk membership and team creation are direct Company Admin operations.
    if (op.bulkMembership) return { c: await ApprovalGate.classifyBulkMembership(a.companyId, op.bulkMembership), directlyAllowed: a.isAdmin };
    if (op.teamCreation) return { c: ApprovalGate.classifyTeamCreation(op.teamCreation), directlyAllowed: a.isAdmin };
    const swap = !!op.swap;
    const input = (op.swap ?? op.transfer) as TransferInput | SwapInput;
    const c = await ApprovalGate.classifyTransfer(a.companyId, input, swap);
    let directlyAllowed = a.isAdmin;
    if (!a.isAdmin) {
        try { directlyAllowed = (await authorizeTransfer(a, input, swap)) === 'DELEGATED'; } catch { directlyAllowed = false; }
    }
    return { c, directlyAllowed };
}

/** POST /check */
export const checkOperation = handle(async (req, res) => {
    const a = await actorOf(req);
    const { operation } = parse(checkSchema, req.body);
    const { c, directlyAllowed } = await classify(a, operation as Operation);
    return sendSuccess(res, 'Operation check', await ApprovalGate.check(a.companyId, { isAdmin: a.isAdmin, userId: a.userId }, c, directlyAllowed));
});

/** POST /requests */
export const submitRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const body = parse(submitSchema, req.body);
    const op = body.operation as Operation;
    const requestId = op.membership
        ? await ApprovalRequestService.submitMembership(a, op.membership, body.basis as any, body.reason ?? null, body.draft ?? false)
        : op.bulkMembership
            ? await ApprovalRequestService.submitBulkMembership(a, op.bulkMembership, body.basis as any, body.reason ?? null, body.draft ?? false)
            : op.teamCreation
                ? await ApprovalRequestService.submitTeamCreation(a, op.teamCreation, body.reason ?? null, body.draft ?? false)
                : await ApprovalRequestService.submitTransfer(a, (op.swap ?? op.transfer) as TransferInput | SwapInput, !!op.swap, body.basis as any, body.reason ?? null, body.draft ?? false);
    const view = await ApprovalRequestService.get(a, requestId);
    await audit(req, a, AuditAction.ORG_REQUEST_SUBMITTED, `${view.number} ${body.draft ? 'drafted' : 'submitted'}: ${view.title}`, { requestId, number: view.number, requestType: view.requestType, status: view.status, workflowId: view.workflow?.id ?? null, workflowRevision: view.workflow?.revision ?? null, reason: body.reason ?? null });
    return sendSuccess(res, body.draft ? 'Draft saved' : 'Request submitted', view, 201);
});

export const listRequests = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Requests', await ApprovalRequestService.list(a, parse(requestListQuerySchema, req.query, false)));
});

export const getRequestCounts = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Request counts', await ApprovalRequestService.counts(a));
});

export const getRequest = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Request', await ApprovalRequestService.get(a, id(req)));
});

export const getRequestTimeline = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Request timeline', await ApprovalRequestService.timeline(a, id(req)));
});

export const decideRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const body = parse(decideSchema, req.body);
    const requestId = id(req);
    const result = await ApprovalRequestService.decide(a, requestId, body.decision, body.reason ?? null, body.version);
    await audit(req, a, AuditAction.ORG_REQUEST_DECIDED, `Request ${body.decision.toLowerCase()}`, { requestId, decision: body.decision, stageIndex: result.stageIndex, status: result.status, reason: body.reason ?? null, actingFor: result.actingFor });
    if (result.status === 'COMPLETED') await audit(req, a, AuditAction.ORG_REQUEST_EXECUTED, 'Approved request carried out', { requestId });
    if (result.status === 'EXECUTION_FAILED' || result.status === 'NEEDS_REVIEW') await audit(req, a, AuditAction.ORG_REQUEST_EXECUTION_FAILED, 'Approved request could not be carried out', { requestId, status: result.status });
    return sendSuccess(res, 'Decision recorded', await ApprovalRequestService.get(a, requestId));
});

export const commentRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { comment } = parse(commentSchema, req.body);
    const requestId = id(req);
    await ApprovalRequestService.comment(a, requestId, comment);
    await audit(req, a, AuditAction.ORG_REQUEST_COMMENTED, 'Comment added to a request', { requestId });
    return sendSuccess(res, 'Comment added', { id: requestId });
});

export const withdrawRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { version, reason } = parse(versionReasonSchema, req.body);
    const result = await ApprovalRequestService.withdraw(a, id(req), version, reason ?? null);
    await audit(req, a, AuditAction.ORG_REQUEST_WITHDRAWN, 'Request withdrawn', { requestId: result.id, reason: reason ?? null });
    return sendSuccess(res, 'Request withdrawn', result);
});

export const cancelRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { version, reason } = parse(versionReasonSchema, req.body);
    const result = await ApprovalRequestService.cancel(a, id(req), version, reason ?? null);
    await audit(req, a, AuditAction.ORG_REQUEST_CANCELLED, 'Request cancelled', { requestId: result.id, reason: reason ?? null });
    return sendSuccess(res, 'Request cancelled', result);
});

export const resubmitRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const previous = id(req);
    const requestId = await ApprovalRequestService.resubmit(a, previous);
    const view = await ApprovalRequestService.get(a, requestId);
    await audit(req, a, AuditAction.ORG_REQUEST_SUBMITTED, `${view.number} resubmitted`, { requestId, previousRequestId: previous, revision: view.revision });
    return sendSuccess(res, 'Request resubmitted', view, 201);
});

export const submitDraftRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { version } = parse(versionReasonSchema, req.body);
    const requestId = await ApprovalRequestService.submitDraft(a, id(req), version);
    const view = await ApprovalRequestService.get(a, requestId);
    await audit(req, a, AuditAction.ORG_REQUEST_SUBMITTED, `${view.number} submitted`, { requestId, draftId: id(req) });
    return sendSuccess(res, 'Request submitted', view, 201);
});

export const escalateRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { reason } = parse(escalateSchema, req.body);
    const result = await ApprovalRequestService.escalate(a, a.companyId, id(req), reason ?? null);
    await audit(req, a, AuditAction.ORG_REQUEST_ESCALATED, 'Request escalated', { requestId: result.id, added: result.added, reason: reason ?? null });
    return sendSuccess(res, 'Request escalated', result);
});

export const reassignRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const body = parse(reassignSchema, req.body);
    const result = await ApprovalRequestService.reassign(a, id(req), body.companyMemberId, body.version, body.reason ?? null);
    await audit(req, a, AuditAction.ORG_REQUEST_REASSIGNED, 'Approver added to a request', { requestId: result.id, companyMemberId: body.companyMemberId, reason: body.reason ?? null });
    return sendSuccess(res, 'Approver added', result);
});

export const retryRequest = handle(async (req, res) => {
    const a = await actorOf(req, true);
    const { version } = parse(versionReasonSchema, req.body);
    const requestId = id(req);
    const result = await ApprovalRequestService.retryExecution(a, requestId, version);
    await audit(req, a, result.executed ? AuditAction.ORG_REQUEST_EXECUTED : AuditAction.ORG_REQUEST_EXECUTION_FAILED, result.executed ? 'Approved request carried out (retry)' : 'Retry failed', { requestId, status: result.status, retry: true });
    return sendSuccess(res, result.executed ? 'Request carried out' : 'The request still could not be carried out', await ApprovalRequestService.get(a, requestId));
});
