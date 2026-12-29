/**
 * ORG 9E: who may decide a stage, resolved when the stage starts and checked AGAIN when someone
 * decides (a person who lost the position, left, was suspended or whose delegation ended cannot
 * decide any more, whatever the stored list says).
 *
 *   COMPANY_ADMIN                 every Company Admin
 *   SOURCE_DEPARTMENT_HEAD        the HEAD of the source department, or an acting head (an
 *   DESTINATION_DEPARTMENT_HEAD   ACTING_DEPARTMENT_HEAD delegation in force), same for destination
 *   TEAM_LEAD                     the lead of the source / destination team, or an acting lead
 *   EXPLICIT_EMPLOYEE             the named active employee
 *   DELEGATED_APPROVER            people holding ORG_APPROVE_REQUESTS through a SELECTED_PERMISSIONS
 *                                 delegation in force for one of the request's units
 *
 * Position approvers (heads, leads, acting ones): while organization permissions are ENFORCED they
 * must also hold ORG_APPROVE_REQUESTS at the unit (a published policy can take approval away from
 * a position). Never eligible: the requester, the people the request changes, clients, inactive or
 * suspended members, and (separateApprovers) anyone who already decided another stage.
 *
 * Nobody eligible: the stage falls back to Company Admins (fallback: true). No Company Admin left
 * either: the request goes to NEEDS_REVIEW. Nothing is ever approved automatically.
 */
import { Types } from 'mongoose';
import { Team } from '../../teams/team.model';
import { peopleOf, userNames } from '../../teams/organization/team-organization.queries';
import { DeletionLogService } from '../../deletion-log/deletion-log.service';
import { DepartmentMembership } from '../department-membership.model';
import { OrgDelegation } from '../delegations/delegation.model';
import { IN_FORCE_STATUSES } from '../delegations/delegation.types';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import type { ApproverRule, ResolvedApprover } from './approval.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const APPROVE = 'ORG_APPROVE_REQUESTS';

export interface RequestScope {
    companyId: string;
    requesterUserId: string;
    subjectUserIds: string[];
    units: {
        departmentIds: string[]; teamIds: string[];
        sourceDepartmentId: string | null; destinationDepartmentId: string | null;
        sourceTeamId: string | null; destinationTeamId: string | null;
    };
}

/** Units of a stored request (ObjectIds → strings). */
export function scopeOf(doc: any): RequestScope {
    const s = (v: unknown) => (v ? String(v) : null);
    return {
        companyId: String(doc.companyId),
        requesterUserId: String(doc.requesterUserId),
        subjectUserIds: (doc.subjectUserIds ?? []).map(String),
        units: {
            departmentIds: (doc.units?.departmentIds ?? []).map(String), teamIds: (doc.units?.teamIds ?? []).map(String),
            sourceDepartmentId: s(doc.units?.sourceDepartmentId), destinationDepartmentId: s(doc.units?.destinationDepartmentId),
            sourceTeamId: s(doc.units?.sourceTeamId), destinationTeamId: s(doc.units?.destinationTeamId),
        },
    };
}

interface Candidate { userId: string; companyMemberId: string | null; ruleType: ResolvedApprover['ruleType']; actingFor: { userId: string; delegationId: string } | null; unit: { departmentId: string | null; teamId: string | null } | null }

export class ApprovalApprovers {
    /** Department heads (permanent) of some departments: departmentId → userIds. One query each. */
    private static async headsOf(companyId: string, departmentIds: string[]): Promise<Map<string, Array<{ userId: string; companyMemberId: string }>>> {
        const out = new Map<string, Array<{ userId: string; companyMemberId: string }>>();
        if (!departmentIds.length) return out;
        const rows: any[] = await DepartmentMembership.find({ companyId: toOid(companyId), departmentId: { $in: departmentIds.map(toOid) }, status: 'ACTIVE', organizationalPosition: 'HEAD' })
            .select('departmentId companyMemberId').lean();
        const people = await peopleOf(companyId, { memberIds: rows.map((r) => r.companyMemberId) });
        for (const r of rows) {
            const p = people.byMember.get(String(r.companyMemberId));
            if (!p) continue;
            const list = out.get(String(r.departmentId)) ?? [];
            list.push({ userId: p.userId, companyMemberId: p.companyMemberId });
            out.set(String(r.departmentId), list);
        }
        return out;
    }

    /** Acting delegations in force for some units (one query). */
    private static async actingIn(companyId: string, units: { departmentIds: string[]; teamIds: string[] }) {
        if (!units.departmentIds.length && !units.teamIds.length) return [] as any[];
        const now = new Date();
        const or: Record<string, unknown>[] = [];
        if (units.departmentIds.length) or.push({ departmentId: { $in: units.departmentIds.map(toOid) } });
        if (units.teamIds.length) or.push({ teamId: { $in: units.teamIds.map(toOid) } });
        return OrgDelegation.find({ companyId: toOid(companyId), status: { $in: IN_FORCE_STATUSES }, startAt: { $lte: now }, endAt: { $gt: now }, $or: or })
            .select('type departmentId teamId permissions sourceUserId delegateUserId delegateCompanyMemberId').limit(200).lean();
    }

