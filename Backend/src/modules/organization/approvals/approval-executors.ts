/**
 * ORG 9D: carries out an approved request through the service that owns the operation. Nothing
 * here changes organization data itself, and nothing bypasses the owner's validation:
 *
 *   TRANSFER               OrgTransferService.execute (authorizedAs APPROVAL, the request id
 *                          recorded on the transfer), then the same realtime / audit effects as the
 *                          direct endpoint
 *   MEMBERSHIP             MembershipService.apply (basis checked again), then the same effects
 *   DELEGATION             DelegationService.approve (validated again, conflicts in the lock)
 *   DELEGATION_EXTENSION   DelegationService.extend (validated again)
 *   BULK_MEMBERSHIP        MembershipService.bulkApply (ORG 10A; basis checked again)
 *   TEAM_CREATION          TeamOrganizationService.create (ORG 10A; the team exists only after approval)
 *
 * Every executor validates against the CURRENT state: when something changed after approval the
 * owner refuses (STALE_PREVIEW, VERSION_CONFLICT, a blocking issue) and the request goes to
 * NEEDS_REVIEW; nothing is partially applied (each owner writes in one transaction).
 */
import { bumpPolicyRevision } from '../../access-control/access-context';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { emitTeamsUpdated } from '../../teams/organization/team-organization.events';
import { emitDepartmentsUpdated } from '../department-events';
import { notifyOrganizationAccessChanged } from '../permissions/org-permission-engine';
import type { RequestPayload } from './approval.types';

export interface ExecutionContext {
    companyId: string;
    requestId: string;
    requestNumber: string;
    /** The person whose decision completed the approval (recorded as the actor of the change). */
    approverUserId: string;
    requesterUserId: string;
    reason: string | null;
}

const TRANSFER_AUDIT: Record<string, AuditAction> = {
    'TRANSFER:EMPLOYEE': AuditAction.ORG_EMPLOYEE_TRANSFERRED,
    'TRANSFER:TEAM': AuditAction.ORG_TEAM_TRANSFERRED,
    'TRANSFER:DEPARTMENT_HEAD': AuditAction.ORG_LEADERSHIP_TRANSFERRED,
    'SWAP:DEPARTMENT_HEAD': AuditAction.ORG_LEADERSHIP_SWAPPED,
    'SWAP:TEAM_LEAD': AuditAction.ORG_LEADERSHIP_SWAPPED,
    'SWAP:TEAM_OPERATOR': AuditAction.ORG_MEMBERS_SWAPPED,
    'SWAP:TEAM_MEMBER': AuditAction.ORG_MEMBERS_SWAPPED,
};

const MEMBERSHIP_AUDIT: Record<string, AuditAction> = {
    ADD: AuditAction.ORG_SECONDARY_DEPARTMENT_ADDED,
    CHANGE_PRIMARY: AuditAction.ORG_PRIMARY_DEPARTMENT_CHANGED,
    CONVERT_TO_SECONDARY: AuditAction.ORG_PRIMARY_DEPARTMENT_CHANGED,
    SUSPEND: AuditAction.ORG_MEMBERSHIP_SUSPENDED,
    REACTIVATE: AuditAction.ORG_MEMBERSHIP_RESTORED,
    END: AuditAction.ORG_MEMBERSHIP_ENDED,
};

