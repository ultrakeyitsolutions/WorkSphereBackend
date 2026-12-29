/**
 * ORG 9: when an organizational operation needs approval, and which request type it is.
 *
 * Rule organization-approvals (default off, per company):
 *   off      nothing changes: every existing direct path works as before, no workflow is read.
 *   shadow   nothing changes either; when an enabled workflow WOULD apply, it is logged only
 *            (never refused, never a request, never a notification).
 *   enforce  an applicable enabled workflow decides:
 *              - employees (non-admins) submit a request instead of executing directly;
 *              - Company Admins keep executing directly unless the workflow says
 *                requireForCompanyAdmins.
 *            No applicable workflow: the existing ORG 6 / ORG 7 / ORG 8 authorization applies
 *            unchanged (Company Admins direct; employees only what they were already allowed).
 *
 * Who may SUBMIT (a request never grants the requester anything; approvers decide):
 *   Company Admins                          any supported type with an applicable workflow
 *   holders of the matching capability      ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER (source unit),
 *                                           ORG_REQUEST_TEAM_LEAD_REPLACEMENT (the team),
 *                                           ORG_REQUEST_MEMBERSHIP_CHANGE (the department)
 *   people already allowed to do it         transfers they could execute directly (ORG 6G)
 *   the source holder                       their own delegations (DelegationService decides)
 *   Admin-only operations (team transfer, department head replacement, leadership swap) are never
 *   requested by employees.
 */
import { Types } from 'mongoose';
import { getRuleMode, noteRuleDifference, RuleMode } from '../../access-control/access-rules';
import { fail } from '../department-management.service';
import { DepartmentMembership } from '../department-membership.model';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { OrgTransferService } from '../transfers/org-transfer.service';
import type { EmployeeTransferInput, SwapInput, TransferInput } from '../transfers/org-transfer.types';
import type { BulkMembershipInput, MembershipChange } from '../memberships/membership.types';
import { ApprovalWorkflowService, WorkflowSummary } from './approval-workflow.service';
import { OperationCheck, REQUEST_TYPE_INFO, RequestType } from './approval.types';

const APPROVAL_RULE = 'organization-approvals' as const;
const toOid = (id: unknown) => new Types.ObjectId(String(id));

export interface RequestUnits {
    departmentIds: string[];
    teamIds: string[];
    sourceDepartmentId?: string | null;
    destinationDepartmentId?: string | null;
    sourceTeamId?: string | null;
    destinationTeamId?: string | null;
}

export interface Requirement {
    mode: RuleMode;
    workflow: WorkflowSummary | null;
    /** The caller must submit a request (enforce, a workflow applies, and it applies to them). */
    required: boolean;
}

export interface Classified {
    requestType: RequestType;
    units: RequestUnits;
    subjectUserIds: string[];
    title: string;
}

const uniq = (ids: Array<string | null | undefined>) => [...new Set(ids.filter((x): x is string => !!x))];

/** Request capability an employee needs to submit a request of this type (null: see the header). */
const REQUEST_CAPABILITY: Partial<Record<RequestType, string>> = {
    CROSS_DEPARTMENT_TRANSFER: 'ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER',
    TEAM_LEAD_ASSIGNMENT: 'ORG_REQUEST_TEAM_LEAD_REPLACEMENT',
    DEPARTMENT_MEMBERSHIP: 'ORG_REQUEST_MEMBERSHIP_CHANGE',
    SECONDARY_DEPARTMENT: 'ORG_REQUEST_MEMBERSHIP_CHANGE',
    MEMBERSHIP_REMOVAL: 'ORG_REQUEST_MEMBERSHIP_CHANGE',
};
const ADMIN_ONLY: readonly RequestType[] = ['TEAM_TRANSFER', 'DEPARTMENT_HEAD_REPLACEMENT', 'LEADERSHIP_SWAP', 'TEAM_CREATION'];

export class ApprovalGate {
    /** The approvals rule for a company (off while the organization foundation is off). */
    static mode(companyId: string): RuleMode {
        if (!isOrganizationFoundationEnabled(companyId)) return 'off';
        return getRuleMode(APPROVAL_RULE, companyId);
    }

