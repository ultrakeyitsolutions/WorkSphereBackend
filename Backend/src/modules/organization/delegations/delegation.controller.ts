/**
 * Temporary delegation (ORG 8): /api/v1/organization-delegations.
 *
 *   GET  /access                        enabled, canManage, rolloutMode (always 200)
 *   GET  /dashboard                     counts (Company Admins)
 *   GET  /                              list with filters and search (Company Admins)
 *   GET  /mine?direction&current        delegated to me / by me (any active member)
 *   GET  /acting?departmentId|teamId|companyMemberId   acting responsibilities in force
 *   GET  /delegable-permissions         what may be selected (labels, scopes)
 *   GET  /eligible-delegates?type&departmentId|teamId&search&page
 *   GET  /coverage-suggestion           the caller's positions that could be covered (leave)
 *   POST /preview                       validation, conflicts and permission impact
 *   POST /                              create (draft: true keeps it as a draft)
 *   GET  /:id | /:id/history
 *   PATCH /:id                          edit a draft
 *   POST /:id/submit | approve | reject | extend | revoke | cancel | suspend | resume
 *
 * 404 while rule organization-delegation is off for the company (except /access). Employees only
 * ever propose their own responsibilities, always for approval. Every change is audited.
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
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { DELEGABLE_PERMISSIONS, orgPermissionCatalogue } from '../permissions/org-permission-catalogue';
import { isCompanyAdminForOrganization } from '../transfers/org-transfer.authorization';
import { DelegationActor, DelegationService } from './delegation.service';
import {
    actingQuerySchema, createSchema, eligibleQuerySchema, extendSchema, historyQuerySchema, idSchema, listQuerySchema, mineQuerySchema, previewSchema,
    suspendSchema, updateDraftSchema, versionSchema,
} from './delegation.validator';
import type { DelegationInput } from './delegation.types';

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

async function actorOf(req: AuthenticatedRequest): Promise<DelegationActor> {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    if (!isOrganizationFoundationEnabled(companyId) || OrgPermissionEngine.delegationMode(companyId) === 'off') {
        throw new AppError('Temporary delegation is not available for your organization yet.', 404, { code: 'DELEGATION_DISABLED' });
    }
    const role = String(req.user?.role ?? '');
    const isAdmin = await isCompanyAdminForOrganization({ userId, companyId, role });
    return { userId, companyId, role, isAdmin };
}

const requireAdmin = (a: DelegationActor) => {
    if (!a.isAdmin) throw new AppError('Only Company Admins can manage delegations.', 403, { code: 'NOT_AUTHORIZED' });
};

async function audit(req: AuthenticatedRequest, a: DelegationActor, action: AuditAction, delegationId: string, description: string, metadata: Record<string, unknown> = {}) {
    await AuditLogService.log({
        action, actorId: a.userId, actorRole: a.role || null, companyId: a.companyId, description,
        metadata: { delegationId, actingAuthority: a.isAdmin ? 'COMPANY_ADMIN' : 'SELF', ...metadata },
        req,
    } as any).catch(() => undefined);
}

/** GET /access */
export const getDelegationAccess = handle(async (req, res) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    const mode = companyId && isOrganizationFoundationEnabled(companyId) ? OrgPermissionEngine.delegationMode(companyId) : 'off';
    if (!userId || mode === 'off') return sendSuccess(res, 'Delegation access', { enabled: false, canManage: false, rolloutMode: 'off', enforced: false });
    const canManage = await isCompanyAdminForOrganization({ userId, companyId, role: String(req.user?.role ?? '') });
    const member = await OrgPermissionEngine.member(companyId, userId);
    // ORG 10A: the company timezone. Clients enter and show delegation times in it; the API keeps
    // storing UTC instants (ISO with offset), so every device means the same moment.
    const { TimezoneUtils } = await import('../../attendance/utils/timezone.utils.js');
    const timezone = await TimezoneUtils.getCompanyTimezone(companyId).catch(() => 'UTC');
    return sendSuccess(res, 'Delegation access', {
        enabled: true, canManage, rolloutMode: mode, enforced: mode === 'enforce' && OrgPermissionEngine.mode(companyId) === 'enforce',
        companyMemberId: member?.companyMemberId ?? null, timezone: timezone || 'UTC',
    });
});

export const getDashboard = handle(async (req, res) => {
    const a = await actorOf(req);
    requireAdmin(a);
    return sendSuccess(res, 'Delegation dashboard', await DelegationService.dashboard(a.companyId));
});

