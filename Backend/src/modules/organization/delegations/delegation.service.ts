/**
 * Temporary delegation and acting leadership (ORG 8B / 8C / 8E): validation, lifecycle and reads.
 *
 * Lifecycle
 *   DRAFT ─submit→ PENDING_APPROVAL ─approve→ SCHEDULED ─(start)→ ACTIVE ─(end)→ EXPIRED
 *                                   └reject→ REJECTED
 *   Company Admins submitting without an applicable approval workflow: DRAFT → SCHEDULED / ACTIVE.
 *   Employees (the source holder delegating their own responsibilities): always PENDING_APPROVAL;
 *   an ORG 9 workflow decides it when one applies, a Company Admin otherwise. Nobody grants
 *   themselves anything.
 *   SCHEDULED / PENDING_APPROVAL / DRAFT ─cancel→ CANCELLED; ACTIVE / SCHEDULED ─revoke→ REVOKED;
 *   invalid (source lost the position, delegate inactive, unit inactive) → SUSPENDED (resume: admin).
 *
 * Every write runs in the company organization lock (inCompanyTransaction): conflict checks and
 * the write cannot interleave with another delegation of the company. Status changes are
 * conditional on status and version (exactly once across workers). Authorization never depends
 * on the status written here: OrgPermissionEngine checks the time window on every decision.
 */