    /**
     * Whether this operation needs a request, and the one workflow that decides it.
     * Off: never reads a workflow. Shadow: reads, logs, never requires.
     */
    static async requirement(companyId: string, ctx: { requestType: RequestType } & Partial<RequestUnits>, who: { isAdmin: boolean; userId: string }): Promise<Requirement> {
        const mode = this.mode(companyId);
        if (mode === 'off' || !REQUEST_TYPE_INFO[ctx.requestType]?.supported) return { mode, workflow: null, required: false };
        const workflow = await ApprovalWorkflowService.select(companyId, ctx.requestType, ctx);
        const applies = !!workflow && (!who.isAdmin || workflow.config.requireForCompanyAdmins);
        if (mode === 'shadow') {
            if (applies) noteRuleDifference(APPROVAL_RULE, { companyId, userId: who.userId, reason: `APPROVAL_WOULD_BE_REQUIRED.${ctx.requestType}`, resourceType: 'ORG_APPROVAL_WORKFLOW', resourceId: workflow!.id });
            return { mode, workflow: null, required: false };
        }
        return { mode, workflow, required: applies };
    }

    /**
     * Direct execution guard for existing endpoints (transfers, swaps, memberships). Enforce: a
     * 409 APPROVAL_REQUIRED (with the workflow) when a request must be submitted instead. Off and
     * shadow never refuse.
     */
    static async assertDirectAllowed(companyId: string, classified: Pick<Classified, 'requestType' | 'units'>, who: { isAdmin: boolean; userId: string }): Promise<void> {
        const r = await this.requirement(companyId, { requestType: classified.requestType, ...classified.units }, who);
        if (r.required && r.workflow) {
            throw fail(409, `${REQUEST_TYPE_INFO[classified.requestType].label} needs approval ("${r.workflow.name}"). Submit it as a request.`, 'APPROVAL_REQUIRED', {
                requestType: classified.requestType, workflow: { id: r.workflow.id, name: r.workflow.name, revision: r.workflow.revision },
            });
        }
    }

    // ── Classification ───────────────────────────────────────────────────────

    /** Request type, units and people of a transfer or swap (reads the plan; changes nothing). */
    static async classifyTransfer(companyId: string, input: TransferInput | SwapInput, swap: boolean): Promise<Classified> {
        const { state, plan, unitOf } = await OrgTransferService.unitsFor(companyId, input, swap);
        const subjectUserIds = uniq(plan.subjects.map((s) => state.people.get(s.cm)?.userId));
        const base = { departmentIds: uniq(plan.departmentIds), teamIds: uniq(plan.teamIds) };
        if (swap) {
            const s = input as SwapInput;
            const a = unitOf(s.a.unitId, s.kind === 'DEPARTMENT_HEAD' ? s.a.unitId : null);
            const b = unitOf(s.b.unitId, s.kind === 'DEPARTMENT_HEAD' ? s.b.unitId : null);
            const teamSwap = s.kind !== 'DEPARTMENT_HEAD';
            return {
                requestType: s.kind === 'DEPARTMENT_HEAD' || s.kind === 'TEAM_LEAD' ? 'LEADERSHIP_SWAP' : 'MEMBER_SWAP',
                units: {
                    ...base, sourceTeamId: teamSwap ? s.a.unitId : null, destinationTeamId: teamSwap ? s.b.unitId : null,
                    sourceDepartmentId: a.departmentId, destinationDepartmentId: b.departmentId,
                },
                subjectUserIds, title: plan.summary,
            };
        }
        const t = input as TransferInput;
        if (t.kind === 'TEAM') {
            const team = state.teams.get(t.teamId);
            return { requestType: 'TEAM_TRANSFER', units: { ...base, sourceTeamId: t.teamId, sourceDepartmentId: team?.departmentId ?? null, destinationDepartmentId: t.destination.departmentId }, subjectUserIds, title: plan.summary };
        }
        if (t.kind === 'DEPARTMENT_HEAD') {
            return { requestType: 'DEPARTMENT_HEAD_REPLACEMENT', units: { ...base, sourceDepartmentId: t.source.departmentId, destinationDepartmentId: t.destination.departmentId }, subjectUserIds, title: plan.summary };
        }
        const e = t as EmployeeTransferInput;
        const source = unitOf(e.source.teamId ?? null, e.source.departmentId ?? null);
        const destination = unitOf(e.destination.teamId ?? null, e.destination.departmentId ?? null);
        const units: RequestUnits = { ...base, sourceTeamId: source.teamId, destinationTeamId: destination.teamId, sourceDepartmentId: source.departmentId, destinationDepartmentId: destination.departmentId };
        const srcTeam = e.source.teamId ? state.teams.get(e.source.teamId) : undefined;
        const position = e.destination.position ?? 'TEAM_MEMBER';
        const leadsSource = !!srcTeam && plan.subjects.some((s) => srcTeam.leadUserId === state.people.get(s.cm)?.userId);
        const rootOf = (id: string | null) => {
            let current = id ? state.departments.get(id) : undefined;
            for (let guard = 0; current?.parentId && guard < 50; guard++) current = state.departments.get(current.parentId);
            return current?.id ?? null;
        };
        const crossesDepartments = e.departmentMembership !== 'KEEP' && !!destination.departmentId && destination.departmentId !== source.departmentId
            && rootOf(source.departmentId) !== rootOf(destination.departmentId);
        const requestType: RequestType = position === 'TEAM_LEAD' || leadsSource ? 'TEAM_LEAD_ASSIGNMENT'
            : position === 'TEAM_OPERATOR' ? 'OPERATOR_ASSIGNMENT'
                : crossesDepartments ? 'CROSS_DEPARTMENT_TRANSFER'
                    : e.companyMemberIds.length > 1 ? 'BULK_TRANSFER' : 'EMPLOYEE_TRANSFER';
        return { requestType, units, subjectUserIds, title: plan.summary };
    }