export const listDelegations = handle(async (req, res) => {
    const a = await actorOf(req);
    requireAdmin(a);
    const q = parse(listQuerySchema, req.query, false);
    return sendSuccess(res, 'Delegations', await DelegationService.list(a.companyId, { ...q, expiringSoon: q.expiringSoon === 'true' }));
});

export const getMine = handle(async (req, res) => {
    const a = await actorOf(req);
    const q = parse(mineQuerySchema, req.query, false);
    return sendSuccess(res, 'My delegations', await DelegationService.mine(a.companyId, a.userId, { direction: q.direction, current: q.current === undefined ? undefined : q.current === 'true', page: q.page, limit: q.limit }));
});

export const getActing = handle(async (req, res) => {
    const a = await actorOf(req);
    const q = parse(actingQuerySchema, req.query, false);
    if (!a.isAdmin) {
        const me = await OrgPermissionEngine.member(a.companyId, a.userId);
        if (!q.companyMemberId || q.companyMemberId !== me?.companyMemberId) throw new AppError('Only Company Admins can view acting responsibilities of others.', 403, { code: 'NOT_AUTHORIZED' });
    }
    return sendSuccess(res, 'Acting responsibilities', { items: await DelegationService.actingFor(a.companyId, q) });
});

export const getDelegablePermissions = handle(async (req, res) => {
    const a = await actorOf(req);
    const catalogue = orgPermissionCatalogue(a.companyId);
    const items = catalogue.permissions.filter((p) => DELEGABLE_PERMISSIONS.includes(p.key)).map((p) => ({ key: p.key, label: p.label, module: p.module, resource: p.resource, sensitive: p.sensitive }));
    return sendSuccess(res, 'Delegable permissions', { items });
});

export const getEligibleDelegates = handle(async (req, res) => {
    const a = await actorOf(req);
    const q = parse(eligibleQuerySchema, req.query, false);
    if (!a.isAdmin) {
        const me = await OrgPermissionEngine.member(a.companyId, a.userId);
        if (q.sourceCompanyMemberId && q.sourceCompanyMemberId !== me?.companyMemberId) throw new AppError('You can only delegate your own responsibilities.', 403, { code: 'NOT_AUTHORIZED' });
        q.sourceCompanyMemberId = me?.companyMemberId ?? undefined;
    }
    return sendSuccess(res, 'Eligible delegates', await DelegationService.eligibleDelegates(a.companyId, q));
});

export const getCoverageSuggestion = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Coverage suggestion', await DelegationService.coverageSuggestion(a.companyId, a.userId));
});

async function assertOwnSource(a: DelegationActor, input: DelegationInput) {
    if (a.isAdmin) return;
    const me = await OrgPermissionEngine.member(a.companyId, a.userId);
    if (!me || me.companyMemberId !== input.sourceCompanyMemberId) throw new AppError('You can only delegate your own responsibilities.', 403, { code: 'NOT_AUTHORIZED' });
}

export const previewDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const body = parse(previewSchema, req.body);
    await assertOwnSource(a, body.delegation as DelegationInput);
    return sendSuccess(res, 'Delegation preview', await DelegationService.preview(a, body.delegation as DelegationInput, body.excludeId));
});

export const createDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const body = parse(createSchema, req.body);
    await assertOwnSource(a, body.delegation as DelegationInput);
    const view = await DelegationService.create(a, body.delegation as DelegationInput, { draft: Boolean(body.draft) });
    await audit(req, a, body.draft ? AuditAction.ORG_DELEGATION_CREATED : AuditAction.ORG_DELEGATION_SUBMITTED, view.id,
        `${view.typeLabel}: ${view.delegate.name ?? 'delegate'} for ${view.source.name ?? 'holder'} (${view.status})`,
        { type: view.type, status: view.status, previousStatus: null, permissions: view.permissions, startAt: view.startAt, endAt: view.endAt, reason: view.reason, leaveRequestId: view.leaveRequestId });
    return sendSuccess(res, body.draft ? 'Draft saved' : 'Delegation submitted', view, 201);
});

export const getDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    return sendSuccess(res, 'Delegation', await DelegationService.get(a, parse(idSchema, req.params.id, false)));
});