/** Runs the operation; returns a small result for the request (ids, summary). Throws the owner's error. */
export async function executePayload(ctx: ExecutionContext, payload: RequestPayload): Promise<Record<string, unknown>> {
    const { companyId } = ctx;
    const approval = { approvalRequestId: ctx.requestId, requestNumber: ctx.requestNumber, requesterUserId: ctx.requesterUserId };
    switch (payload.kind) {
        case 'TRANSFER': {
            const { OrgTransferService } = await import('../transfers/org-transfer.service.js');
            const result = await OrgTransferService.execute(
                { companyId, userId: ctx.approverUserId, authorizedAs: 'APPROVAL', approvalRequestId: ctx.requestId },
                payload.input, payload.swap, payload.basis, ctx.reason,
            );
            const { plan, subjects, affectedUserIds } = result;
            bumpPolicyRevision();
            for (const teamId of plan.teamIds) emitTeamsUpdated(companyId, { teamId, action: payload.swap ? 'SWAPPED' : 'TRANSFERRED', affectedIds: affectedUserIds, targeted: true });
            for (const departmentId of plan.departmentIds) emitDepartmentsUpdated(companyId, { departmentId, action: 'TEAM_CHANGED', affectedIds: [] });
            if (!plan.teamIds.length) notifyOrganizationAccessChanged(companyId, payload.swap ? 'SWAP' : 'TRANSFER', affectedUserIds);
            await AuditLogService.log({
                action: TRANSFER_AUDIT[`${plan.operation}:${plan.kind}`] ?? AuditAction.ORG_EMPLOYEE_TRANSFERRED,
                actorId: ctx.approverUserId, actorRole: null, companyId, description: plan.summary,
                metadata: {
                    transferId: result.id, operation: plan.operation, kind: plan.kind, mode: plan.mode, authorizedAs: 'APPROVAL', ...approval, reason: ctx.reason,
                    source: plan.source, destination: plan.destination,
                    subjects: subjects.map((x: any) => ({ companyMemberId: x.companyMemberId, before: x.current, after: x.after, gained: x.permissions.gained, lost: x.permissions.lost, basis: x.permissions.basis })),
                },
            } as any).catch(() => undefined);
            return { transferId: result.id, summary: plan.summary, affectedCount: affectedUserIds.length };
        }
        case 'MEMBERSHIP': {
            const { MembershipService } = await import('../memberships/membership.service.js');
            const result = await MembershipService.apply({ companyId, userId: ctx.approverUserId }, payload.change, payload.basis, ctx.reason);
            bumpPolicyRevision();
            for (const departmentId of result.departmentIds) emitDepartmentsUpdated(companyId, { departmentId, action: 'MEMBERSHIP_CHANGED', affectedIds: [result.companyMemberId], affectedUserIds: [result.userId] });
            for (const teamId of result.teamIds) emitTeamsUpdated(companyId, { teamId, action: 'PEOPLE_CHANGED', affectedIds: [result.userId], targeted: true });
            try {
                const { TeamAccessService } = await import('../../manager/services/team-access.service.js');
                await TeamAccessService.invalidateScopeCache(companyId, result.userId, { broadcast: false });
            } catch { /* scope cache refreshes on its own expiry */ }
            const change: any = payload.change;
            const action = change.kind === 'ADD' && change.departments?.some((d: any) => d.primary) ? AuditAction.ORG_PRIMARY_DEPARTMENT_ASSIGNED : MEMBERSHIP_AUDIT[change.kind] ?? AuditAction.ORG_PRIMARY_DEPARTMENT_CHANGED;
            await AuditLogService.log({
                action, actorId: ctx.approverUserId, actorRole: null, companyId, description: result.summary,
                metadata: {
                    operationId: result.operationId, kind: change.kind, companyMemberId: result.companyMemberId, departmentIds: result.departmentIds, teamIds: result.teamIds,
                    reason: ctx.reason, authorizedAs: 'APPROVAL', ...approval,
                    permissionImpact: { gained: result.permissions.gained, lost: result.permissions.lost, basis: result.permissions.basis },
                },
            } as any).catch(() => undefined);
            return { operationId: result.operationId, summary: result.summary };
        }
        case 'BULK_MEMBERSHIP': {
            // ORG 10A: the same bulk assignment as POST /organization-memberships/bulk (eligible
            // entries only; duplicates and conflicts skipped and counted; basis checked again).
            const { MembershipService } = await import('../memberships/membership.service.js');
            const result = await MembershipService.bulkApply({ companyId, userId: ctx.approverUserId }, payload.bulk, payload.basis, ctx.reason);
            const userIds = [...new Set(result.added.map((a) => a.userId))];
            bumpPolicyRevision();
            for (const departmentId of new Set(result.added.map((a) => a.departmentId))) {
                emitDepartmentsUpdated(companyId, { departmentId, action: 'MEMBERSHIP_CHANGED', affectedIds: result.added.filter((a) => a.departmentId === departmentId).map((a) => a.companyMemberId), affectedUserIds: userIds });
            }
            try {
                const { TeamAccessService } = await import('../../manager/services/team-access.service.js');
                await Promise.all(userIds.slice(0, 500).map((uid) => TeamAccessService.invalidateScopeCache(companyId, uid, { broadcast: false }).catch(() => undefined)));
            } catch { /* scope caches refresh on their own expiry */ }
            await AuditLogService.log({
                action: AuditAction.ORG_MEMBERSHIP_BULK_ASSIGNED, actorId: ctx.approverUserId, actorRole: null, companyId,
                description: `${result.added.length} department membership${result.added.length === 1 ? '' : 's'} assigned through ${ctx.requestNumber}`,
                metadata: { operationId: result.operationId, membershipType: payload.bulk.membershipType, added: result.added.map((a) => ({ companyMemberId: a.companyMemberId, departmentId: a.departmentId })), skipped: result.skipped, reason: ctx.reason, authorizedAs: 'APPROVAL', ...approval },
            } as any).catch(() => undefined);
            return { operationId: result.operationId, added: result.added.length, skipped: result.skipped, summary: `${result.added.length} assigned${result.skipped ? `, ${result.skipped} skipped` : ''}` };
        }
        case 'TEAM_CREATION': {
            // ORG 10A: the unified team creation (name / code uniqueness, active department, people
            // and projects in one transaction). A name taken since submission → NEEDS_REVIEW.
            const { TeamOrganizationService } = await import('../../teams/organization/team-organization.service.js');
            const { leadCompanyMemberId, operatorCompanyMemberIds, memberCompanyMemberIds, projectIds, ...input } = payload.team;
            const { id, affectedUserIds } = await TeamOrganizationService.create(
                { companyId, userId: ctx.approverUserId } as any, input as any, ctx.reason,
                { leadCompanyMemberId: leadCompanyMemberId ?? null, operatorCompanyMemberIds, memberCompanyMemberIds, projectIds },
            );
            emitTeamsUpdated(companyId, { teamId: id, action: 'CREATED', affectedIds: affectedUserIds, targeted: true });
            const owner = (input.subDepartmentId as string | null | undefined) || input.departmentId;
            if (owner) emitDepartmentsUpdated(companyId, { departmentId: owner, action: 'TEAM_CHANGED' });
            await AuditLogService.log({
                action: AuditAction.ORG_TEAM_CREATED, actorId: ctx.approverUserId, actorRole: null, companyId, description: `Team created through ${ctx.requestNumber}: ${String(input.name)}`,
                metadata: { teamId: id, departmentId: owner, lead: leadCompanyMemberId ?? null, operators: operatorCompanyMemberIds?.length ?? 0, members: memberCompanyMemberIds?.length ?? 0, projects: projectIds?.length ?? 0, reason: ctx.reason, authorizedAs: 'APPROVAL', ...approval },
            } as any).catch(() => undefined);
            return { teamId: id, summary: `Team "${String(input.name)}" created` };
        }
        case 'DELEGATION': {
            const { DelegationService } = await import('../delegations/delegation.service.js');
            const result = await DelegationService.approve(companyId, payload.delegationId, ctx.approverUserId, { actor: null, requestId: ctx.requestId, reason: ctx.reason });
            await AuditLogService.log({
                action: AuditAction.ORG_DELEGATION_APPROVED, actorId: ctx.approverUserId, actorRole: null, companyId, description: `Delegation approved through ${ctx.requestNumber}`,
                metadata: { delegationId: payload.delegationId, status: result.status, ...approval },
            } as any).catch(() => undefined);
            return { delegationId: payload.delegationId, status: result.status };
        }
        case 'DELEGATION_EXTENSION': {
            const { DelegationService } = await import('../delegations/delegation.service.js');
            const { OrgDelegation } = await import('../delegations/delegation.model.js');
            // The approvers approved the new end; the delegation's CURRENT version is used and
            // `extend` validates it again (still scheduled / active, no conflicts, later end).
            const current: any = await OrgDelegation.findOne({ _id: payload.delegationId, companyId }).select('version').lean();
            const result = await DelegationService.extend(null, companyId, payload.delegationId, payload.endAt, current?.version ?? payload.delegationVersion, ctx.reason, { requestId: ctx.requestId, approverUserId: ctx.approverUserId });
            await AuditLogService.log({
                action: AuditAction.ORG_DELEGATION_EXTENDED, actorId: ctx.approverUserId, actorRole: null, companyId, description: `Delegation extended through ${ctx.requestNumber}`,
                metadata: { delegationId: payload.delegationId, endAt: payload.endAt, ...approval },
            } as any).catch(() => undefined);
            return { delegationId: payload.delegationId, endAt: payload.endAt, extended: result.extended };
        }
        default:
            throw Object.assign(new Error('This request type has no executor.'), { errors: { code: 'NO_EXECUTOR' } });
    }
}