    /** Request type and units of one membership change. */
    static async classifyMembership(companyId: string, change: MembershipChange): Promise<Classified> {
        const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
        const member: any = Types.ObjectId.isValid(change.companyMemberId)
            ? await CompanyMember.findOne({ _id: toOid(change.companyMemberId), companyId: toOid(companyId) }).select('userId').lean()
            : null;
        let departmentIds: string[] = [];
        if (change.kind === 'ADD') departmentIds = change.departments.map((d) => d.departmentId);
        else if (change.kind === 'CHANGE_PRIMARY') departmentIds = [change.departmentId];
        const membershipIds = 'membershipId' in change ? [change.membershipId] : [];
        if (change.kind === 'CONVERT_TO_SECONDARY' && change.replacementPrimaryMembershipId) membershipIds.push(change.replacementPrimaryMembershipId);
        const valid = membershipIds.filter((id) => Types.ObjectId.isValid(id));
        if (valid.length) {
            const rows: any[] = await DepartmentMembership.find({ companyId: toOid(companyId), _id: { $in: valid.map(toOid) } }).select('departmentId').lean();
            departmentIds.push(...rows.map((r) => String(r.departmentId)));
        }
        departmentIds = uniq(departmentIds);
        const requestType: RequestType = change.kind === 'SUSPEND' || change.kind === 'END' ? 'MEMBERSHIP_REMOVAL'
            : change.kind === 'ADD' && !change.departments.some((d) => d.primary) ? 'SECONDARY_DEPARTMENT' : 'DEPARTMENT_MEMBERSHIP';
        const label = REQUEST_TYPE_INFO[requestType].label;
        return {
            requestType, units: { departmentIds, teamIds: [], sourceDepartmentId: departmentIds[0] ?? null, destinationDepartmentId: change.kind === 'ADD' || change.kind === 'CHANGE_PRIMARY' ? departmentIds[0] ?? null : null },
            subjectUserIds: member?.userId ? [String(member.userId)] : [], title: label,
        };
    }

    /** ORG 10A: a bulk department assignment (primary → DEPARTMENT_MEMBERSHIP, secondary → SECONDARY_DEPARTMENT). */
    static async classifyBulkMembership(companyId: string, bulk: BulkMembershipInput): Promise<Classified> {
        const departmentIds = uniq(bulk.departmentIds);
        const requestType: RequestType = bulk.membershipType === 'PRIMARY' ? 'DEPARTMENT_MEMBERSHIP' : 'SECONDARY_DEPARTMENT';
        const valid = uniq(bulk.companyMemberIds).filter((id) => Types.ObjectId.isValid(id));
        const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
        const members: any[] = valid.length ? await CompanyMember.find({ companyId: toOid(companyId), _id: { $in: valid.map(toOid) } }).select('userId').lean() : [];
        const people = valid.length;
        return {
            requestType,
            units: { departmentIds, teamIds: [], sourceDepartmentId: departmentIds[0] ?? null, destinationDepartmentId: departmentIds[0] ?? null },
            subjectUserIds: uniq(members.map((m) => (m.userId ? String(m.userId) : null))),
            title: `Bulk ${bulk.membershipType === 'PRIMARY' ? 'primary' : 'secondary'} department assignment: ${people} ${people === 1 ? 'person' : 'people'}, ${departmentIds.length} ${departmentIds.length === 1 ? 'department' : 'departments'}`,
        };
    }

    /** ORG 10A: a team to create (the owning department or sub-department decides the workflow). */
    static classifyTeamCreation(team: { name: string; departmentId: string; subDepartmentId?: string | null }): Classified {
        const owner = team.subDepartmentId || team.departmentId;
        return {
            requestType: 'TEAM_CREATION',
            units: { departmentIds: uniq([owner, team.departmentId]), teamIds: [], sourceDepartmentId: owner ?? null, destinationDepartmentId: owner ?? null },
            subjectUserIds: [], title: `Create team "${String(team.name).slice(0, 120)}"`,
        };
    }