export const getDelegationHistory = handle(async (req, res) => {
    const a = await actorOf(req);
    const q = parse(historyQuerySchema, req.query, false);
    return sendSuccess(res, 'Delegation history', await DelegationService.history(a, parse(idSchema, req.params.id, false), q));
});

export const updateDraft = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(updateDraftSchema, req.body);
    await assertOwnSource(a, body.delegation as DelegationInput);
    return sendSuccess(res, 'Draft saved', await DelegationService.updateDraft(a, id, body.delegation as DelegationInput, body.version));
});

export const submitDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(versionSchema, req.body);
    const view = await DelegationService.submit(a, id, body.version);
    await audit(req, a, AuditAction.ORG_DELEGATION_SUBMITTED, id, `${view.typeLabel} submitted (${view.status})`, { previousStatus: 'DRAFT', status: view.status });
    return sendSuccess(res, view.status === 'PENDING_APPROVAL' ? 'Submitted for approval' : 'Delegation scheduled', view);
});

export const approveDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    requireAdmin(a);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(versionSchema, req.body);
    const result = await DelegationService.approve(a.companyId, id, a.userId, { actor: a, reason: body.reason ?? null });
    await audit(req, a, AuditAction.ORG_DELEGATION_APPROVED, id, 'Delegation approved', { previousStatus: 'PENDING_APPROVAL', status: result.status, decision: 'APPROVED', reason: body.reason ?? null });
    return sendSuccess(res, 'Delegation approved', await DelegationService.get(a, id));
});

export const rejectDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    requireAdmin(a);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(suspendSchema, req.body);
    await DelegationService.reject(a.companyId, id, a.userId, { actor: a, reason: body.reason });
    await audit(req, a, AuditAction.ORG_DELEGATION_REJECTED, id, 'Delegation rejected', { previousStatus: 'PENDING_APPROVAL', status: 'REJECTED', decision: 'REJECTED', reason: body.reason });
    return sendSuccess(res, 'Delegation rejected', await DelegationService.get(a, id));
});

export const extendDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(extendSchema, req.body);
    const result = await DelegationService.extend(a, a.companyId, id, body.endAt, body.version, body.reason ?? null);
    await audit(req, a, AuditAction.ORG_DELEGATION_EXTENDED, id, result.extended ? 'Delegation extended' : 'Delegation extension submitted for approval',
        { endAt: body.endAt, reason: body.reason ?? null, requestId: result.requestId, extended: result.extended });
    return sendSuccess(res, result.extended ? 'Delegation extended' : 'Extension submitted for approval', { ...(await DelegationService.get(a, id)), extensionRequestId: result.requestId });
});

export const revokeDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(versionSchema, req.body);
    const before = await DelegationService.get(a, id);
    await DelegationService.revoke(a, id, body.version, body.reason ?? null);
    await audit(req, a, AuditAction.ORG_DELEGATION_REVOKED, id, 'Delegation revoked', { previousStatus: before.status, status: 'REVOKED', reason: body.reason ?? null });
    return sendSuccess(res, 'Delegation revoked', await DelegationService.get(a, id));
});

export const cancelDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(versionSchema, req.body);
    const before = await DelegationService.get(a, id);
    await DelegationService.cancel(a, id, body.version, body.reason ?? null);
    await audit(req, a, AuditAction.ORG_DELEGATION_CANCELLED, id, 'Delegation cancelled', { previousStatus: before.status, status: 'CANCELLED', reason: body.reason ?? null });
    return sendSuccess(res, 'Delegation cancelled', await DelegationService.get(a, id));
});

export const suspendDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(suspendSchema, req.body);
    const before = await DelegationService.get(a, id);
    await DelegationService.suspend(a, id, body.version, body.reason);
    await audit(req, a, AuditAction.ORG_DELEGATION_SUSPENDED, id, 'Delegation suspended', { previousStatus: before.status, status: 'SUSPENDED', reason: body.reason });
    return sendSuccess(res, 'Delegation suspended', await DelegationService.get(a, id));
});

export const resumeDelegation = handle(async (req, res) => {
    const a = await actorOf(req);
    const id = parse(idSchema, req.params.id, false);
    const body = parse(versionSchema, req.body);
    const result = await DelegationService.resume(a, id, body.version);
    await audit(req, a, AuditAction.ORG_DELEGATION_RESUMED, id, 'Delegation resumed', { previousStatus: 'SUSPENDED', status: result.status });
    return sendSuccess(res, 'Delegation resumed', await DelegationService.get(a, id));
});