/** Errors meaning "the organization changed since approval": a person must look again. */
const REVIEW_CODES = new Set([
    'STALE_PREVIEW', 'VERSION_CONFLICT', 'NOTHING_TO_CHANGE', 'NOT_PENDING', 'NOT_EXTENDABLE', 'INVALID_EXTENSION', 'DELEGATION_CONFLICT', 'CIRCULAR_DELEGATION',
    'RESOLUTION_REQUIRED', 'MEMBER_NOT_FOUND', 'MEMBER_NOT_ELIGIBLE', 'MEMBER_SUSPENDED',
    // ORG 10A: bulk membership / team creation
    'NOTHING_TO_ADD', 'NAME_TAKEN', 'CODE_TAKEN', 'DEPARTMENT_NOT_ACTIVE', 'DEPARTMENT_REQUIRED', 'DUPLICATE_PERSON',
]);

/** NEEDS_REVIEW (state changed, a person decides again) or EXECUTION_FAILED (retry may succeed). */
export function outcomeOf(error: any): { status: 'NEEDS_REVIEW' | 'EXECUTION_FAILED'; code: string; message: string } {
    const code = String(error?.errors?.code ?? error?.code ?? 'EXECUTION_ERROR');
    const status = Number(error?.statusCode ?? 500);
    const message = status < 500 && error?.message ? String(error.message).slice(0, 500) : 'The change could not be carried out. Try again later.';
    return { status: REVIEW_CODES.has(code) || status === 409 || status === 404 ? 'NEEDS_REVIEW' : 'EXECUTION_FAILED', code, message };
}