import { ClientSession, Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { peopleOf, Person, structureOf, userNames } from '../../teams/organization/team-organization.queries';
import { LeaveRequest } from '../../attendance/leave.model';
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { DepartmentMembership } from '../department-membership.model';
import { DepartmentManagementService, fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { departmentTree, DeptNode } from '../memberships/membership.queries';
import { OrgPermissionEngine, notifyOrganizationAccessChanged } from '../permissions/org-permission-engine';
import { DELEGABLE_PERMISSIONS, resolveOptionsFor, widestScope } from '../permissions/org-permission-catalogue';
import { departmentChain, holdGeneral, resolveOrg } from '../permissions/org-permission-resolver';
import { emitOrgEvent, publishOrgNotification } from '../org-notifications';
import { delegatedPathsOf } from './delegation-paths';
import { OrgDelegation, OrgDelegationEvent, DelegationEventAction } from './delegation.model';
import {
    CoverageSuggestion, DelegationDashboard, DelegationEventView, DelegationInput, DelegationIssue, DelegationPermissionImpact, DelegationPreview,
    DelegationScope, DelegationStatus, DelegationType, DelegationView, IN_FORCE_STATUSES, LIVE_DELEGATION_STATUSES, PersonLite, POSITION_OF_TYPE,
    PROTECTED_AUTHORITY, UnitLite,
} from './delegation.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);
const blocking = (code: string, message: string): DelegationIssue => ({ code, severity: 'BLOCKING', message });
const warning = (code: string, message: string): DelegationIssue => ({ code, severity: 'WARNING', message });
const info = (code: string, message: string): DelegationIssue => ({ code, severity: 'INFO', message });
const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;
const MAX_PERMISSIONS = 50;

export interface DelegationActor { companyId: string; userId: string; role: string; isAdmin: boolean }
/** The system (scheduler, leave synchronization, approval execution). */
export const SYSTEM = null;

interface Facts {
    source: Person | null;
    delegate: Person | null;
    tree: Map<string, DeptNode>;
    department: DeptNode | null;
    team: any | null;
    teamStructure: ReturnType<typeof structureOf> | null;
    sourceMemberships: any[];
    delegateMemberships: any[];
}

/** Maximum duration in days (ORG_DELEGATION_MAX_DAYS); unset or invalid: no limit. */
function maxDays(): number | null {
    const v = Number(process.env.ORG_DELEGATION_MAX_DAYS);
    return Number.isFinite(v) && v > 0 ? v : null;
}

const lite = (p: Person | null | undefined, fallbackId = ''): PersonLite => ({
    companyMemberId: p?.companyMemberId ?? fallbackId, userId: p?.userId ?? '', name: p?.name ?? null, avatar: p?.avatar ?? null,
});

export class DelegationService {
    static mode(companyId: string) { return OrgPermissionEngine.delegationMode(companyId); }

    // ── Facts and validation ───────────────────────────────────────────────────

    private static async facts(companyId: string, input: DelegationInput, session?: ClientSession): Promise<Facts> {
        const company = toOid(companyId);
        const memberIds = [input.sourceCompanyMemberId, input.delegateCompanyMemberId].filter(isObjectId);
        const [people, tree] = await Promise.all([peopleOf(companyId, { memberIds }), departmentTree(companyId, session)]);
        const team = input.teamId && isObjectId(input.teamId)
            ? await Team.findOne({ _id: toOid(input.teamId), companyId: company }).select('name leadId memberIds organizationDepartmentId isActive isArchived').session(session ?? null).lean()
            : null;
        const records: any[] = team ? await TeamMembership.find({ companyId: company, teamId: (team as any)._id, status: 'ACTIVE' }).select('userId companyMemberId position status').session(session ?? null).lean() : [];
        const memberships: any[] = memberIds.length
            ? await DepartmentMembership.find({ companyId: company, companyMemberId: { $in: memberIds.map(toOid) }, status: 'ACTIVE' }).select('companyMemberId departmentId organizationalPosition').session(session ?? null).lean()
            : [];
        const departmentId = input.departmentId && isObjectId(input.departmentId) ? input.departmentId : (team as any)?.organizationDepartmentId ? String((team as any).organizationDepartmentId) : null;
        return {
            source: people.byMember.get(input.sourceCompanyMemberId) ?? null,
            delegate: people.byMember.get(input.delegateCompanyMemberId) ?? null,
            tree,
            department: departmentId ? tree.get(departmentId) ?? null : null,
            team,
            teamStructure: team ? structureOf(team as any, records) : null,
            sourceMemberships: memberships.filter((m) => String(m.companyMemberId) === input.sourceCompanyMemberId),
            delegateMemberships: memberships.filter((m) => String(m.companyMemberId) === input.delegateCompanyMemberId),
        };
    }

    /** Whether a person (their ACTIVE memberships / team place) belongs to the delegated unit. */
    private static inUnit(facts: Facts, memberships: any[], person: Person, type: DelegationType): boolean {
        const deptId = facts.department?.id ?? null;
        const inDepartment = !!deptId && memberships.some((m) => (departmentChain(String(m.departmentId), facts.tree as any, true) ?? []).includes(deptId));
        if (POSITION_OF_TYPE[type].unit === 'DEPARTMENT') return inDepartment;
        const inTeam = !!facts.teamStructure && (facts.teamStructure.leadUserId === person.userId || facts.teamStructure.memberUserIds.includes(person.userId));
        return inTeam || inDepartment;
    }

    /** Whether the source permanently holds the delegated position / authority in the unit. */
    private static sourceHolds(facts: Facts, type: DelegationType): boolean {
        const source = facts.source;
        if (!source) return false;
        const deptId = facts.department?.id ?? null;
        switch (type) {
            case 'ACTING_DEPARTMENT_HEAD':
                return facts.sourceMemberships.some((m) => String(m.departmentId) === deptId && m.organizationalPosition === 'HEAD');
            case 'ACTING_ASSISTANT_HEAD':
                return facts.sourceMemberships.some((m) => String(m.departmentId) === deptId && m.organizationalPosition === 'ASSISTANT_HEAD');
            case 'ACTING_TEAM_LEAD':
                return facts.teamStructure?.leadUserId === source.userId;
            case 'ACTING_TEAM_OPERATOR':
                return !!facts.teamStructure?.operatorUserIds.includes(source.userId);
            case 'SELECTED_PERMISSIONS':
                return this.inUnit(facts, facts.sourceMemberships, source, facts.team ? 'ACTING_TEAM_LEAD' : 'ACTING_DEPARTMENT_HEAD');
        }
    }

    private static normalize(input: DelegationInput, facts: Facts): { departmentId: string | null; teamId: string | null; scope: DelegationScope } {
        const teamId = facts.team ? String(facts.team._id) : null;
        const departmentId = facts.department?.id ?? null;
        const scope: DelegationScope = teamId ? 'TEAM' : input.resourceScope === 'DEPARTMENT_AND_DESCENDANTS' ? 'DEPARTMENT_AND_DESCENDANTS' : 'DEPARTMENT';
        return { departmentId, teamId, scope };
    }

    /**
     * Every rule of ORG 8C. Returns the issues (BLOCKING refuse the delegation), the conflicting
     * delegations and the facts. `excludeId`: the delegation being changed.
     */
    static async validate(companyId: string, input: DelegationInput, options: { excludeId?: string; session?: ClientSession; draft?: boolean } = {}) {
        const issues: DelegationIssue[] = [];
        const facts = await this.facts(companyId, input, options.session);
        const meta = POSITION_OF_TYPE[input.type];
        const { source, delegate } = facts;
        const now = Date.now();

        // People
        if (!source) issues.push(blocking('SOURCE_NOT_FOUND', 'The original responsibility holder is not an employee of your organization.'));
        else if (source.memberType === 'CLIENT' || source.issue) issues.push(blocking('SOURCE_NOT_ACTIVE', `${source.name ?? 'The original holder'} is not an active employee.`));
        if (!delegate) issues.push(blocking('DELEGATE_NOT_FOUND', 'The delegate is not an employee of your organization.'));
        else if (delegate.memberType === 'CLIENT') issues.push(blocking('DELEGATE_NOT_ELIGIBLE', 'Client accounts cannot receive delegations.'));
        else if (delegate.issue) issues.push(blocking('DELEGATE_NOT_ACTIVE', `${delegate.name ?? 'The delegate'} is not an active employee.`));
        if (input.sourceCompanyMemberId === input.delegateCompanyMemberId) issues.push(blocking('SELF_DELEGATION', 'A person cannot delegate to themselves.'));

        // Units
        if (meta.unit === 'DEPARTMENT' && !input.departmentId) issues.push(blocking('DEPARTMENT_REQUIRED', 'Choose the department.'));
        if (meta.unit === 'TEAM' && !input.teamId) issues.push(blocking('TEAM_REQUIRED', 'Choose the team.'));
        if (meta.unit === 'ANY' && !input.teamId && !input.departmentId) issues.push(blocking('UNIT_REQUIRED', 'Choose the department or team the permissions apply to.'));
        if (input.teamId && !facts.team) issues.push(blocking('TEAM_NOT_FOUND', 'Team not found.'));
        if (facts.team && (facts.team.isArchived || facts.team.isActive === false)) issues.push(blocking('TEAM_NOT_ACTIVE', `${facts.team.name} is not active.`));
        if (input.departmentId && !facts.department) issues.push(blocking('DEPARTMENT_NOT_FOUND', 'Department not found.'));
        if (facts.department && !departmentChain(facts.department.id, facts.tree as any, true)) issues.push(blocking('DEPARTMENT_NOT_ACTIVE', `${facts.department.name} (or a department above it) is not active.`));
        if (facts.team && input.departmentId && facts.team.organizationDepartmentId && String(facts.team.organizationDepartmentId) !== input.departmentId) {
            issues.push(blocking('TEAM_DEPARTMENT_MISMATCH', `${facts.team.name} does not belong to the selected department.`));
        }
        if (input.resourceScope && facts.team && input.resourceScope !== 'TEAM') issues.push(blocking('SCOPE_NOT_SUPPORTED', 'Team delegations apply to the team only.'));

        // Positions (permanent authority only: never someone else's delegated authority)
        if (source && delegate && (facts.department || facts.team)) {
            if (!this.sourceHolds(facts, input.type)) {
                issues.push(blocking('SOURCE_NOT_HOLDER', meta.position
                    ? `${source.name ?? 'The original holder'} is not the ${meta.label.replace('Acting ', '')} of this ${meta.unit === 'TEAM' ? 'team' : 'department'}.`
                    : `${source.name ?? 'The original holder'} has no permanent place in this ${facts.team ? 'team' : 'department'}. Temporary authority cannot be delegated again.`));
            }
            if (!this.inUnit(facts, facts.delegateMemberships, delegate, input.type)) {
                issues.push(blocking('DELEGATE_NOT_IN_UNIT', `${delegate.name ?? 'The delegate'} must belong to ${facts.team?.name ?? facts.department?.name ?? 'this unit'} to act in it.`));
            }
            const already = input.type === 'ACTING_DEPARTMENT_HEAD' ? facts.delegateMemberships.some((m) => String(m.departmentId) === facts.department?.id && m.organizationalPosition === 'HEAD')
                : input.type === 'ACTING_TEAM_LEAD' ? facts.teamStructure?.leadUserId === delegate.userId
                    : input.type === 'ACTING_ASSISTANT_HEAD' ? facts.delegateMemberships.some((m) => String(m.departmentId) === facts.department?.id && m.organizationalPosition === 'ASSISTANT_HEAD')
                        : input.type === 'ACTING_TEAM_OPERATOR' ? !!facts.teamStructure?.operatorUserIds.includes(delegate.userId) : false;
            if (already) issues.push(blocking('ALREADY_HOLDS', `${delegate.name ?? 'The delegate'} already holds this position permanently.`));
        }

        // Permissions
        const unique = [...new Set(input.permissions ?? [])];
        if (unique.length > MAX_PERMISSIONS) issues.push(blocking('TOO_MANY_PERMISSIONS', `Select at most ${MAX_PERMISSIONS} permissions.`));
        for (const key of unique) {
            if ((PROTECTED_AUTHORITY as readonly string[]).includes(key)) issues.push(blocking('PROTECTED_AUTHORITY', `${key} is protected administrative authority and is never delegated.`));
            else if (!DELEGABLE_PERMISSIONS.includes(key)) issues.push(blocking('NOT_DELEGABLE', `${key} cannot be delegated.`));
        }
        if (!unique.length) issues.push(info('TITLE_ONLY', 'No permission is selected: the acting title alone grants nothing.'));
        if (input.type === 'SELECTED_PERMISSIONS' && !unique.length && !options.draft) issues.push(blocking('PERMISSIONS_REQUIRED', 'Select the permissions to delegate.'));

        // Dates
        const start = new Date(input.startAt).getTime();
        const end = new Date(input.endAt).getTime();
        if (!Number.isFinite(start) || !Number.isFinite(end)) issues.push(blocking('INVALID_DATES', 'Start and end must be valid dates.'));
        else {
            if (end <= start) issues.push(blocking('END_BEFORE_START', 'The delegation must end after it starts.'));
            if (end <= now) issues.push(blocking('END_IN_PAST', 'The end date is in the past.'));
            if (start < now && end > now) issues.push(info('STARTS_NOW', 'The start time has passed: it starts as soon as it is confirmed.'));
            const limit = maxDays();
            if (limit && end - start > limit * 86_400_000) issues.push(blocking('TOO_LONG', `Delegations may last at most ${limit} days in your organization.`));
        }

        // Leave
        if (input.leaveRequestId) {
            const leave: any = isObjectId(input.leaveRequestId) ? await LeaveRequest.findOne({ _id: toOid(input.leaveRequestId), companyId: toOid(companyId) }).select('employeeId status startDate endDate').lean() : null;
            if (!leave || !source || String(leave.employeeId) !== source.userId) issues.push(blocking('LEAVE_NOT_FOUND', 'The leave request was not found for the original holder.'));
            else if (!['PENDING', 'APPROVED', 'CHANGES_REQUESTED'].includes(leave.status)) issues.push(blocking('LEAVE_NOT_ACTIVE', `The leave request is ${String(leave.status).toLowerCase()}.`));
            else if (Number.isFinite(start) && Number.isFinite(end)) {
                const tz = await TimezoneUtils.getCompanyTimezone(companyId);
                const leaveStart = TimezoneUtils.constructDateTimeInTimezone(leave.startDate, '00:00', tz).getTime();
                const leaveEnd = TimezoneUtils.constructDateTimeInTimezone(TimezoneUtils.addDaysToDateString(leave.endDate, 1), '00:00', tz).getTime();
                if (end <= leaveStart || start >= leaveEnd) issues.push(warning('OUTSIDE_LEAVE', 'The delegation does not overlap the leave dates.'));
                else if (start < leaveStart || end > leaveEnd) issues.push(info('BEYOND_LEAVE', 'The delegation starts before or ends after the leave.'));
            }
        }
        if (delegate && Number.isFinite(start) && Number.isFinite(end) && end > start) {
            const tz = await TimezoneUtils.getCompanyTimezone(companyId);
            const from = TimezoneUtils.formatDateInTimezone(new Date(start), tz);
            const to = TimezoneUtils.formatDateInTimezone(new Date(end), tz);
            const away = await LeaveRequest.exists({ companyId: toOid(companyId), employeeId: toOid(delegate.userId), status: { $in: ['PENDING', 'APPROVED'] as any[] }, startDate: { $lte: to }, endDate: { $gte: from } });
            if (away) issues.push(warning('DELEGATE_ON_LEAVE', `${delegate.name ?? 'The delegate'} has leave during this period.`));
        }

        // Conflicts (live delegations overlapping the period)
        const conflicts = Number.isFinite(start) && Number.isFinite(end) && end > start
            ? await this.conflicts(companyId, input, facts, new Date(start), new Date(end), options.excludeId, options.session)
            : [];
        for (const c of conflicts) issues.push(blocking(c.code, c.message));
        return { issues, conflicts, facts };
    }

    private static async conflicts(companyId: string, input: DelegationInput, facts: Facts, start: Date, end: Date, excludeId: string | undefined, session?: ClientSession) {
        const { departmentId, teamId } = this.normalize(input, facts);
        const overlap = { startAt: { $lt: end }, endAt: { $gt: start }, status: { $in: LIVE_DELEGATION_STATUSES } };
        const base: Record<string, unknown> = { companyId: toOid(companyId), ...overlap, ...(excludeId && isObjectId(excludeId) ? { _id: { $ne: toOid(excludeId) } } : {}) };
        const or: Record<string, unknown>[] = [
            // Circular: the delegate already delegates to the source.
            { sourceCompanyMemberId: toOid(input.delegateCompanyMemberId), delegateCompanyMemberId: toOid(input.sourceCompanyMemberId) },
            // Duplicate: the same source, delegate, type and unit.
            { sourceCompanyMemberId: toOid(input.sourceCompanyMemberId), delegateCompanyMemberId: toOid(input.delegateCompanyMemberId), type: input.type, departmentId: departmentId ? toOid(departmentId) : null, teamId: teamId ? toOid(teamId) : null },
        ];
        // One acting head per department, one acting lead per team; assistant / operator acting positions per source.
        if (input.type === 'ACTING_DEPARTMENT_HEAD' && departmentId) or.push({ type: 'ACTING_DEPARTMENT_HEAD', departmentId: toOid(departmentId) });
        if (input.type === 'ACTING_TEAM_LEAD' && teamId) or.push({ type: 'ACTING_TEAM_LEAD', teamId: toOid(teamId) });
        if (input.type === 'ACTING_ASSISTANT_HEAD' && departmentId) or.push({ type: 'ACTING_ASSISTANT_HEAD', departmentId: toOid(departmentId), sourceCompanyMemberId: toOid(input.sourceCompanyMemberId) });
        if (input.type === 'ACTING_TEAM_OPERATOR' && teamId) or.push({ type: 'ACTING_TEAM_OPERATOR', teamId: toOid(teamId), sourceCompanyMemberId: toOid(input.sourceCompanyMemberId) });
        const rows: any[] = await OrgDelegation.find({ ...base, $or: or }).select('type status startAt endAt sourceCompanyMemberId delegateCompanyMemberId').session(session ?? null).limit(20).lean();
        if (!rows.length) return [];
        const people = await peopleOf(companyId, { memberIds: rows.flatMap((r) => [r.sourceCompanyMemberId, r.delegateCompanyMemberId]) });
        return rows.map((r) => {
            const circular = String(r.sourceCompanyMemberId) === input.delegateCompanyMemberId && String(r.delegateCompanyMemberId) === input.sourceCompanyMemberId;
            const delegateName = people.byMember.get(String(r.delegateCompanyMemberId))?.name ?? null;
            const sourceName = people.byMember.get(String(r.sourceCompanyMemberId))?.name ?? null;
            return {
                id: String(r._id), type: r.type as DelegationType, status: r.status as DelegationStatus, startAt: iso(r.startAt)!, endAt: iso(r.endAt)!, delegateName, sourceName,
                code: circular ? 'CIRCULAR_DELEGATION' : 'DELEGATION_CONFLICT',
                message: circular
                    ? `${delegateName ?? 'The delegate'} already delegates to ${sourceName ?? 'the original holder'} in this period: delegations cannot go both ways.`
                    : `${POSITION_OF_TYPE[r.type as DelegationType].label} overlaps an existing ${String(r.status).toLowerCase().replace('_', ' ')} delegation to ${delegateName ?? 'someone else'}.`,
            };
        });
    }

    /** ORG 8C (12): what the delegate would receive, from the source's current authority. */
    static async impact(companyId: string, input: DelegationInput, facts: Facts): Promise<DelegationPermissionImpact> {
        const orgMode = OrgPermissionEngine.mode(companyId);
        const mode = this.mode(companyId);
        const basis: DelegationPermissionImpact['basis'] = orgMode === 'enforce' && mode === 'enforce' ? 'ENFORCED' : mode === 'shadow' ? 'SHADOW' : 'ESTIMATE';
        const selected = [...new Set(input.permissions ?? [])].filter((p) => DELEGABLE_PERMISSIONS.includes(p));
        const out: DelegationPermissionImpact = { effective: [], notHeldBySource: [], revokedForDelegate: [], alreadyHeld: [], basis };
        if (!selected.length || !facts.source || !facts.delegate) return { ...out, notHeldBySource: selected };
        const { departmentId, teamId, scope } = this.normalize(input, facts);
        const [set, sourcePaths, sourceMember, delegateMember, own] = await Promise.all([
            OrgPermissionEngine.policySet(companyId),
            OrgPermissionEngine.paths(companyId, facts.source.userId),
            OrgPermissionEngine.member(companyId, facts.source.userId),
            OrgPermissionEngine.member(companyId, facts.delegate.userId),
            OrgPermissionEngine.decisions(companyId, facts.delegate.userId, selected, { delegations: false }),
        ]);
        const paths = delegatedPathsOf(sourcePaths, { id: 'preview', type: input.type, departmentId, teamId, permissions: selected, resourceScope: scope, sourceUserId: facts.source.userId }, sourceMember?.revoked ?? []);
        for (const permission of selected) {
            if (delegateMember?.revoked.includes(permission)) { out.revokedForDelegate.push(permission); continue; }
            const decision = resolveOrg(set, paths, permission, widestScope(permission), resolveOptionsFor(permission));
            if (holdGeneral(decision) !== 'HELD') { out.notHeldBySource.push(permission); continue; }
            if (own.get(permission) && holdGeneral(own.get(permission)!) === 'HELD') out.alreadyHeld.push(permission);
            else out.effective.push(permission);
        }
        return out;
    }

    /** Whether submitting this delegation needs an approval, and the ORG 9 workflow that decides it. */
    private static async approvalOf(actor: DelegationActor, kind: 'TEMPORARY_DELEGATION' | 'DELEGATION_EXTENSION' | 'SELECTED_PERMISSION_REQUEST', units: { departmentIds: string[]; teamIds: string[] }) {
        const { ApprovalGate } = await import('../approvals/approval-gate.js');
        const requirement = await ApprovalGate.requirement(actor.companyId, { requestType: kind, ...units }, { isAdmin: actor.isAdmin, userId: actor.userId });
        return { requiresApproval: !actor.isAdmin || requirement.required, workflow: requirement.workflow };
    }

    static async preview(actor: DelegationActor, input: DelegationInput, excludeId?: string): Promise<DelegationPreview> {
        this.assertCanPropose(actor);
        const { issues, conflicts, facts } = await this.validate(actor.companyId, input, { excludeId });
        const impact = await this.impact(actor.companyId, input, facts);
        if (impact.notHeldBySource.length) issues.push(warning('NOT_HELD_BY_SOURCE', `The original holder does not hold ${impact.notHeldBySource.join(', ')} for this unit: nothing is delegated for ${impact.notHeldBySource.length === 1 ? 'it' : 'them'}.`));
        if (impact.revokedForDelegate.length) issues.push(info('REVOKED_FOR_DELEGATE', `Individually revoked from the delegate (stays revoked): ${impact.revokedForDelegate.join(', ')}.`));
        const { departmentId, teamId } = this.normalize(input, facts);
        const approval = await this.approvalOf(actor, input.type === 'SELECTED_PERMISSIONS' ? 'SELECTED_PERMISSION_REQUEST' : 'TEMPORARY_DELEGATION', { departmentIds: departmentId ? [departmentId] : [], teamIds: teamId ? [teamId] : [] });
        const mode = this.mode(actor.companyId);
        return {
            input,
            source: facts.source ? lite(facts.source) : null,
            delegate: facts.delegate ? lite(facts.delegate) : null,
            department: facts.department ? { id: facts.department.id, name: facts.department.name, kind: 'DEPARTMENT', status: facts.department.status } : null,
            team: facts.team ? { id: String(facts.team._id), name: facts.team.name, kind: 'TEAM', status: facts.team.isArchived ? 'ARCHIVED' : facts.team.isActive === false ? 'INACTIVE' : 'ACTIVE' } : null,
            issues,
            conflicts: conflicts.map(({ code, message, ...c }) => c),
            impact,
            requiresApproval: approval.requiresApproval,
            approvalWorkflow: approval.workflow ? { id: approval.workflow.id, name: approval.workflow.name, revision: approval.workflow.revision } : null,
            canSubmit: !issues.some((i) => i.severity === 'BLOCKING'),
            rolloutMode: mode,
            note: impact.basis === 'ENFORCED'
                ? 'Delegated permissions apply only between the start and end, only while the original holder keeps this authority, and never beyond the selected unit.'
                : 'Delegated permissions are computed but not granted yet: temporary delegation or organization policies are not enforced for your company.',
        };
    }

    // ── Authorization helpers ──────────────────────────────────────────────────

    /** The feature must be on; who may propose what is checked by the caller (own responsibilities for employees). */
    private static assertCanPropose(actor: DelegationActor) {
        if (this.mode(actor.companyId) === 'off') throw fail(404, 'Temporary delegation is not available for your organization yet.', 'DELEGATION_DISABLED');
    }

    private static async actorMemberId(actor: DelegationActor): Promise<string | null> {
        const m = await OrgPermissionEngine.member(actor.companyId, actor.userId);
        return m?.companyMemberId ?? null;
    }

    private static async load(companyId: string, id: string, session?: ClientSession): Promise<any> {
        if (!isObjectId(id)) throw fail(404, 'Delegation not found.', 'DELEGATION_NOT_FOUND');
        const doc: any = await OrgDelegation.findOne({ _id: toOid(id), companyId: toOid(companyId) }).session(session ?? null).lean();
        if (!doc) throw fail(404, 'Delegation not found.', 'DELEGATION_NOT_FOUND');
        return doc;
    }

    private static involves(doc: any, userId: string) {
        return [doc.sourceUserId, doc.delegateUserId, doc.createdBy].some((u) => u && String(u) === userId);
    }

    private static inputOf(doc: any): DelegationInput {
        return {
            type: doc.type, sourceCompanyMemberId: String(doc.sourceCompanyMemberId), delegateCompanyMemberId: String(doc.delegateCompanyMemberId),
            departmentId: doc.departmentId ? String(doc.departmentId) : null, teamId: doc.teamId ? String(doc.teamId) : null, permissions: doc.permissions ?? [],
            resourceScope: doc.resourceScope, startAt: iso(doc.startAt)!, endAt: iso(doc.endAt)!, reason: doc.reason ?? null, leaveRequestId: doc.leaveRequestId ? String(doc.leaveRequestId) : null,
        };
    }

    // ── Writes ─────────────────────────────────────────────────────────────────

    private static async event(session: ClientSession | null, companyId: string, delegationId: unknown, action: DelegationEventAction, from: string | null, to: string | null, actorId: string | null, reason: string | null, details: Record<string, unknown> | null = null) {
        await OrgDelegationEvent.create([{
            companyId: toOid(companyId), delegationId: toOid(delegationId), action, fromStatus: from, toStatus: to,
            actorId: actorId ? toOid(actorId) : null, reason: reason ? reason.slice(0, 500) : null, details,
        }], session ? { session } : {});
    }

    /** Conditional status change (status + version): exactly once whoever runs it. */
    private static async transition(session: ClientSession | null, doc: any, to: DelegationStatus, set: Record<string, unknown>, action: DelegationEventAction, actorId: string | null, reason: string | null, details: Record<string, unknown> | null = null): Promise<boolean> {
        const res = await OrgDelegation.updateOne(
            { _id: doc._id, companyId: doc.companyId, status: doc.status, version: doc.version },
            { $set: { status: to, ...set }, $inc: { version: 1 } },
            session ? { session } : {},
        );
        if (res.modifiedCount !== 1) return false;
        await this.event(session, String(doc.companyId), doc._id, action, doc.status, to, actorId, reason, details);
        return true;
    }

    /**
     * Create (draft or submit). Company Admins: any valid delegation; others: their own
     * responsibilities only, always for approval.
     */
    static async create(actor: DelegationActor, input: DelegationInput, options: { draft: boolean }) {
        this.assertCanPropose(actor);
        const own = await this.actorMemberId(actor);
        if (!actor.isAdmin && own !== input.sourceCompanyMemberId) throw fail(403, 'You can only delegate your own responsibilities.', 'NOT_AUTHORIZED');
        const { issues, facts } = await this.validate(actor.companyId, input, { draft: options.draft });
        const block = issues.find((i) => i.severity === 'BLOCKING' && (!options.draft || ['SOURCE_NOT_FOUND', 'DELEGATE_NOT_FOUND', 'SELF_DELEGATION', 'PROTECTED_AUTHORITY', 'NOT_DELEGABLE', 'INVALID_DATES', 'END_BEFORE_START'].includes(i.code)));
        if (block) throw fail(block.code.endsWith('NOT_FOUND') ? 404 : block.code === 'DELEGATION_CONFLICT' || block.code === 'CIRCULAR_DELEGATION' ? 409 : 400, block.message, block.code, { issues });
        const { departmentId, teamId, scope } = this.normalize(input, facts);
        const timezone = await TimezoneUtils.getCompanyTimezone(actor.companyId);
        const id = new Types.ObjectId();
        await DepartmentManagementService.inCompanyTransaction(actor.companyId, async (session) => {
            if (!options.draft) {
                const again = await this.conflicts(actor.companyId, input, facts, new Date(input.startAt), new Date(input.endAt), undefined, session);
                if (again.length) throw fail(409, again[0].message, again[0].code);
            }
            await OrgDelegation.create([{
                _id: id, companyId: toOid(actor.companyId), type: input.type, status: 'DRAFT',
                sourceCompanyMemberId: toOid(input.sourceCompanyMemberId), sourceUserId: toOid(facts.source!.userId),
                delegateCompanyMemberId: toOid(input.delegateCompanyMemberId), delegateUserId: toOid(facts.delegate!.userId),
                departmentId: departmentId ? toOid(departmentId) : null, teamId: teamId ? toOid(teamId) : null,
                permissions: [...new Set(input.permissions ?? [])], resourceScope: scope,
                startAt: new Date(input.startAt), endAt: new Date(input.endAt), timezone, reason: input.reason?.trim() || null,
                leaveRequestId: input.leaveRequestId ? toOid(input.leaveRequestId) : null, createdBy: toOid(actor.userId),
            }], { session });
            await this.event(session, actor.companyId, id, options.draft ? 'DRAFT_SAVED' : 'CREATED', null, 'DRAFT', actor.userId, input.reason ?? null);
        });
        if (options.draft) return this.get(actor, String(id));
        const doc: any = await OrgDelegation.findById(id).lean();
        return this.submit(actor, String(id), doc.version);
    }

    /** Edit a draft (the creator or a Company Admin). */
    static async updateDraft(actor: DelegationActor, id: string, input: DelegationInput, version: number) {
        const doc = await this.load(actor.companyId, id);
        if (doc.status !== 'DRAFT') throw fail(409, 'Only drafts can be edited. Cancel and create a new delegation instead.', 'NOT_DRAFT');
        if (!actor.isAdmin && String(doc.createdBy) !== actor.userId) throw fail(403, 'Only the author or a Company Admin can edit this draft.', 'NOT_AUTHORIZED');
        if (!actor.isAdmin && (await this.actorMemberId(actor)) !== input.sourceCompanyMemberId) throw fail(403, 'You can only delegate your own responsibilities.', 'NOT_AUTHORIZED');
        const { facts, issues } = await this.validate(actor.companyId, input, { excludeId: id, draft: true });
        const hard = issues.find((i) => i.severity === 'BLOCKING' && ['SOURCE_NOT_FOUND', 'DELEGATE_NOT_FOUND', 'SELF_DELEGATION', 'PROTECTED_AUTHORITY', 'NOT_DELEGABLE', 'INVALID_DATES', 'END_BEFORE_START'].includes(i.code));
        if (hard) throw fail(400, hard.message, hard.code, { issues });
        const { departmentId, teamId, scope } = this.normalize(input, facts);
        const res = await OrgDelegation.updateOne({ _id: doc._id, companyId: doc.companyId, status: 'DRAFT', version }, {
            $set: {
                type: input.type, sourceCompanyMemberId: toOid(input.sourceCompanyMemberId), sourceUserId: toOid(facts.source!.userId),
                delegateCompanyMemberId: toOid(input.delegateCompanyMemberId), delegateUserId: toOid(facts.delegate!.userId),
                departmentId: departmentId ? toOid(departmentId) : null, teamId: teamId ? toOid(teamId) : null, permissions: [...new Set(input.permissions ?? [])], resourceScope: scope,
                startAt: new Date(input.startAt), endAt: new Date(input.endAt), reason: input.reason?.trim() || null, leaveRequestId: input.leaveRequestId ? toOid(input.leaveRequestId) : null,
            },
            $inc: { version: 1 },
        });
        if (res.modifiedCount !== 1) throw fail(409, 'This draft was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.event(null, actor.companyId, doc._id, 'UPDATED', 'DRAFT', 'DRAFT', actor.userId, null);
        return this.get(actor, id);
    }

    /**
     * Submit a draft: validated again; needs approval (PENDING_APPROVAL) or, for a Company Admin
     * without an applicable workflow, SCHEDULED / ACTIVE right away.
     */
    static async submit(actor: DelegationActor, id: string, version: number) {
        if (this.mode(actor.companyId) === 'off') throw fail(404, 'Temporary delegation is not available for your organization yet.', 'DELEGATION_DISABLED');
        const doc = await this.load(actor.companyId, id);
        if (doc.status !== 'DRAFT') throw fail(409, 'This delegation was already submitted.', 'NOT_DRAFT');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        if (!actor.isAdmin && String(doc.createdBy) !== actor.userId) throw fail(403, 'Only the author or a Company Admin can submit this delegation.', 'NOT_AUTHORIZED');
        const input = this.inputOf(doc);
        const { issues, facts } = await this.validate(actor.companyId, input, { excludeId: id });
        const block = issues.find((i) => i.severity === 'BLOCKING');
        if (block) throw fail(block.code === 'DELEGATION_CONFLICT' || block.code === 'CIRCULAR_DELEGATION' ? 409 : 400, block.message, block.code, { issues });
        const { departmentId, teamId } = this.normalize(input, facts);
        const approval = await this.approvalOf(actor, doc.type === 'SELECTED_PERMISSIONS' ? 'SELECTED_PERMISSION_REQUEST' : 'TEMPORARY_DELEGATION', { departmentIds: departmentId ? [departmentId] : [], teamIds: teamId ? [teamId] : [] });
        const now = Date.now();
        // ORG 12.1D (D2): a Company Admin who is the source or the delegate cannot put the delegation
        // into effect alone: approve() refuses them, so submitting without a workflow does too. It
        // waits for another Company Admin (Approve on the delegation) instead.
        const involved = actor.isAdmin && (String(doc.sourceUserId) === actor.userId || String(doc.delegateUserId) === actor.userId);
        const to: DelegationStatus = approval.requiresApproval || involved ? 'PENDING_APPROVAL' : new Date(doc.startAt).getTime() <= now ? 'ACTIVE' : 'SCHEDULED';
        await DepartmentManagementService.inCompanyTransaction(actor.companyId, async (session) => {
            const again = await this.conflicts(actor.companyId, input, facts, new Date(doc.startAt), new Date(doc.endAt), id, session);
            if (again.length) throw fail(409, again[0].message, again[0].code);
            const set: Record<string, unknown> = to === 'PENDING_APPROVAL' ? {} : { approvedBy: toOid(actor.userId), approvedAt: new Date(), ...(to === 'ACTIVE' ? { activatedAt: new Date() } : {}) };
            const ok = await this.transition(session, doc, to, set, 'SUBMITTED', actor.userId, doc.reason, { requiresApproval: approval.requiresApproval, workflowId: approval.workflow?.id ?? null });
            if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        });
        // ORG 9: an applicable workflow decides; the request is created after the delegation is pending.
        if (to === 'PENDING_APPROVAL' && approval.workflow) {
            const { ApprovalRequestService } = await import('../approvals/approval-request.service.js');
            await ApprovalRequestService.createForDelegation(actor, id, doc.type === 'SELECTED_PERMISSIONS' ? 'SELECTED_PERMISSION_REQUEST' : 'TEMPORARY_DELEGATION').catch(() => undefined);
        }
        const fresh = await this.load(actor.companyId, id);
        if (to !== 'PENDING_APPROVAL') await this.afterStart(fresh, actor.userId);
        else emitOrgEvent('company:delegations_updated', actor.companyId, [String(fresh.sourceUserId), String(fresh.delegateUserId)], { delegationId: id, status: to });
        return this.get(actor, id);
    }

    /**
     * Approve a pending delegation. Company Admins directly (no workflow), or the approval engine
     * after the final decision (`actor` null, `approverUserId` the deciding person). Validated again.
     */
    static async approve(companyId: string, id: string, approverUserId: string, options: { actor: DelegationActor | null; requestId?: string | null; reason?: string | null }) {
        const doc = await this.load(companyId, id);
        if (doc.status !== 'PENDING_APPROVAL') throw fail(409, `This delegation is ${String(doc.status).toLowerCase().replace('_', ' ')}.`, 'NOT_PENDING');
        if (options.actor) {
            if (!options.actor.isAdmin) throw fail(403, 'Only Company Admins can approve delegations.', 'NOT_AUTHORIZED');
            if (doc.approvalRequestId) throw fail(409, 'This delegation is decided through its approval request.', 'APPROVAL_REQUEST_PENDING');
            if (String(doc.sourceUserId) === options.actor.userId || String(doc.delegateUserId) === options.actor.userId) throw fail(403, 'You cannot approve a delegation that involves you.', 'SELF_APPROVAL');
        }
        const input = this.inputOf(doc);
        const { issues, facts } = await this.validate(companyId, input, { excludeId: id });
        const block = issues.find((i) => i.severity === 'BLOCKING');
        if (block) throw fail(409, block.message, block.code, { issues });
        const now = Date.now();
        const to: DelegationStatus = new Date(doc.startAt).getTime() <= now ? 'ACTIVE' : 'SCHEDULED';
        await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
            const again = await this.conflicts(companyId, input, facts, new Date(doc.startAt), new Date(doc.endAt), id, session);
            if (again.length) throw fail(409, again[0].message, again[0].code);
            const ok = await this.transition(session, doc, to, { approvedBy: toOid(approverUserId), approvedAt: new Date(), ...(to === 'ACTIVE' ? { activatedAt: new Date() } : {}) },
                'APPROVED', approverUserId, options.reason ?? null, { requestId: options.requestId ?? null });
            if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        });
        await this.afterStart(await this.load(companyId, id), approverUserId);
        return { id, status: to };
    }

    static async reject(companyId: string, id: string, actorUserId: string | null, options: { actor: DelegationActor | null; reason: string | null; requestId?: string | null }) {
        const doc = await this.load(companyId, id);
        if (doc.status !== 'PENDING_APPROVAL') return { id, status: doc.status, changed: false };
        if (options.actor && !options.actor.isAdmin) throw fail(403, 'Only Company Admins can reject delegations.', 'NOT_AUTHORIZED');
        const ok = await this.transition(null, doc, 'REJECTED', { statusReason: options.reason, endedAt: new Date() }, 'REJECTED', actorUserId, options.reason, { requestId: options.requestId ?? null });
        if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        emitOrgEvent('company:delegations_updated', companyId, [String(doc.sourceUserId), String(doc.delegateUserId), String(doc.createdBy)], { delegationId: id, status: 'REJECTED' });
        return { id, status: 'REJECTED' as const, changed: true };
    }

    /**
     * Extend (end later). Company Admins directly unless a workflow requires approval; the source
     * holder through an approval request. Never shortens (revoke / end early for that).
     */
    static async extend(actor: DelegationActor | null, companyId: string, id: string, endAtText: string, version: number, reason: string | null, options: { requestId?: string | null; approverUserId?: string } = {}) {
        const doc = await this.load(companyId, id);
        if (!['SCHEDULED', 'ACTIVE'].includes(doc.status)) throw fail(409, 'Only scheduled or active delegations can be extended.', 'NOT_EXTENDABLE');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const endAt = new Date(endAtText);
        if (!Number.isFinite(endAt.getTime()) || endAt.getTime() <= new Date(doc.endAt).getTime()) throw fail(400, 'The new end must be later than the current end.', 'INVALID_EXTENSION');
        if (actor) {
            if (!actor.isAdmin) {
                if (String(doc.sourceUserId) !== actor.userId) throw fail(403, 'Only the original holder or a Company Admin can extend this delegation.', 'NOT_AUTHORIZED');
                const approval = await this.approvalOf(actor, 'DELEGATION_EXTENSION', { departmentIds: doc.departmentId ? [String(doc.departmentId)] : [], teamIds: doc.teamId ? [String(doc.teamId)] : [] });
                if (!approval.workflow) throw fail(409, 'Extending a delegation needs approval. Ask a Company Admin to extend it.', 'APPROVAL_REQUIRED');
                const { ApprovalRequestService } = await import('../approvals/approval-request.service.js');
                const request = await ApprovalRequestService.createForDelegationExtension(actor, id, endAt.toISOString(), version, reason);
                return { id, status: doc.status, extended: false, requestId: request.id };
            }
            const approval = await this.approvalOf(actor, 'DELEGATION_EXTENSION', { departmentIds: doc.departmentId ? [String(doc.departmentId)] : [], teamIds: doc.teamId ? [String(doc.teamId)] : [] });
            const involved = String(doc.sourceUserId) === actor.userId || String(doc.delegateUserId) === actor.userId;
            // ORG 12.1D (D2): same rule as approve(): not alone on a delegation that involves you.
            if (involved && !(approval.requiresApproval && approval.workflow)) throw fail(403, 'You cannot extend a delegation that involves you. Ask another Company Admin.', 'SELF_APPROVAL');
            if (approval.requiresApproval && approval.workflow) {
                const { ApprovalRequestService } = await import('../approvals/approval-request.service.js');
                const request = await ApprovalRequestService.createForDelegationExtension(actor, id, endAt.toISOString(), version, reason);
                return { id, status: doc.status, extended: false, requestId: request.id };
            }
        }
        const input = { ...this.inputOf(doc), endAt: endAt.toISOString() };
        const { issues, facts } = await this.validate(companyId, input, { excludeId: id });
        const block = issues.find((i) => i.severity === 'BLOCKING' && i.code !== 'STARTS_NOW');
        if (block) throw fail(409, block.message, block.code, { issues });
        await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
            const again = await this.conflicts(companyId, input, facts, new Date(doc.startAt), endAt, id, session);
            if (again.length) throw fail(409, again[0].message, again[0].code);
            const res = await OrgDelegation.updateOne({ _id: doc._id, status: doc.status, version: doc.version }, { $set: { endAt, 'notified.expiring': false }, $inc: { version: 1 } }, { session });
            if (res.modifiedCount !== 1) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
            await this.event(session, companyId, doc._id, 'EXTENDED', doc.status, doc.status, actor?.userId ?? options.approverUserId ?? null, reason, { from: iso(doc.endAt), to: endAt.toISOString(), requestId: options.requestId ?? null });
        });
        emitOrgEvent('company:delegations_updated', companyId, [String(doc.sourceUserId), String(doc.delegateUserId)], { delegationId: id, status: doc.status });
        notifyOrganizationAccessChanged(companyId, 'DELEGATION_EXTENDED', [String(doc.delegateUserId)]);
        return { id, status: doc.status, extended: true, requestId: null };
    }

    /** Revoke now (Company Admin, the source holder, or the delegate giving it up). */
    static async revoke(actor: DelegationActor, id: string, version: number, reason: string | null) {
        const doc = await this.load(actor.companyId, id);
        if (!actor.isAdmin && String(doc.sourceUserId) !== actor.userId && String(doc.delegateUserId) !== actor.userId) throw fail(403, 'You cannot revoke this delegation.', 'NOT_AUTHORIZED');
        if (!['ACTIVE', 'SCHEDULED', 'SUSPENDED'].includes(doc.status)) throw fail(409, 'Only scheduled, active or suspended delegations can be revoked.', 'NOT_REVOCABLE');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const ok = await this.transition(null, doc, 'REVOKED', { revokedBy: toOid(actor.userId), revokedAt: new Date(), endedAt: new Date(), statusReason: reason }, 'REVOKED', actor.userId, reason);
        if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        await this.afterEnd(doc, 'REVOKED', reason ?? 'Revoked', actor.userId);
        return { id, status: 'REVOKED' as const };
    }

    /** Cancel before it starts (Company Admin, the author or the source holder). */
    static async cancel(actor: DelegationActor, id: string, version: number, reason: string | null) {
        const doc = await this.load(actor.companyId, id);
        if (!actor.isAdmin && String(doc.createdBy) !== actor.userId && String(doc.sourceUserId) !== actor.userId) throw fail(403, 'You cannot cancel this delegation.', 'NOT_AUTHORIZED');
        if (!['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED'].includes(doc.status)) throw fail(409, 'Only drafts, pending or scheduled delegations can be cancelled. Revoke an active one.', 'NOT_CANCELLABLE');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const ok = await this.transition(null, doc, 'CANCELLED', { endedAt: new Date(), statusReason: reason }, 'CANCELLED', actor.userId, reason);
        if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        if (doc.approvalRequestId) {
            const { ApprovalRequestService } = await import('../approvals/approval-request.service.js');
            await ApprovalRequestService.cancelLinked(actor.companyId, String(doc.approvalRequestId), 'The delegation was cancelled.').catch(() => undefined);
        }
        await this.afterEnd(doc, 'CANCELLED', reason ?? 'Cancelled', actor.userId);
        return { id, status: 'CANCELLED' as const };
    }

    /** Resume a suspended delegation once it is valid again (Company Admins). */
    static async resume(actor: DelegationActor, id: string, version: number) {
        if (!actor.isAdmin) throw fail(403, 'Only Company Admins can resume delegations.', 'NOT_AUTHORIZED');
        const doc = await this.load(actor.companyId, id);
        if (doc.status !== 'SUSPENDED') throw fail(409, 'Only suspended delegations can be resumed.', 'NOT_SUSPENDED');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const { issues } = await this.validate(actor.companyId, this.inputOf(doc), { excludeId: id });
        const block = issues.find((i) => i.severity === 'BLOCKING');
        if (block) throw fail(409, block.message, block.code, { issues });
        const to: DelegationStatus = new Date(doc.startAt).getTime() <= Date.now() ? 'ACTIVE' : 'SCHEDULED';
        const ok = await this.transition(null, doc, to, { statusReason: null, ...(to === 'ACTIVE' && !doc.activatedAt ? { activatedAt: new Date() } : {}) }, 'RESUMED', actor.userId, null);
        if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        notifyOrganizationAccessChanged(actor.companyId, 'DELEGATION_RESUMED', [String(doc.delegateUserId)]);
        emitOrgEvent('company:delegations_updated', actor.companyId, [String(doc.sourceUserId), String(doc.delegateUserId)], { delegationId: id, status: to });
        return { id, status: to };
    }

    // ── After-change effects (refresh, notifications: once each) ─────────────────

    private static unitName(doc: any, tree?: Map<string, DeptNode>, teamName?: string | null) {
        return teamName ?? (doc.departmentId && tree ? tree.get(String(doc.departmentId))?.name : null) ?? 'the organization';
    }

    private static async labels(doc: any) {
        const tree = await departmentTree(String(doc.companyId));
        const team: any = doc.teamId ? await Team.findOne({ _id: doc.teamId, companyId: doc.companyId }).select('name').lean() : null;
        return { delegationLabel: POSITION_OF_TYPE[doc.type as DelegationType].label, unitName: this.unitName(doc, tree, team?.name ?? null) };
    }

    /** Claims one notification flag; true when this call is the one to send it. */
    private static async claim(doc: any, flag: 'scheduled' | 'activated' | 'expiring' | 'ended'): Promise<boolean> {
        const res = await OrgDelegation.updateOne({ _id: doc._id, [`notified.${flag}`]: { $ne: true } }, { $set: { [`notified.${flag}`]: true } }, { timestamps: false });
        return res.modifiedCount === 1;
    }

    private static async afterStart(doc: any, actorId: string | null) {
        const companyId = String(doc.companyId);
        const people = [String(doc.sourceUserId), String(doc.delegateUserId)];
        emitOrgEvent('company:delegations_updated', companyId, people, { delegationId: String(doc._id), status: doc.status });
        if (doc.status === 'ACTIVE') notifyOrganizationAccessChanged(companyId, 'DELEGATION_ACTIVATED', [String(doc.delegateUserId)]);
        if (this.mode(companyId) !== 'enforce') return;
        const flag = doc.status === 'ACTIVE' ? 'activated' : 'scheduled';
        if (!(await this.claim(doc, flag))) return;
        const l = await this.labels(doc);
        publishOrgNotification('organization-delegation', {
            type: doc.status === 'ACTIVE' ? 'DELEGATION_ACTIVATED' : 'DELEGATION_SCHEDULED', companyId, recipientUserIds: people, actorId,
            entityId: String(doc._id), entityType: 'ORG_DELEGATION', eventId: `delegation:${doc._id}:${flag}`,
            metadata: { ...l, startAt: iso(doc.startAt), endAt: iso(doc.endAt), timezone: doc.timezone }, actionUrl: `/delegations/${doc._id}`,
        });
    }

    private static async afterEnd(doc: any, status: DelegationStatus, reason: string, actorId: string | null) {
        const companyId = String(doc.companyId);
        const people = [String(doc.sourceUserId), String(doc.delegateUserId)];
        emitOrgEvent('company:delegations_updated', companyId, people, { delegationId: String(doc._id), status });
        if (doc.status === 'ACTIVE' || doc.status === 'SCHEDULED') notifyOrganizationAccessChanged(companyId, `DELEGATION_${status}`, [String(doc.delegateUserId)]);
        if (this.mode(companyId) !== 'enforce' || doc.status === 'DRAFT') return;
        if (!(await this.claim(doc, 'ended'))) return;
        const l = await this.labels(doc);
        publishOrgNotification('organization-delegation', {
            type: 'DELEGATION_REVOKED', companyId, recipientUserIds: people, actorId, entityId: String(doc._id), entityType: 'ORG_DELEGATION',
            eventId: `delegation:${doc._id}:ended`, metadata: { ...l, reason, status, endAt: iso(doc.endAt) }, actionUrl: `/delegations/${doc._id}`,
        });
    }

    // ── Scheduler (delegation.scheduler.ts): idempotent, safe across workers ─────

    /** SCHEDULED whose start has come: validated again, then ACTIVE (or SUSPENDED when invalid). */
    static async activateDue(now = new Date(), limit = 200): Promise<number> {
        const due: any[] = await OrgDelegation.find({ status: 'SCHEDULED', startAt: { $lte: now }, endAt: { $gt: now } }).sort({ startAt: 1 }).limit(limit).lean();
        let n = 0;
        for (const doc of due) {
            const companyId = String(doc.companyId);
            if (this.mode(companyId) === 'off') continue;
            const problem = await this.invalidReason(doc);
            if (problem) { await this.suspendDoc(doc, problem); continue; }
            if (await this.transition(null, doc, 'ACTIVE', { activatedAt: now, lastValidatedAt: now }, 'ACTIVATED', null, null)) {
                n++;
                await this.afterStart({ ...doc, status: 'ACTIVE', version: doc.version + 1 }, null);
            }
        }
        return n;
    }

    /** SCHEDULED / ACTIVE / SUSPENDED whose end has passed: EXPIRED (authorization already stopped at endAt). */
    static async expireDue(now = new Date(), limit = 200): Promise<number> {
        const due: any[] = await OrgDelegation.find({ status: { $in: ['SCHEDULED', 'ACTIVE', 'SUSPENDED'] }, endAt: { $lte: now } }).sort({ endAt: 1 }).limit(limit).lean();
        let n = 0;
        for (const doc of due) {
            if (await this.transition(null, doc, 'EXPIRED', { endedAt: doc.endAt }, 'EXPIRED', null, null)) {
                n++;
                await this.afterEnd(doc, 'EXPIRED', 'The delegation period ended', null);
            }
        }
        // Pending requests that can no longer start: expire them too (never approved by a deadline).
        const stale: any[] = await OrgDelegation.find({ status: 'PENDING_APPROVAL', endAt: { $lte: now } }).limit(limit).lean();
        for (const doc of stale) {
            if (await this.transition(null, doc, 'EXPIRED', { endedAt: now, statusReason: 'Not approved before its end date' }, 'EXPIRED', null, 'Not approved before its end date')) n++;
        }
        return n;
    }

    /** ACTIVE delegations validated again (oldest check first): invalid ones are SUSPENDED. */
    static async revalidateActive(now = new Date(), limit = 100): Promise<number> {
        const rows: any[] = await OrgDelegation.find({ status: 'ACTIVE', endAt: { $gt: now } }).sort({ lastValidatedAt: 1 }).limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            if (this.mode(String(doc.companyId)) === 'off') continue;
            const problem = await this.invalidReason(doc);
            if (problem) { if (await this.suspendDoc(doc, problem)) n++; continue; }
            await OrgDelegation.updateOne({ _id: doc._id }, { $set: { lastValidatedAt: now } }, { timestamps: false });
        }
        return n;
    }

    /** One "ending soon" notice per delegation (claimed flag). */
    static async notifyExpiring(now = new Date(), limit = 200): Promise<number> {
        const rows: any[] = await OrgDelegation.find({ status: 'ACTIVE', endAt: { $gt: now, $lte: new Date(now.getTime() + EXPIRING_SOON_MS) }, 'notified.expiring': { $ne: true } }).limit(limit).lean();
        let n = 0;
        for (const doc of rows) {
            const companyId = String(doc.companyId);
            if (this.mode(companyId) !== 'enforce') continue;
            if (!(await this.claim(doc, 'expiring'))) continue;
            const l = await this.labels(doc);
            if (publishOrgNotification('organization-delegation', {
                type: 'DELEGATION_EXPIRING', companyId, recipientUserIds: [String(doc.sourceUserId), String(doc.delegateUserId)], entityId: String(doc._id),
                entityType: 'ORG_DELEGATION', eventId: `delegation:${doc._id}:expiring:${new Date(doc.endAt).getTime()}`, metadata: { ...l, endAt: iso(doc.endAt) }, actionUrl: `/delegations/${doc._id}`,
            })) n++;
        }
        return n;
    }

    /** Why a delegation can no longer be in force (null: still valid). Permanent facts only. */
    static async invalidReason(doc: any): Promise<string | null> {
        const { issues } = await this.validate(String(doc.companyId), { ...this.inputOf(doc), startAt: new Date(Math.min(Date.now(), new Date(doc.startAt).getTime())).toISOString() }, { excludeId: String(doc._id) });
        const block = issues.find((i) => i.severity === 'BLOCKING' && !['DELEGATION_CONFLICT', 'CIRCULAR_DELEGATION', 'END_IN_PAST', 'TOO_LONG', 'LEAVE_NOT_ACTIVE', 'LEAVE_NOT_FOUND'].includes(i.code));
        return block ? block.message : null;
    }

    private static async suspendDoc(doc: any, reason: string): Promise<boolean> {
        const ok = await this.transition(null, doc, 'SUSPENDED', { statusReason: reason.slice(0, 500), lastValidatedAt: new Date() }, 'SUSPENDED', null, reason);
        if (ok) {
            const companyId = String(doc.companyId);
            notifyOrganizationAccessChanged(companyId, 'DELEGATION_SUSPENDED', [String(doc.delegateUserId)]);
            emitOrgEvent('company:delegations_updated', companyId, [String(doc.sourceUserId), String(doc.delegateUserId)], { delegationId: String(doc._id), status: 'SUSPENDED' });
        }
        return ok;
    }

    /** Admin suspension (with a reason). */
    static async suspend(actor: DelegationActor, id: string, version: number, reason: string) {
        if (!actor.isAdmin) throw fail(403, 'Only Company Admins can suspend delegations.', 'NOT_AUTHORIZED');
        const doc = await this.load(actor.companyId, id);
        if (!['ACTIVE', 'SCHEDULED'].includes(doc.status)) throw fail(409, 'Only scheduled or active delegations can be suspended.', 'NOT_SUSPENDABLE');
        if (doc.version !== version) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        const ok = await this.transition(null, doc, 'SUSPENDED', { statusReason: reason }, 'SUSPENDED', actor.userId, reason);
        if (!ok) throw fail(409, 'This delegation was changed by someone else. Reload it.', 'VERSION_CONFLICT');
        notifyOrganizationAccessChanged(actor.companyId, 'DELEGATION_SUSPENDED', [String(doc.delegateUserId)]);
        return { id, status: 'SUSPENDED' as const };
    }

    // ── Leave integration (ORG 8E) ──────────────────────────────────────────────

    /**
     * Called after a leave request changes (never grants anything):
     *   REJECTED / CANCELLED: linked delegations not yet started are cancelled; an active one is
     *     ended (early return); every change is recorded.
     *   RESUBMITTED (dates changed): linked delegations are flagged for review (never moved or
     *     extended automatically); a scheduled or pending one that no longer overlaps is cancelled.
     *   APPROVED: nothing (leave approval never approves a delegation).
     */
    static async onLeaveChanged(companyId: string, leaveId: string, change: 'REJECTED' | 'CANCELLED' | 'RESUBMITTED' | 'APPROVED'): Promise<number> {
        if (change === 'APPROVED' || !isObjectId(leaveId) || this.mode(companyId) === 'off') return 0;
        const linked: any[] = await OrgDelegation.find({ companyId: toOid(companyId), leaveRequestId: toOid(leaveId), status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE'] } }).lean();
        if (!linked.length) return 0;
        const leave: any = await LeaveRequest.findOne({ _id: toOid(leaveId), companyId: toOid(companyId) }).select('status startDate endDate').lean();
        let n = 0;
        for (const doc of linked) {
            if (change === 'REJECTED' || change === 'CANCELLED') {
                const reason = change === 'REJECTED' ? 'The related leave request was rejected.' : 'The related leave was cancelled (early return).';
                const to: DelegationStatus = doc.status === 'ACTIVE' ? 'REVOKED' : 'CANCELLED';
                if (await this.transition(null, doc, to, { endedAt: new Date(), statusReason: reason, ...(to === 'REVOKED' ? { revokedAt: new Date() } : {}) }, to === 'REVOKED' ? 'REVOKED' : 'CANCELLED', null, reason, { leaveId, leaveChange: change })) {
                    n++;
                    if (doc.approvalRequestId) {
                        const { ApprovalRequestService } = await import('../approvals/approval-request.service.js');
                        await ApprovalRequestService.cancelLinked(companyId, String(doc.approvalRequestId), reason).catch(() => undefined);
                    }
                    await this.afterEnd(doc, to, reason, null);
                }
                continue;
            }
            if (!leave) continue;
            const flagged = { at: new Date(), startDate: leave.startDate, endDate: leave.endDate, status: leave.status };
            const res = await OrgDelegation.updateOne({ _id: doc._id, version: doc.version }, { $set: { leaveChanged: flagged }, $inc: { version: 1 } });
            if (res.modifiedCount !== 1) continue;
            await this.event(null, companyId, doc._id, 'LEAVE_CHANGED', doc.status, doc.status, null, 'The leave dates changed: review this delegation.', { leaveId, startDate: leave.startDate, endDate: leave.endDate });
            n++;
            const tz = doc.timezone || (await TimezoneUtils.getCompanyTimezone(companyId));
            const leaveStart = TimezoneUtils.constructDateTimeInTimezone(leave.startDate, '00:00', tz).getTime();
            const leaveEnd = TimezoneUtils.constructDateTimeInTimezone(TimezoneUtils.addDaysToDateString(leave.endDate, 1), '00:00', tz).getTime();
            const overlaps = new Date(doc.startAt).getTime() < leaveEnd && new Date(doc.endAt).getTime() > leaveStart;
            if (!overlaps && ['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED'].includes(doc.status)) {
                const fresh: any = await OrgDelegation.findById(doc._id).lean();
                if (fresh && await this.transition(null, fresh, 'CANCELLED', { endedAt: new Date(), statusReason: 'The leave dates moved outside this delegation.' }, 'CANCELLED', null, 'The leave dates moved outside this delegation.')) {
                    await this.afterEnd(fresh, 'CANCELLED', 'The leave dates moved outside this delegation.', null);
                }
            }
            emitOrgEvent('company:delegations_updated', companyId, [String(doc.sourceUserId), String(doc.delegateUserId)], { delegationId: String(doc._id), status: doc.status });
        }
        return n;
    }

    /** ORG 8E: the caller's leadership positions that could be covered while they are away. */
    static async coverageSuggestion(companyId: string, userId: string): Promise<CoverageSuggestion> {
        if (this.mode(companyId) === 'off') return { eligible: false, positions: [], note: 'Temporary delegation is not available for your organization yet.' };
        const member = await OrgPermissionEngine.member(companyId, userId);
        if (!member || member.status !== 'ACTIVE' || member.memberType === 'CLIENT') return { eligible: false, positions: [], note: '' };
        const company = toOid(companyId);
        const [tree, leading, teams, operatorRecords] = await Promise.all([
            departmentTree(companyId),
            DepartmentMembership.find({ companyId: company, companyMemberId: toOid(member.companyMemberId), status: 'ACTIVE', organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] } }).select('departmentId organizationalPosition').lean(),
            Team.find({ companyId: company, leadId: toOid(userId), isArchived: { $ne: true }, isActive: { $ne: false } }).select('name').lean(),
            TeamMembership.find({ companyId: company, companyMemberId: toOid(member.companyMemberId), status: 'ACTIVE', position: 'TEAM_OPERATOR' }).select('teamId').lean(),
        ]);
        const opTeams: any[] = (operatorRecords as any[]).length ? await Team.find({ _id: { $in: (operatorRecords as any[]).map((r) => r.teamId) }, companyId: company, isArchived: { $ne: true }, isActive: { $ne: false } }).select('name').lean() : [];
        const positions: CoverageSuggestion['positions'] = [
            ...(leading as any[]).filter((m) => tree.get(String(m.departmentId))?.status === 'ACTIVE').map((m) => ({
                type: (m.organizationalPosition === 'HEAD' ? 'ACTING_DEPARTMENT_HEAD' : 'ACTING_ASSISTANT_HEAD') as DelegationType,
                unit: { id: String(m.departmentId), name: tree.get(String(m.departmentId))?.name ?? 'Department', kind: 'DEPARTMENT' as const, status: 'ACTIVE' },
                position: String(m.organizationalPosition),
            })),
            ...(teams as any[]).map((t) => ({ type: 'ACTING_TEAM_LEAD' as DelegationType, unit: { id: String(t._id), name: t.name, kind: 'TEAM' as const, status: 'ACTIVE' }, position: 'TEAM_LEAD' })),
            ...opTeams.map((t) => ({ type: 'ACTING_TEAM_OPERATOR' as DelegationType, unit: { id: String(t._id), name: t.name, kind: 'TEAM' as const, status: 'ACTIVE' }, position: 'TEAM_OPERATOR' })),
        ];
        return {
            eligible: positions.length > 0, positions,
            note: positions.length ? 'You can propose temporary coverage while you are away. It needs approval and never starts with the leave approval alone.' : '',
        };
    }

    // ── Reads ──────────────────────────────────────────────────────────────────

    private static async views(companyId: string, docs: any[]): Promise<DelegationView[]> {
        if (!docs.length) return [];
        const now = Date.now();
        const [people, tree, teams, actors] = await Promise.all([
            peopleOf(companyId, { memberIds: docs.flatMap((d) => [d.sourceCompanyMemberId, d.delegateCompanyMemberId]) }),
            departmentTree(companyId),
            Team.find({ companyId: toOid(companyId), _id: { $in: docs.filter((d) => d.teamId).map((d) => d.teamId) } }).select('name isActive isArchived').lean(),
            userNames(docs.flatMap((d) => [d.createdBy, d.approvedBy, d.revokedBy]).filter(Boolean).map(String)),
        ]);
        const teamById = new Map((teams as any[]).map((t) => [String(t._id), t]));
        const actor = (id: unknown) => (id ? { id: String(id), name: actors.get(String(id)) ?? null } : null);
        return docs.map((d): DelegationView => {
            const dept = d.departmentId ? tree.get(String(d.departmentId)) : null;
            const team = d.teamId ? teamById.get(String(d.teamId)) : null;
            const inForce = (IN_FORCE_STATUSES as readonly string[]).includes(d.status) && new Date(d.startAt).getTime() <= now && new Date(d.endAt).getTime() > now;
            return {
                id: String(d._id), type: d.type, typeLabel: POSITION_OF_TYPE[d.type as DelegationType].label, status: d.status, inForce,
                source: lite(people.byMember.get(String(d.sourceCompanyMemberId)), String(d.sourceCompanyMemberId)),
                delegate: lite(people.byMember.get(String(d.delegateCompanyMemberId)), String(d.delegateCompanyMemberId)),
                department: dept ? { id: dept.id, name: dept.name, kind: 'DEPARTMENT', status: dept.status } : null,
                team: team ? { id: String(team._id), name: team.name, kind: 'TEAM', status: team.isArchived ? 'ARCHIVED' : team.isActive === false ? 'INACTIVE' : 'ACTIVE' } as UnitLite : null,
                permissions: d.permissions ?? [], resourceScope: d.resourceScope, startAt: iso(d.startAt)!, endAt: iso(d.endAt)!, timezone: d.timezone ?? 'UTC',
                reason: d.reason ?? null, leaveRequestId: d.leaveRequestId ? String(d.leaveRequestId) : null, approvalRequestId: d.approvalRequestId ? String(d.approvalRequestId) : null,
                createdBy: actor(d.createdBy) ?? { id: null, name: null }, approvedBy: actor(d.approvedBy), revokedBy: actor(d.revokedBy),
                statusReason: d.statusReason ?? null,
                leaveChanged: d.leaveChanged ? { at: iso(d.leaveChanged.at)!, startDate: d.leaveChanged.startDate, endDate: d.leaveChanged.endDate, status: d.leaveChanged.status } : null,
                remainingSeconds: inForce ? Math.max(0, Math.floor((new Date(d.endAt).getTime() - now) / 1000)) : null,
                version: d.version ?? 0, createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
            };
        });
    }

    static async get(actor: DelegationActor, id: string): Promise<DelegationView> {
        const doc = await this.load(actor.companyId, id);
        if (!actor.isAdmin && !this.involves(doc, actor.userId)) throw fail(404, 'Delegation not found.', 'DELEGATION_NOT_FOUND');
        return (await this.views(actor.companyId, [doc]))[0];
    }

    /** Company Admin list: filters, search (person names), pagination (newest start first). */
    static async list(companyId: string, q: { status?: string; type?: string; departmentId?: string; teamId?: string; companyMemberId?: string; search?: string; expiringSoon?: boolean; page?: number; limit?: number }) {
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 100);
        const filter: Record<string, unknown> = { companyId: toOid(companyId) };
        if (q.status) filter.status = q.status;
        if (q.type) filter.type = q.type;
        if (q.departmentId && isObjectId(q.departmentId)) filter.departmentId = toOid(q.departmentId);
        if (q.teamId && isObjectId(q.teamId)) filter.teamId = toOid(q.teamId);
        if (q.companyMemberId && isObjectId(q.companyMemberId)) filter.$or = [{ sourceCompanyMemberId: toOid(q.companyMemberId) }, { delegateCompanyMemberId: toOid(q.companyMemberId) }];
        if (q.expiringSoon) { const now = new Date(); filter.status = 'ACTIVE'; filter.endAt = { $gt: now, $lte: new Date(now.getTime() + EXPIRING_SOON_MS) }; }
        if (q.search?.trim()) {
            const { buildSearchRegex } = await import('../../../utils/regex.js');
            const { User } = await import('../../users/user.model.js');
            const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
            const users = await User.find({ name: buildSearchRegex(q.search.trim()) }).select('_id').limit(200).lean();
            const members = await CompanyMember.find({ companyId: toOid(companyId), userId: { $in: (users as any[]).map((u) => u._id) } }).select('_id').lean();
            const ids = (members as any[]).map((m) => m._id);
            const searchOr = [{ sourceCompanyMemberId: { $in: ids } }, { delegateCompanyMemberId: { $in: ids } }];
            filter.$and = [...(filter.$or ? [{ $or: filter.$or }] : []), { $or: searchOr }];
            delete filter.$or;
        }
        const [docs, total] = await Promise.all([
            OrgDelegation.find(filter).sort({ startAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgDelegation.countDocuments(filter),
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items: await this.views(companyId, docs as any[]), pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages } };
    }

    /** Dashboard counts (one aggregation). */
    static async dashboard(companyId: string): Promise<DelegationDashboard> {
        const now = new Date();
        const soon = new Date(now.getTime() + EXPIRING_SOON_MS);
        const [row] = await OrgDelegation.aggregate([
            { $match: { companyId: toOid(companyId) } },
            {
                $group: {
                    _id: null,
                    active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $gt: ['$endAt', now] }] }, 1, 0] } },
                    scheduled: { $sum: { $cond: [{ $eq: ['$status', 'SCHEDULED'] }, 1, 0] } },
                    pendingApproval: { $sum: { $cond: [{ $eq: ['$status', 'PENDING_APPROVAL'] }, 1, 0] } },
                    expiringSoon: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $gt: ['$endAt', now] }, { $lte: ['$endAt', soon] }] }, 1, 0] } },
                    expired: { $sum: { $cond: [{ $eq: ['$status', 'EXPIRED'] }, 1, 0] } },
                    revoked: { $sum: { $cond: [{ $eq: ['$status', 'REVOKED'] }, 1, 0] } },
                    suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
                    draft: { $sum: { $cond: [{ $eq: ['$status', 'DRAFT'] }, 1, 0] } },
                },
            },
        ]);
        const mode = this.mode(companyId);
        return {
            counts: { active: row?.active ?? 0, scheduled: row?.scheduled ?? 0, pendingApproval: row?.pendingApproval ?? 0, expiringSoon: row?.expiringSoon ?? 0, expired: row?.expired ?? 0, revoked: row?.revoked ?? 0, suspended: row?.suspended ?? 0, draft: row?.draft ?? 0 },
            rolloutMode: mode, enforced: mode === 'enforce' && OrgPermissionEngine.mode(companyId) === 'enforce',
        };
    }

    /** ORG 8F employee view: delegated to me / by me (current and previous, paginated). */
    static async mine(companyId: string, userId: string, q: { direction?: 'TO_ME' | 'BY_ME'; current?: boolean; page?: number; limit?: number }) {
        const member = await OrgPermissionEngine.member(companyId, userId);
        if (!member) throw fail(404, 'Your membership in this organization was not found.', 'MEMBER_NOT_FOUND');
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 50);
        const me = toOid(member.companyMemberId);
        const filter: Record<string, unknown> = { companyId: toOid(companyId), status: { $ne: 'DRAFT' } };
        if (q.direction === 'BY_ME') filter.sourceCompanyMemberId = me;
        else if (q.direction === 'TO_ME') filter.delegateCompanyMemberId = me;
        else filter.$or = [{ sourceCompanyMemberId: me }, { delegateCompanyMemberId: me }];
        if (q.current === true) Object.assign(filter, { status: { $in: ['PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'SUSPENDED'] }, endAt: { $gt: new Date() } });
        if (q.current === false) filter.status = { $in: ['EXPIRED', 'REVOKED', 'CANCELLED', 'REJECTED'] };
        const [docs, total] = await Promise.all([
            OrgDelegation.find(filter).sort({ startAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgDelegation.countDocuments(filter),
        ]);
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items: await this.views(companyId, docs as any[]), pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages }, companyMemberId: member.companyMemberId };
    }

    /** ORG 8C (11): acting responsibilities in force for a unit (leadership screens show them beside permanent leaders). */
    static async actingFor(companyId: string, unit: { departmentId?: string; teamId?: string; companyMemberId?: string }) {
        const now = new Date();
        const filter: Record<string, unknown> = { companyId: toOid(companyId), status: { $in: IN_FORCE_STATUSES }, startAt: { $lte: now }, endAt: { $gt: now } };
        if (unit.departmentId && isObjectId(unit.departmentId)) filter.departmentId = toOid(unit.departmentId);
        if (unit.teamId && isObjectId(unit.teamId)) filter.teamId = toOid(unit.teamId);
        if (unit.companyMemberId && isObjectId(unit.companyMemberId)) filter.$or = [{ sourceCompanyMemberId: toOid(unit.companyMemberId) }, { delegateCompanyMemberId: toOid(unit.companyMemberId) }];
        const docs = await OrgDelegation.find(filter).sort({ endAt: 1 }).limit(50).lean();
        return this.views(companyId, docs as any[]);
    }

    static async history(actor: DelegationActor, id: string, q: { page?: number; limit?: number }) {
        const doc = await this.load(actor.companyId, id);
        if (!actor.isAdmin && !this.involves(doc, actor.userId)) throw fail(404, 'Delegation not found.', 'DELEGATION_NOT_FOUND');
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 20)), 100);
        const filter = { companyId: toOid(actor.companyId), delegationId: doc._id };
        const [rows, total] = await Promise.all([
            OrgDelegationEvent.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgDelegationEvent.countDocuments(filter),
        ]);
        const names = await userNames((rows as any[]).map((r) => (r.actorId ? String(r.actorId) : null)));
        const items = (rows as any[]).map((r): DelegationEventView => ({
            id: String(r._id), action: r.action, fromStatus: r.fromStatus ?? null, toStatus: r.toStatus ?? null,
            actor: r.actorId ? { id: String(r.actorId), name: names.get(String(r.actorId)) ?? null } : null,
            reason: r.reason ?? null, details: r.details ?? null, createdAt: iso(r.createdAt),
        }));
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items, pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages } };
    }

    /**
     * Eligible delegates for a unit (wizard step 2): active employees of the department (and below)
     * or of the team, never clients, never the source. Server-side search and pagination.
     */
    static async eligibleDelegates(companyId: string, q: { type: DelegationType; departmentId?: string; teamId?: string; sourceCompanyMemberId?: string; search?: string; page?: number }) {
        const company = toOid(companyId);
        let departmentId = q.departmentId && isObjectId(q.departmentId) ? q.departmentId : null;
        let teamUserIds: string[] = [];
        if (q.teamId && isObjectId(q.teamId)) {
            const team: any = await Team.findOne({ _id: toOid(q.teamId), companyId: company }).select('leadId memberIds organizationDepartmentId').lean();
            if (!team) return { items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1, hasNextPage: false } };
            teamUserIds = [...(team.memberIds ?? []).map(String), ...(team.leadId ? [String(team.leadId)] : [])];
            departmentId = departmentId ?? (team.organizationDepartmentId ? String(team.organizationDepartmentId) : null);
        }
        const tree = await departmentTree(companyId);
        const deptIds = departmentId ? [...tree.values()].filter((d) => (departmentChain(d.id, tree as any, true) ?? []).includes(departmentId!)).map((d) => toOid(d.id)) : [];
        const inDepartments: Types.ObjectId[] = deptIds.length ? (await DepartmentMembership.distinct('companyMemberId', { companyId: company, departmentId: { $in: deptIds }, status: 'ACTIVE' })) as Types.ObjectId[] : [];
        const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
        const inTeam: any[] = teamUserIds.length ? await CompanyMember.find({ companyId: company, userId: { $in: teamUserIds.map(toOid) } }).select('_id').lean() : [];
        const pool = new Set([...inDepartments.map(String), ...inTeam.map((m) => String(m._id))]);
        if (q.sourceCompanyMemberId) pool.delete(q.sourceCompanyMemberId);
        const page = Math.max(1, Math.trunc(q.page ?? 1));
        if (!pool.size) return { items: [], pagination: { page, limit: 20, total: 0, totalPages: 1, hasNextPage: false } };
        return this.peopleIn(companyId, [...pool], q.search, page);
    }

    private static async peopleIn(companyId: string, memberIds: string[], search: string | undefined, page: number) {
        const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
        const { User } = await import('../../users/user.model.js');
        const { buildSearchRegex } = await import('../../../utils/regex.js');
        const limit = 20;
        const userMatch: Record<string, unknown> = { accountStatus: { $ne: 'DELETED' } };
        if (search?.trim()) userMatch.name = buildSearchRegex(search.trim());
        const [result] = await (CompanyMember as any).aggregate([
            { $match: { companyId: toOid(companyId), _id: { $in: memberIds.map(toOid) }, status: 'ACTIVE', memberType: { $ne: 'CLIENT' } } },
            { $lookup: { from: User.collection.collectionName, let: { uid: '$userId' }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$uid'] } } }, { $match: userMatch }, { $project: { name: 1, avatar: 1 } }], as: 'user' } },
            { $unwind: '$user' },
            { $sort: { 'user.name': 1, _id: 1 } },
            { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: 'n' }] } },
        ]).collation({ locale: 'en', strength: 2 });
        const total = result?.total?.[0]?.n ?? 0;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return {
            items: (result?.items ?? []).map((m: any) => ({ companyMemberId: String(m._id), userId: String(m.userId), name: m.user?.name ?? null, avatar: m.user?.avatar ?? null })),
            pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages },
        };
    }
}

export default DelegationService;