    /** Candidates of a stage's rules (before eligibility). */
    private static async candidates(scope: RequestScope, rules: ApproverRule[]): Promise<Candidate[]> {
        const { companyId, units } = scope;
        const deptFor = (t: ApproverRule['type']) => (t === 'SOURCE_DEPARTMENT_HEAD' ? units.sourceDepartmentId ?? units.departmentIds[0] ?? null : units.destinationDepartmentId ?? units.departmentIds[units.departmentIds.length - 1] ?? null);
        const wantDepts = [...new Set(rules.filter((r) => r.type === 'SOURCE_DEPARTMENT_HEAD' || r.type === 'DESTINATION_DEPARTMENT_HEAD').map((r) => deptFor(r.type)).filter(Boolean) as string[])];
        const leadTeams = rules.some((r) => r.type === 'TEAM_LEAD') ? [...new Set([units.sourceTeamId, units.destinationTeamId, ...units.teamIds].filter(Boolean) as string[])] : [];
        const needsDelegations = wantDepts.length || leadTeams.length || rules.some((r) => r.type === 'DELEGATED_APPROVER');
        const [heads, teams, delegations, admins] = await Promise.all([
            this.headsOf(companyId, wantDepts),
            leadTeams.length ? Team.find({ companyId: toOid(companyId), _id: { $in: leadTeams.map(toOid) }, isArchived: { $ne: true } }).select('leadId').lean() : Promise.resolve([] as any[]),
            needsDelegations ? this.actingIn(companyId, { departmentIds: [...new Set([...wantDepts, ...units.departmentIds])], teamIds: [...new Set([...leadTeams, ...units.teamIds])] }) : Promise.resolve([] as any[]),
            rules.some((r) => r.type === 'COMPANY_ADMIN') ? DeletionLogService.companyAdminIds(companyId) : Promise.resolve([] as string[]),
        ]);
        const out: Candidate[] = [];
        for (const rule of rules) {
            switch (rule.type) {
                case 'COMPANY_ADMIN':
                    for (const id of admins) out.push({ userId: id, companyMemberId: null, ruleType: rule.type, actingFor: null, unit: null });
                    break;
                case 'SOURCE_DEPARTMENT_HEAD':
                case 'DESTINATION_DEPARTMENT_HEAD': {
                    const dept = deptFor(rule.type);
                    if (!dept) break;
                    for (const h of heads.get(dept) ?? []) out.push({ userId: h.userId, companyMemberId: h.companyMemberId, ruleType: rule.type, actingFor: null, unit: { departmentId: dept, teamId: null } });
                    for (const d of delegations as any[]) {
                        if (d.type === 'ACTING_DEPARTMENT_HEAD' && String(d.departmentId) === dept) {
                            out.push({ userId: String(d.delegateUserId), companyMemberId: String(d.delegateCompanyMemberId), ruleType: rule.type, actingFor: { userId: String(d.sourceUserId), delegationId: String(d._id) }, unit: { departmentId: dept, teamId: null } });
                        }
                    }
                    break;
                }
                case 'TEAM_LEAD':
                    for (const t of teams as any[]) if (t.leadId) out.push({ userId: String(t.leadId), companyMemberId: null, ruleType: rule.type, actingFor: null, unit: { departmentId: null, teamId: String(t._id) } });
                    for (const d of delegations as any[]) {
                        if (d.type === 'ACTING_TEAM_LEAD' && d.teamId && leadTeams.includes(String(d.teamId))) {
                            out.push({ userId: String(d.delegateUserId), companyMemberId: String(d.delegateCompanyMemberId), ruleType: rule.type, actingFor: { userId: String(d.sourceUserId), delegationId: String(d._id) }, unit: { departmentId: null, teamId: String(d.teamId) } });
                        }
                    }
                    break;
                case 'EXPLICIT_EMPLOYEE':
                    if (rule.companyMemberId) out.push({ userId: '', companyMemberId: String(rule.companyMemberId), ruleType: rule.type, actingFor: null, unit: null });
                    break;
                case 'DELEGATED_APPROVER':
                    for (const d of delegations as any[]) {
                        if (d.type === 'SELECTED_PERMISSIONS' && (d.permissions ?? []).includes(APPROVE)) {
                            out.push({ userId: String(d.delegateUserId), companyMemberId: String(d.delegateCompanyMemberId), ruleType: rule.type, actingFor: { userId: String(d.sourceUserId), delegationId: String(d._id) }, unit: { departmentId: d.departmentId ? String(d.departmentId) : null, teamId: d.teamId ? String(d.teamId) : null } });
                        }
                    }
                    break;
            }
        }
        return out;
    }

