/**
 * Organization transfers and swaps (ORG 6E / 6F / 6G): /api/v1/organization-transfers.
 *
 * 404 while the organization foundation is off for the company. Previews are authorized like the
 * change itself (a delegated person sees only what they could do). Execution needs `confirm: true`
 * and the preview's `basis`. Every completed change is audited with the actor, reason, previous
 * and resulting relationships and the permission impact.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { withRequestReuse, bumpPolicyRevision } from '../../access-control/access-context';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { emitDepartmentsUpdated } from '../department-events';
import { emitTeamsUpdated } from '../../teams/organization/team-organization.events';
import { notifyOrganizationAccessChanged, OrgPermissionEngine } from '../permissions/org-permission-engine';
import { OrgTransferService } from './org-transfer.service';
import { authorizeTransfer, isCompanyAdminForOrganization } from './org-transfer.authorization';
import { ApprovalGate } from '../approvals/approval-gate';
import { swapExecuteSchema, swapPreviewSchema, transferExecuteSchema, transferHistoryQuerySchema, transferPreviewSchema } from './org-transfer.validator';
import type { SwapInput, TransferInput } from './org-transfer.types';

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    if (!isOrganizationFoundationEnabled(String(companyId))) {
        throw new AppError('Organization transfers are not available for your organization yet.', 404, { code: 'ORGANIZATION_FOUNDATION_DISABLED' });
    }
    return { userId: String(userId), companyId: String(companyId), role: String(req.user?.role ?? '') };
};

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

const AUDIT_ACTION: Record<string, AuditAction> = {
    'TRANSFER:EMPLOYEE': AuditAction.ORG_EMPLOYEE_TRANSFERRED,
    'TRANSFER:TEAM': AuditAction.ORG_TEAM_TRANSFERRED,
    'TRANSFER:DEPARTMENT_HEAD': AuditAction.ORG_LEADERSHIP_TRANSFERRED,
    'SWAP:DEPARTMENT_HEAD': AuditAction.ORG_LEADERSHIP_SWAPPED,
    'SWAP:TEAM_LEAD': AuditAction.ORG_LEADERSHIP_SWAPPED,
    'SWAP:TEAM_OPERATOR': AuditAction.ORG_MEMBERS_SWAPPED,
    'SWAP:TEAM_MEMBER': AuditAction.ORG_MEMBERS_SWAPPED,
};

/** GET /organization-transfers/access: whether the screens offer transfers to this person. */
export const getTransferAccess = handle(async (req, res) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId || !isOrganizationFoundationEnabled(companyId)) return sendSuccess(res, 'Transfer access', { enabled: false, canManage: false, delegated: false });
    const canManage = await isCompanyAdminForOrganization({ userId, companyId, role: String(req.user?.role ?? '') });
    return sendSuccess(res, 'Transfer access', { enabled: true, canManage, delegated: !canManage && OrgPermissionEngine.mode(companyId) === 'enforce', rolloutMode: OrgPermissionEngine.mode(companyId) });
});

/** POST /organization-transfers/transfers/preview */
export const previewTransfer = handle(async (req, res) => {
    const s = session(req);
    const { transfer, page } = parse(transferPreviewSchema, req.body);
    await authorizeTransfer(s, transfer as TransferInput, false);
    return sendSuccess(res, 'Transfer preview', await OrgTransferService.preview(s.companyId, transfer as TransferInput, false, page ?? 1));
});

/** POST /organization-transfers/swaps/preview */
export const previewSwap = handle(async (req, res) => {
    const s = session(req);
    const { swap, page } = parse(swapPreviewSchema, req.body);
    await authorizeTransfer(s, swap as SwapInput, true);
    return sendSuccess(res, 'Swap preview', await OrgTransferService.preview(s.companyId, swap as SwapInput, true, page ?? 1));
});

async function run(req: AuthenticatedRequest, res: Response, input: TransferInput | SwapInput, swap: boolean, basis: any, reason: string | null | undefined) {
    const s = session(req);
    const authorizedAs = await authorizeTransfer(s, input, swap);
    // ORG 9: an applicable approval workflow (rule enforced) turns this into a request instead.
    if (ApprovalGate.mode(s.companyId) !== 'off') {
        const classified = await ApprovalGate.classifyTransfer(s.companyId, input, swap);
        await ApprovalGate.assertDirectAllowed(s.companyId, classified, { isAdmin: authorizedAs === 'COMPANY_ADMIN', userId: s.userId });
    }
    const result = await OrgTransferService.execute({ companyId: s.companyId, userId: s.userId, authorizedAs }, input, swap, basis, reason ?? null);
    const { plan, subjects, affectedUserIds } = result;
    // Realtime: open screens re-read; only the people involved refresh their permissions (ORG 6I).
    bumpPolicyRevision();
    for (const teamId of plan.teamIds) emitTeamsUpdated(s.companyId, { teamId, action: swap ? 'SWAPPED' : 'TRANSFERRED', affectedIds: affectedUserIds, targeted: true });
    for (const departmentId of plan.departmentIds) emitDepartmentsUpdated(s.companyId, { departmentId, action: 'TEAM_CHANGED', affectedIds: [] });
    if (!plan.teamIds.length) notifyOrganizationAccessChanged(s.companyId, swap ? 'SWAP' : 'TRANSFER', affectedUserIds);
    await AuditLogService.log({
        action: AUDIT_ACTION[`${plan.operation}:${plan.kind}`] ?? AuditAction.ORG_EMPLOYEE_TRANSFERRED,
        actorId: s.userId, actorRole: req.user?.role ?? null, companyId: s.companyId, description: plan.summary,
        metadata: {
            transferId: result.id, operation: plan.operation, kind: plan.kind, mode: plan.mode, authorizedAs, reason: reason ?? null,
            source: plan.source, destination: plan.destination,
            subjects: subjects.map((x) => ({ companyMemberId: x.companyMemberId, before: x.current, after: x.after, gained: x.permissions.gained, lost: x.permissions.lost, basis: x.permissions.basis })),
        },
        req,
    } as any).catch(() => undefined);
    return sendSuccess(res, swap ? 'Swap completed' : 'Transfer completed', { id: result.id, summary: plan.summary, subjects, affectedCount: affectedUserIds.length }, 201);
}

/** POST /organization-transfers/transfers */
export const executeTransfer = handle(async (req, res) => {
    const body = parse(transferExecuteSchema, req.body);
    return run(req, res, body.transfer as TransferInput, false, body.basis, body.reason);
});

/** POST /organization-transfers/swaps */
export const executeSwap = handle(async (req, res) => {
    const body = parse(swapExecuteSchema, req.body);
    return run(req, res, body.swap as SwapInput, true, body.basis, body.reason);
});

/** GET /organization-transfers/history?companyMemberId&teamId&departmentId&page&limit (Company Admins). */
export const getTransferHistory = handle(async (req, res) => {
    const s = session(req);
    if (!(await isCompanyAdminForOrganization(s))) throw new AppError('Only Company Admins can view transfer history.', 403, { code: 'NOT_AUTHORIZED' });
    const query = parse(transferHistoryQuerySchema, req.query, false);
    return sendSuccess(res, 'Transfer history', await OrgTransferService.history(s.companyId, query));
});
