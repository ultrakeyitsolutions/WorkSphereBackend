/**
 * Department memberships (ORG 7): /api/v1/organization-memberships.
 *
 *   GET  /access                                 enabled, canManage (always 200)
 *   GET  /me                                     My Organization (any active member; own data only)
 *   GET  /people?search&departmentId&notInDepartmentId&page   company-wide employee search (admins)
 *   GET  /members/:companyMemberId               an employee's organization (admins)
 *   GET  /members/:companyMemberId/history       membership history (admins)
 *   GET  /users/:userId                          an employee's organization by user id (admins)
 *   GET  /departments/:departmentId/members      department members, filters, search (admins)
 *   POST /changes/preview                        impact of one change (admins)
 *   POST /changes                                apply it (confirm + basis) (admins)
 *   POST /bulk/preview | /bulk                   bulk assignment (admins)
 *
 * 404 while the organization foundation is off. Every change is audited (actor, company,
 * department, employee, before / after, reason, permission impact) and recorded in the membership
 * history in the same transaction. Only the person changed is told to refresh (no company-wide refresh).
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
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { isCompanyAdminForOrganization } from '../transfers/org-transfer.authorization';
import { ApprovalGate } from '../approvals/approval-gate';
import { MembershipQueries } from './membership.queries';
import { MembershipService } from './membership.service';
import {
    bulkApplySchema, bulkPreviewSchema, departmentMembersQuerySchema, historyQuerySchema, idSchema, membershipApplySchema, membershipPreviewSchema, peopleQuerySchema,
} from './membership.validator';
import type { MembershipChange } from './membership.types';

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    if (!isOrganizationFoundationEnabled(String(companyId))) {
        throw new AppError('Department memberships are not available for your organization yet.', 404, { code: 'ORGANIZATION_FOUNDATION_DISABLED' });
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

const admin = async (req: AuthenticatedRequest) => {
    const s = session(req);
    if (!(await isCompanyAdminForOrganization(s))) throw new AppError('Only Company Admins can manage department memberships.', 403, { code: 'NOT_AUTHORIZED' });
    return s;
};

const AUDIT: Record<MembershipChange['kind'], (c: MembershipChange) => AuditAction> = {
    ADD: (c) => ((c as any).departments?.some((d: any) => d.primary) ? AuditAction.ORG_PRIMARY_DEPARTMENT_ASSIGNED : AuditAction.ORG_SECONDARY_DEPARTMENT_ADDED),
    CHANGE_PRIMARY: () => AuditAction.ORG_PRIMARY_DEPARTMENT_CHANGED,
    CONVERT_TO_SECONDARY: () => AuditAction.ORG_PRIMARY_DEPARTMENT_CHANGED,
    SUSPEND: () => AuditAction.ORG_MEMBERSHIP_SUSPENDED,
    REACTIVATE: () => AuditAction.ORG_MEMBERSHIP_RESTORED,
    END: () => AuditAction.ORG_MEMBERSHIP_ENDED,
};

/** GET /access */
export const getMembershipAccess = handle(async (req, res) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId || !isOrganizationFoundationEnabled(companyId)) return sendSuccess(res, 'Membership access', { enabled: false, canManage: false });
    const canManage = await isCompanyAdminForOrganization({ userId, companyId, role: String(req.user?.role ?? '') });
    return sendSuccess(res, 'Membership access', { enabled: true, canManage, rolloutMode: OrgPermissionEngine.mode(companyId) });
});

/** GET /me: the caller's own organization. */
export const getMyOrganization = handle(async (req, res) => {
    const s = session(req);
    const data = await MembershipQueries.mine(s.companyId, s.userId, OrgPermissionEngine.mode(s.companyId));
    if (!data) throw new AppError('Your membership in this organization was not found.', 404, { code: 'MEMBER_NOT_FOUND' });
    return sendSuccess(res, 'My organization', data);
});

/** GET /people */
export const searchPeople = handle(async (req, res) => {
    const s = await admin(req);
    const q = parse(peopleQuerySchema, req.query, false);
    return sendSuccess(res, 'Employees', await MembershipQueries.people(s.companyId, { ...q, includeInactive: q.includeInactive === 'true' }));
});

/** GET /members/:companyMemberId */
export const getEmployeeOrganization = handle(async (req, res) => {
    const s = await admin(req);
    const id = parse(idSchema, req.params.companyMemberId, false);
    const data = await MembershipQueries.employee(s.companyId, id, { canManage: true, rolloutMode: OrgPermissionEngine.mode(s.companyId) });
    if (!data) throw new AppError('Employee not found', 404, { code: 'MEMBER_NOT_FOUND' });
    return sendSuccess(res, 'Employee organization', data);
});

/** GET /users/:userId */
export const getEmployeeOrganizationByUser = handle(async (req, res) => {
    const s = await admin(req);
    const id = parse(idSchema, req.params.userId, false);
    const data = await MembershipQueries.employeeByUser(s.companyId, id, { canManage: true, rolloutMode: OrgPermissionEngine.mode(s.companyId) });
    if (!data) throw new AppError('Employee not found', 404, { code: 'MEMBER_NOT_FOUND' });
    return sendSuccess(res, 'Employee organization', data);
});

/** GET /members/:companyMemberId/history */
export const getMembershipHistory = handle(async (req, res) => {
    const s = await admin(req);
    const id = parse(idSchema, req.params.companyMemberId, false);
    const q = parse(historyQuerySchema, req.query, false);
    return sendSuccess(res, 'Membership history', await MembershipQueries.history(s.companyId, id, q));
});

