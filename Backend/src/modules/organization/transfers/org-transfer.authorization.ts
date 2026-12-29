/**
 * Who may transfer or swap (ORG 6G).
 *
 *   Company Admins      everything (centralized engine: DEPARTMENT / STRUCTURE, the capability
 *                       DEPARTMENT_MANAGE_TEAMS that only Company Admins hold).
 *   Everyone else       only through organization capabilities an admin published explicitly
 *                       (ORG_TRANSFER_WITHIN_DEPARTMENT, ORG_TRANSFER_BETWEEN_TEAMS, ORG_MANAGE_OPERATORS),
 *                       checked at BOTH the source and the destination unit, only while rule
 *                       organization-permissions is enforced. Heads, assistant heads, leads and
 *                       operators get nothing by their position.
 *   Never delegated     cross-department transfers and team lead replacement (submitted as approval
 *                       requests instead: ORG 9, approval-gate.ts), department head changes, team moves, leadership swaps,
 *                       and moving oneself.
 */
import { AccessControlService } from '../../access-control/access-control.service';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { fail } from '../department-management.service';
import { OrgTransferService } from './org-transfer.service';
import type { SwapInput, TransferInput } from './org-transfer.types';

export type TransferAuthorization = 'COMPANY_ADMIN' | 'DELEGATED';

export async function isCompanyAdminForOrganization(subject: { userId: string; companyId: string; role: string }): Promise<boolean> {
    const decision = await AccessControlService.evaluate({ subject, resourceType: 'DEPARTMENT', action: 'STRUCTURE' });
    return decision.allowed;
}

/** Throws 403 with a code when the caller may not perform this transfer or swap. */
export async function authorizeTransfer(subject: { userId: string; companyId: string; role: string }, input: TransferInput | SwapInput, swap: boolean): Promise<TransferAuthorization> {
    if (await isCompanyAdminForOrganization(subject)) return 'COMPANY_ADMIN';
    const { companyId, userId } = subject;
    const refuse = (code: string, message: string) => fail(403, message, code);
    if (OrgPermissionEngine.mode(companyId) !== 'enforce') throw refuse('NOT_AUTHORIZED', 'Only Company Admins can transfer or swap employees.');

    const { state, plan, unitOf } = await OrgTransferService.unitsFor(companyId, input, swap);
    const self = state.people.get(plan.subjects.find((s) => state.people.get(s.cm)?.userId === userId)?.cm ?? '');
    if (self) throw refuse('SELF_TRANSFER', 'You cannot transfer or swap yourself.');
    const holds = (permission: string, unit: { teamId: string | null; departmentId: string | null }) =>
        OrgPermissionEngine.holdsCapabilityAt(companyId, userId, permission, { teamId: unit.teamId, departmentId: unit.departmentId });
    const both = async (permission: string, a: { teamId: string | null; departmentId: string | null }, b: { teamId: string | null; departmentId: string | null }) => {
        const [x, y] = await Promise.all([holds(permission, a), holds(permission, b)]);
        if (!x || !y) throw refuse('CAPABILITY_REQUIRED', 'You need this transfer capability for both the source and the destination.');
    };

    if (swap) {
        const s = input as SwapInput;
        if (s.kind === 'DEPARTMENT_HEAD' || s.kind === 'TEAM_LEAD') throw refuse('ADMIN_ONLY', 'Only Company Admins can swap leadership.');
        const a = unitOf(s.a.unitId, null);
        const b = unitOf(s.b.unitId, null);
        if (s.departmentMembership === 'MOVE' && a.departmentId !== b.departmentId) throw refuse('APPROVAL_REQUIRED', 'Moving people across departments needs approval. Submit it as a request.');
        await both(s.kind === 'TEAM_OPERATOR' ? 'ORG_MANAGE_OPERATORS' : 'ORG_TRANSFER_BETWEEN_TEAMS', a, b);
        return 'DELEGATED';
    }

    const t = input as TransferInput;
    if (t.kind !== 'EMPLOYEE') throw refuse('ADMIN_ONLY', 'Only Company Admins can move teams or department heads.');
    const srcTeam = t.source.teamId ? state.teams.get(t.source.teamId) : undefined;
    const position = t.destination.position ?? 'TEAM_MEMBER';
    const leadsSource = srcTeam && plan.subjects.some((s) => srcTeam.leadUserId === state.people.get(s.cm)?.userId);
    if (position === 'TEAM_LEAD' || leadsSource) throw refuse('APPROVAL_REQUIRED', 'Team lead replacement needs approval. Submit it as a request.');
    const source = unitOf(t.source.teamId ?? null, t.source.departmentId ?? null);
    const destination = unitOf(t.destination.teamId ?? null, t.destination.departmentId ?? null);
    const rootOf = (id: string | null) => {
        let current = id ? state.departments.get(id) : undefined;
        for (let guard = 0; current?.parentId && guard < 50; guard++) current = state.departments.get(current.parentId);
        return current?.id ?? null;
    };
    const departmentChanges = t.departmentMembership !== 'KEEP' && destination.departmentId && destination.departmentId !== source.departmentId;
    if (departmentChanges) {
        if (rootOf(source.departmentId) !== rootOf(destination.departmentId)) throw refuse('APPROVAL_REQUIRED', 'Cross-department transfers need approval. Submit it as a request.');
        await both('ORG_TRANSFER_WITHIN_DEPARTMENT', { teamId: null, departmentId: source.departmentId }, { teamId: null, departmentId: destination.departmentId });
    }
    if (t.destination.teamId || t.source.teamId) await both('ORG_TRANSFER_BETWEEN_TEAMS', source, destination);
    const operatorInvolved = position === 'TEAM_OPERATOR' || (srcTeam && plan.subjects.some((s) => srcTeam.operatorUserIds.includes(state.people.get(s.cm)?.userId ?? '')));
    if (operatorInvolved) await both('ORG_MANAGE_OPERATORS', source, destination);
    return 'DELEGATED';
}