    /**
     * Eligible approvers of a stage now (deduplicated; a permanent holder wins over an acting one).
     * `alreadyDecided`: people who decided another stage (excluded when separateApprovers).
     */
    static async resolve(scope: RequestScope, rules: ApproverRule[], alreadyDecided: Set<string> = new Set()): Promise<ResolvedApprover[]> {
        const candidates = await this.candidates(scope, rules);
        if (!candidates.length) return [];
        const people = await peopleOf(scope.companyId, { userIds: candidates.map((c) => c.userId).filter(Boolean), memberIds: candidates.map((c) => c.companyMemberId).filter(Boolean) });
        const excluded = new Set([scope.requesterUserId, ...scope.subjectUserIds, ...alreadyDecided]);
        const enforced = OrgPermissionEngine.mode(scope.companyId) === 'enforce';
        const out = new Map<string, ResolvedApprover>();
        for (const c of candidates) {
            const person = c.companyMemberId ? people.byMember.get(c.companyMemberId) : people.byUser.get(c.userId);
            if (!person || person.status !== 'ACTIVE' || person.memberType === 'CLIENT' || person.issue) continue;
            if (excluded.has(person.userId)) continue;
            // Nobody approves on behalf of the requester or of a person the request changes.
            if (c.actingFor && excluded.has(c.actingFor.userId)) continue;
            if (enforced && c.unit && c.ruleType !== 'EXPLICIT_EMPLOYEE' && c.ruleType !== 'COMPANY_ADMIN') {
                if (!(await OrgPermissionEngine.holdsCapabilityAt(scope.companyId, person.userId, APPROVE, c.unit))) continue;
            }
            const existing = out.get(person.userId);
            if (existing && !existing.actingFor) continue;
            out.set(person.userId, {
                userId: person.userId, companyMemberId: person.companyMemberId, name: person.name, ruleType: c.ruleType,
                actingFor: c.actingFor ? { userId: c.actingFor.userId, name: null, delegationId: c.actingFor.delegationId } : null, fallback: false,
            });
        }
        const list = [...out.values()];
        const acting = list.filter((a) => a.actingFor);
        if (acting.length) {
            const names = await userNames(acting.map((a) => a.actingFor!.userId));
            for (const a of acting) a.actingFor!.name = names.get(a.actingFor!.userId) ?? null;
        }
        return list.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
    }

    /** Company Admins who may take over (never the requester or the people changed). */
    static async fallback(scope: RequestScope, alreadyDecided: Set<string> = new Set()): Promise<ResolvedApprover[]> {
        const ids = await DeletionLogService.companyAdminIds(scope.companyId);
        const excluded = new Set([scope.requesterUserId, ...scope.subjectUserIds, ...alreadyDecided]);
        const eligible = ids.filter((id) => !excluded.has(id));
        if (!eligible.length) return [];
        const people = await peopleOf(scope.companyId, { userIds: eligible });
        return eligible.map((id) => people.byUser.get(id)).filter((p): p is NonNullable<typeof p> => !!p && p.status === 'ACTIVE' && !p.issue)
            .map((p) => ({ userId: p.userId, companyMemberId: p.companyMemberId, name: p.name, ruleType: 'COMPANY_ADMIN' as const, actingFor: null, fallback: true }));
    }

    /**
     * Whether `userId` may decide the stage right now: re-resolved (positions, delegations,
     * statuses), or a fallback Company Admin who still is one.
     */
    static async eligibleNow(scope: RequestScope, stage: any, userId: string, alreadyDecided: Set<string>): Promise<ResolvedApprover | null> {
        const rules: ApproverRule[] = (stage.rules ?? []).map((r: any) => ({ type: r.type, companyMemberId: r.companyMemberId ? String(r.companyMemberId) : null }));
        const current = await this.resolve(scope, rules, alreadyDecided);
        const found = current.find((a) => a.userId === userId);
        if (found) return found;
        // Added by escalation or reassignment: still an active employee, never the requester or a
        // person changed, and (for Company Admin fallback) still a Company Admin.
        const stored = (stage.approvers ?? []).find((a: any) => a.fallback && String(a.userId) === userId);
        if (!stored) return null;
        if (stored.ruleType === 'COMPANY_ADMIN') return (await this.fallback(scope, alreadyDecided)).find((a) => a.userId === userId) ?? null;
        if ([scope.requesterUserId, ...scope.subjectUserIds, ...alreadyDecided].includes(userId)) return null;
        const person = (await peopleOf(scope.companyId, { userIds: [userId] })).byUser.get(userId);
        if (!person || person.status !== 'ACTIVE' || person.memberType === 'CLIENT' || person.issue) return null;
        return { userId, companyMemberId: person.companyMemberId, name: person.name, ruleType: stored.ruleType, actingFor: null, fallback: true };
    }
}

export default ApprovalApprovers;