/** GET /departments/:departmentId/members */
export const getDepartmentMembers = handle(async (req, res) => {
    const s = await admin(req);
    const id = parse(idSchema, req.params.departmentId, false);
    const q = parse(departmentMembersQuerySchema, req.query, false);
    const data = await MembershipQueries.departmentMembers(s.companyId, id, q);
    if (!data) throw new AppError('Department not found', 404, { code: 'DEPARTMENT_NOT_FOUND' });
    return sendSuccess(res, 'Department members', data);
});

/** POST /changes/preview */
export const previewChange = handle(async (req, res) => {
    const s = await admin(req);
    const { change } = parse(membershipPreviewSchema, req.body);
    return sendSuccess(res, 'Membership change preview', await MembershipService.preview(s.companyId, change as MembershipChange));
});

/** POST /changes */
export const applyChange = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(membershipApplySchema, req.body);
    const change = body.change as MembershipChange;
    // ORG 9: a workflow that applies to Company Admins (requireForCompanyAdmins) turns this into a request.
    if (ApprovalGate.mode(s.companyId) !== 'off') await ApprovalGate.assertDirectAllowed(s.companyId, await ApprovalGate.classifyMembership(s.companyId, change), { isAdmin: true, userId: s.userId });
    const result = await MembershipService.apply({ companyId: s.companyId, userId: s.userId }, change, body.basis, body.reason ?? null);
    // ORG 7J: open screens re-read; only this person refreshes permissions and scopes.
    bumpPolicyRevision();
    for (const departmentId of result.departmentIds) emitDepartmentsUpdated(s.companyId, { departmentId, action: 'MEMBERSHIP_CHANGED', affectedIds: [result.companyMemberId], affectedUserIds: [result.userId] });
    for (const teamId of result.teamIds) emitTeamsUpdated(s.companyId, { teamId, action: 'PEOPLE_CHANGED', affectedIds: [result.userId], targeted: true });
    await refreshScopes(s.companyId, [result.userId]);
    await AuditLogService.log({
        action: AUDIT[change.kind](change), actorId: s.userId, actorRole: req.user?.role ?? null, companyId: s.companyId, description: result.summary,
        metadata: {
            operationId: result.operationId, kind: change.kind, companyMemberId: result.companyMemberId, departmentIds: result.departmentIds, teamIds: result.teamIds,
            reason: body.reason ?? null, permissionImpact: { gained: result.permissions.gained, lost: result.permissions.lost, basis: result.permissions.basis },
        },
        req,
    } as any).catch(() => undefined);
    return sendSuccess(res, result.summary, { operationId: result.operationId, summary: result.summary, permissions: result.permissions }, 201);
});

/** POST /bulk/preview */
export const previewBulk = handle(async (req, res) => {
    const s = await admin(req);
    const { bulk, page, filter } = parse(bulkPreviewSchema, req.body);
    return sendSuccess(res, 'Bulk membership preview', await MembershipService.bulkPreview(s.companyId, bulk, page ?? 1, filter ?? 'ALL'));
});

/** POST /bulk */
export const applyBulk = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(bulkApplySchema, req.body);
    // ORG 9 / 10A: a workflow requiring Company Admins to submit refuses the direct path; the
    // bulk form then submits it as a request (POST /organization-approvals/requests, bulkMembership).
    if (ApprovalGate.mode(s.companyId) !== 'off') {
        await ApprovalGate.assertDirectAllowed(s.companyId, {
            requestType: body.bulk.membershipType === 'PRIMARY' ? 'DEPARTMENT_MEMBERSHIP' : 'SECONDARY_DEPARTMENT',
            units: { departmentIds: body.bulk.departmentIds, teamIds: [], sourceDepartmentId: body.bulk.departmentIds[0] ?? null, destinationDepartmentId: body.bulk.departmentIds[0] ?? null },
        }, { isAdmin: true, userId: s.userId });
    }
    const result = await MembershipService.bulkApply({ companyId: s.companyId, userId: s.userId }, body.bulk, body.basis, body.reason ?? null);
    const userIds = [...new Set(result.added.map((a) => a.userId))];
    bumpPolicyRevision();
    for (const departmentId of new Set(result.added.map((a) => a.departmentId))) {
        emitDepartmentsUpdated(s.companyId, { departmentId, action: 'MEMBERSHIP_CHANGED', affectedIds: result.added.filter((a) => a.departmentId === departmentId).map((a) => a.companyMemberId), affectedUserIds: userIds });
    }
    await refreshScopes(s.companyId, userIds);
    await AuditLogService.log({
        action: AuditAction.ORG_MEMBERSHIP_BULK_ASSIGNED, actorId: s.userId, actorRole: req.user?.role ?? null, companyId: s.companyId,
        description: `${result.added.length} department membership${result.added.length === 1 ? '' : 's'} assigned`,
        metadata: { operationId: result.operationId, membershipType: body.bulk.membershipType, added: result.added.map((a) => ({ companyMemberId: a.companyMemberId, departmentId: a.departmentId })), skipped: result.skipped, reason: body.reason ?? null },
        req,
    } as any).catch(() => undefined);
    return sendSuccess(res, `${result.added.length} assigned${result.skipped ? `, ${result.skipped} skipped` : ''}`, { operationId: result.operationId, added: result.added.length, skipped: result.skipped }, 201);
});

/** Manager / dashboard scopes of the people whose memberships changed (targeted, never company-wide). */
async function refreshScopes(companyId: string, userIds: string[]) {
    if (!userIds.length) return;
    const { TeamAccessService } = await import('../../manager/services/team-access.service.js');
    await Promise.all(userIds.slice(0, 500).map((uid) => TeamAccessService.invalidateScopeCache(companyId, uid, { broadcast: false }).catch(() => undefined)));
}