    /**
     * ORG 10A: the same direct-execution guard for routes outside the transfer / membership
     * controllers (department leadership, team lead and positions, team creation, the legacy team
     * endpoints). Off: returns at once, nothing is read. Company Admins are recognised with the
     * same rule as everywhere else in the organization module.
     */
    static async guardDirect(companyId: string, who: { userId: string; role?: string | null }, requestType: RequestType, units: Partial<RequestUnits>): Promise<void> {
        if (this.mode(companyId) === 'off') return;
        const { isCompanyAdminForOrganization } = await import('../transfers/org-transfer.authorization.js');
        const isAdmin = await isCompanyAdminForOrganization({ userId: who.userId, companyId, role: String(who.role ?? '') });
        await this.assertDirectAllowed(companyId, {
            requestType,
            units: { departmentIds: uniq(units.departmentIds ?? []), teamIds: uniq(units.teamIds ?? []), sourceDepartmentId: units.sourceDepartmentId ?? null, destinationDepartmentId: units.destinationDepartmentId ?? null, sourceTeamId: units.sourceTeamId ?? null, destinationTeamId: units.destinationTeamId ?? null },
        }, { isAdmin, userId: who.userId });
    }

    // ── Submission authority ───────────────────────────────────────────────────

    /**
     * Whether a non-admin may SUBMIT this request (never whether it is approved). Transfers the
     * person could already execute directly (ORG 6G) may always be submitted instead.
     */
    static async mayRequest(companyId: string, userId: string, c: Classified, directlyAllowed: boolean): Promise<{ ok: boolean; reason: string | null }> {
        if (c.subjectUserIds.includes(userId)) return { ok: false, reason: 'You cannot request a change to your own placement.' };
        if (ADMIN_ONLY.includes(c.requestType)) return { ok: false, reason: `${REQUEST_TYPE_INFO[c.requestType].label} is requested by Company Admins only.` };
        if (directlyAllowed) return { ok: true, reason: null };
        const capability = REQUEST_CAPABILITY[c.requestType];
        if (!capability) return { ok: false, reason: 'You need the matching organization capability to request this change.' };
        const units = c.requestType === 'TEAM_LEAD_ASSIGNMENT'
            ? [{ teamId: c.units.destinationTeamId ?? c.units.sourceTeamId ?? null, departmentId: null }]
            : c.requestType === 'CROSS_DEPARTMENT_TRANSFER'
                ? [{ teamId: c.units.sourceTeamId ?? null, departmentId: c.units.sourceDepartmentId ?? null }]
                : c.units.departmentIds.map((d) => ({ teamId: null, departmentId: d }));
        if (!units.length || units.some((u) => !u.teamId && !u.departmentId)) return { ok: false, reason: 'This request has no department or team to check.' };
        const held = await Promise.all(units.map((u) => OrgPermissionEngine.holdsCapabilityAt(companyId, userId, capability, u)));
        return held.every(Boolean) ? { ok: true, reason: null } : { ok: false, reason: 'You need the matching request capability for this department or team.' };
    }

    /** POST /check: what the caller may do with a classified operation right now. */
    static async check(companyId: string, who: { isAdmin: boolean; userId: string }, c: Classified, directlyAllowed: boolean): Promise<OperationCheck> {
        const info = REQUEST_TYPE_INFO[c.requestType];
        const r = await this.requirement(companyId, { requestType: c.requestType, ...c.units }, who);
        const workflow = r.workflow ? { id: r.workflow.id, name: r.workflow.name, revision: r.workflow.revision, stages: r.workflow.config.stages.length } : null;
        if (!r.required) {
            if (who.isAdmin || directlyAllowed) return { requestType: c.requestType, supported: info.supported, mode: 'DIRECT', workflow, reason: null, rolloutMode: r.mode };
            const why = r.mode === 'enforce' ? 'No approval workflow applies to this change.' : 'Approval workflows are not enabled for your organization.';
            return { requestType: c.requestType, supported: info.supported, mode: 'NOT_ALLOWED', workflow: null, reason: why, rolloutMode: r.mode };
        }
        if (who.isAdmin) return { requestType: c.requestType, supported: true, mode: 'APPROVAL', workflow, reason: null, rolloutMode: r.mode };
        const may = await this.mayRequest(companyId, who.userId, c, directlyAllowed);
        return { requestType: c.requestType, supported: true, mode: may.ok ? 'APPROVAL' : 'NOT_ALLOWED', workflow: may.ok ? workflow : null, reason: may.reason, rolloutMode: r.mode };
    }
}

export default ApprovalGate;
