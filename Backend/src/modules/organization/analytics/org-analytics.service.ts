/**
 * ORG 12C: organization analytics (read only, company-scoped, Company Admins).
 *
 * Every figure comes from a database aggregation or count over this company's records; nothing is
 * estimated. Query budget per request: a fixed number of aggregations (no query per department,
 * team or person). Loaded into memory only: the company's departments (id, name, parent, status)
 * and teams (id, name, department, lead, status), both needed to name units and roll counts up;
 * people lists are never loaded, only counted.
 *
 * Employees, memberships and positions are different numbers (see DEFINITIONS); an employee with
 * two departments is one employee and two memberships.
 */
import { Types } from 'mongoose';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { OrgTransfer } from '../transfers/org-transfer.model';
import { MembershipEvent } from '../memberships/membership-event.model';
import { OrgDelegation } from '../delegations/delegation.model';
import { OrgApprovalRequest } from '../approvals/approval.models';
import { OrgPermissionPolicy } from '../permissions/org-permission.models';
import { OPEN_STATUSES } from '../approvals/approval.types';
import { fail } from '../department-management.service';
import type { AnalyticsFilters, TrendBucket, TrendSeries } from './org-analytics.types';

const oid = (id: unknown) => new Types.ObjectId(String(id));
const DAY = 86_400_000;
const IN_FORCE = ['ACTIVE'];
const ACTING_TYPES = ['ACTING_DEPARTMENT_HEAD', 'ACTING_ASSISTANT_HEAD', 'ACTING_TEAM_LEAD', 'ACTING_TEAM_OPERATOR'];

export const DEFINITIONS = {
    employees: 'Distinct active employees of the company (clients excluded). One person counts once, whatever their memberships.',
    memberships: 'Department or team membership records. A person in two departments has two memberships.',
    positions: 'Leadership seats: department heads and assistant heads, team leads and operators.',
    vacancies: 'An active department without an effective head, or an active team without an effective lead. A head or lead whose employee record is not active does not count; an acting leader in force does.',
    trends: 'Counts of stored events per period. Before a series\u2019 availableSince date no history exists: those periods are not zero activity.',
    rejectionRate: 'Rejected requests divided by requests decided by approvers in the period (cancelled and expired requests excluded).',
};

interface DeptRow { id: string; name: string; parentId: string | null; status: string }
interface TeamRow { id: string; name: string; departmentId: string | null; leadUserId: string | null; status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED' }

export function bucketFor(from: Date, to: Date): TrendBucket {
    const days = (to.getTime() - from.getTime()) / DAY;
    return days <= 31 ? 'day' : days <= 184 ? 'week' : 'month';
}

/** The company's departments, with ancestors resolved safely (a corrupt parent link cannot loop). */
export async function loadDepartments(companyId: string): Promise<{ list: DeptRow[]; byId: Map<string, DeptRow>; children: Map<string, string[]>; depthOf: (id: string) => number; rootOf: (id: string) => string; descendants: (id: string) => string[] }> {
    const rows: any[] = await Department.find({ companyId: oid(companyId) }, 'name parentDepartmentId status', { lean: true });
    const list: DeptRow[] = rows.map((d) => ({ id: String(d._id), name: d.name, parentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null, status: d.status }));
    const byId = new Map(list.map((d) => [d.id, d]));
    const children = new Map<string, string[]>();
    for (const d of list) if (d.parentId && byId.has(d.parentId)) children.set(d.parentId, [...(children.get(d.parentId) ?? []), d.id]);
    const chain = (id: string): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        let cur: string | null = id;
        while (cur && byId.has(cur) && !seen.has(cur)) { seen.add(cur); out.push(cur); cur = byId.get(cur)!.parentId; }
        return out;
    };
    const descendants = (id: string): string[] => {
        const out: string[] = [];
        const seen = new Set<string>([id]);
        const stack = [id];
        while (stack.length) {
            const cur = stack.pop()!;
            out.push(cur);
            for (const c of children.get(cur) ?? []) if (!seen.has(c)) { seen.add(c); stack.push(c); }
        }
        return out;
    };
    return { list, byId, children, depthOf: (id) => chain(id).length - 1, rootOf: (id) => chain(id).at(-1) ?? id, descendants };
}

export async function loadTeams(companyId: string): Promise<TeamRow[]> {
    const rows: any[] = await Team.find({ companyId: oid(companyId) }, 'name organizationDepartmentId leadId isActive isArchived', { lean: true });
    return rows.map((t) => ({
        id: String(t._id), name: t.name, departmentId: t.organizationDepartmentId ? String(t.organizationDepartmentId) : null,
        leadUserId: t.leadId ? String(t.leadId) : null, status: t.isArchived ? 'ARCHIVED' : t.isActive === false ? 'INACTIVE' : 'ACTIVE',
    }));
}

const statusMatch = (status: AnalyticsFilters['status']) => (status === 'ALL' ? {} : { status });

export class OrganizationAnalyticsService {
    static async overview(companyId: string, filters: AnalyticsFilters, timezone: string) {
        const company = oid(companyId);
        const now = new Date();
        const depts = await loadDepartments(companyId);
        const teams = await loadTeams(companyId);
        const teamById = new Map(teams.map((t) => [t.id, t]));
        // A filter naming a unit that is not this company's is refused (never revealed, never silently ignored).
        if (filters.departmentId && !depts.byId.has(filters.departmentId)) throw fail(404, 'Department not found', 'DEPARTMENT_NOT_FOUND');
        if (filters.teamId && !teamById.has(filters.teamId)) throw fail(404, 'Team not found', 'TEAM_NOT_FOUND');

        // ── Filter scope ────────────────────────────────────────────────────────
        const deptScope: string[] | null = filters.departmentId
            ? (filters.includeSubdepartments ? depts.descendants(filters.departmentId) : [filters.departmentId])
            : null;
        const deptScopeSet = deptScope ? new Set(deptScope) : null;
        const scopedTeams = teams.filter((t) => (!filters.teamId || t.id === filters.teamId) && (!deptScopeSet || (t.departmentId && deptScopeSet.has(t.departmentId))));
        const scopedTeamIds = scopedTeams.map((t) => oid(t.id));
        const deptPositions = ['HEAD', 'ASSISTANT_HEAD', 'MEMBER'];
        const teamPositions = ['TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'];
        const deptPositionFilter = filters.position && deptPositions.includes(filters.position) ? { organizationalPosition: filters.position } : {};
        const teamPositionFilter = filters.position && teamPositions.includes(filters.position) ? { position: filters.position } : {};
        // A team filter narrows department figures to the team's people (one indexed query).
        let teamPeople: Types.ObjectId[] | null = null;
        if (filters.teamId) {
            const rows: any[] = await TeamMembership.find({ companyId: company, teamId: oid(filters.teamId), status: 'ACTIVE' }, 'companyMemberId', { lean: true });
            teamPeople = rows.map((r) => r.companyMemberId);
        }
        const membershipMatch: Record<string, unknown> = {
            companyId: company, ...statusMatch(filters.status), ...deptPositionFilter,
            ...(deptScope ? { departmentId: { $in: deptScope.map(oid) } } : {}),
            ...(teamPeople ? { companyMemberId: { $in: teamPeople } } : {}),
        };
        // Team-position filters do not apply to department memberships (and the reverse).
        const deptFiguresApply = !filters.position || deptPositions.includes(filters.position);
        const teamFiguresApply = !filters.position || teamPositions.includes(filters.position);

        const deptIdList = depts.list.map((d) => d.id);
        const rootList = depts.list.map((d) => depts.rootOf(d.id));

        const [
            employeeCounts, membershipByDept, rollupByRoot, distinctInScope, perEmployee, primaryCounts,
            teamPositionCounts, teamPeopleCounts, distinctInTeams, headRows, actingRows, delegationCounts,
            approvalCounts, approvalDecided, policyCounts, overrideCounts,
        ] = await Promise.all([
            // 1. employees of the company
            (CompanyMember as any).aggregate([
                { $match: { companyId: company } },
                { $group: { _id: { status: { $ifNull: ['$status', 'ACTIVE'] }, client: { $eq: ['$memberType', 'CLIENT'] } }, n: { $sum: 1 } } },
            ]),
            // 2. memberships per department, by flag and position
            deptFiguresApply ? (DepartmentMembership as any).aggregate([
                { $match: membershipMatch },
                { $group: {
                    _id: '$departmentId',
                    memberships: { $sum: 1 },
                    primary: { $sum: { $cond: [{ $and: [{ $eq: ['$isPrimary', true] }, { $eq: ['$status', 'ACTIVE'] }] }, 1, 0] } },
                    secondary: { $sum: { $cond: [{ $and: [{ $ne: ['$isPrimary', true] }, { $eq: ['$status', 'ACTIVE'] }] }, 1, 0] } },
                    active: { $sum: { $cond: [{ $eq: ['$status', 'ACTIVE'] }, 1, 0] } },
                    suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
                    heads: { $sum: { $cond: [{ $and: [{ $eq: ['$organizationalPosition', 'HEAD'] }, { $eq: ['$status', 'ACTIVE'] }] }, 1, 0] } },
                    assistants: { $sum: { $cond: [{ $and: [{ $eq: ['$organizationalPosition', 'ASSISTANT_HEAD'] }, { $eq: ['$status', 'ACTIVE'] }] }, 1, 0] } },
                    people: { $addToSet: '$companyMemberId' },
                } },
                { $project: { memberships: 1, primary: 1, secondary: 1, active: 1, suspended: 1, heads: 1, assistants: 1, employees: { $size: '$people' } } },
            ]) : [],
            // 3. distinct employees per top-level department (sub-departments rolled up)
            deptFiguresApply && deptIdList.length ? (DepartmentMembership as any).aggregate([
                { $match: membershipMatch },
                { $project: { companyMemberId: 1, root: { $arrayElemAt: [rootList, { $indexOfArray: [deptIdList, { $toString: '$departmentId' }] }] } } },
                { $group: { _id: { root: '$root', cm: '$companyMemberId' } } },
                { $group: { _id: '$_id.root', employees: { $sum: 1 } } },
            ]) : [],
            // 4. distinct employees in the filtered scope
            deptFiguresApply ? (DepartmentMembership as any).aggregate([
                { $match: membershipMatch }, { $group: { _id: '$companyMemberId' } }, { $count: 'n' },
            ]) : [],
            // 5. active departments per employee (0 counted from the employee total)
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE' } },
                { $group: { _id: '$companyMemberId', n: { $sum: 1 } } },
                { $group: { _id: { $min: ['$n', 3] }, employees: { $sum: 1 } } },
            ]),
            // 6. employees with an active membership but no active primary
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE' } },
                { $group: { _id: '$companyMemberId', primary: { $max: { $cond: [{ $eq: ['$isPrimary', true] }, 1, 0] } } } },
                { $group: { _id: '$primary', n: { $sum: 1 } } },
            ]),
            // 7. team positions per team
            teamFiguresApply && scopedTeamIds.length ? (TeamMembership as any).aggregate([
                { $match: { companyId: company, teamId: { $in: scopedTeamIds }, ...statusMatch(filters.status), ...teamPositionFilter } },
                { $group: { _id: { team: '$teamId', position: '$position' }, n: { $sum: 1 } } },
            ]) : [],
            // 8. people per team (legacy Team.memberIds plus the lead: what team access uses)
            scopedTeamIds.length ? (Team as any).aggregate([
                { $match: { companyId: company, _id: { $in: scopedTeamIds } } },
                { $project: { people: { $size: { $setUnion: [{ $ifNull: ['$memberIds', []] }, { $cond: [{ $ifNull: ['$leadId', false] }, ['$leadId'], []] }] } } } },
            ]) : [],
            // 9. distinct people across the scoped teams
            scopedTeamIds.length ? (Team as any).aggregate([
                { $match: { companyId: company, _id: { $in: scopedTeamIds }, isArchived: { $ne: true } } },
                { $project: { people: { $setUnion: [{ $ifNull: ['$memberIds', []] }, { $cond: [{ $ifNull: ['$leadId', false] }, ['$leadId'], []] }] } } },
                { $unwind: '$people' }, { $group: { _id: '$people' } }, { $count: 'n' },
            ]) : [],
            // 10. department heads with their employee status (vacancy needs an active employee)
            (DepartmentMembership as any).aggregate([
                { $match: { companyId: company, status: 'ACTIVE', organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] } } },
                { $lookup: { from: CompanyMember.collection.name, localField: 'companyMemberId', foreignField: '_id', as: 'cm', pipeline: [{ $project: { status: 1, companyId: 1 } }] } },
                { $project: { departmentId: 1, organizationalPosition: 1, active: { $and: [{ $eq: [{ $ifNull: [{ $first: '$cm.status' }, 'MISSING'] }, 'ACTIVE'] }, { $eq: [{ $first: '$cm.companyId' }, company] }] } } },
            ]),
            // 11. acting leaders in force
            OrgDelegation.find({ companyId: company, type: { $in: ACTING_TYPES as any }, status: { $in: IN_FORCE as any }, startAt: { $lte: now }, endAt: { $gt: now } }, 'type departmentId teamId', { lean: true }),
            // 12. delegations by status, expiring within 7 days
            (OrgDelegation as any).aggregate([
                { $match: { companyId: company } },
                { $group: {
                    _id: null,
                    active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $gt: ['$endAt', now] }] }, 1, 0] } },
                    scheduled: { $sum: { $cond: [{ $eq: ['$status', 'SCHEDULED'] }, 1, 0] } },
                    pendingApproval: { $sum: { $cond: [{ $eq: ['$status', 'PENDING_APPROVAL'] }, 1, 0] } },
                    suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
                    expiringSoon: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['ACTIVE', 'SCHEDULED']] }, { $gt: ['$endAt', now] }, { $lte: ['$endAt', new Date(now.getTime() + 7 * DAY)] }] }, 1, 0] } },
                } },
            ]),
            // 13. open / overdue / failed requests (now)
            (OrgApprovalRequest as any).aggregate([
                { $match: { companyId: company } },
                { $group: {
                    _id: null,
                    pending: { $sum: { $cond: [{ $in: ['$status', [...OPEN_STATUSES]] }, 1, 0] } },
                    overdue: { $sum: { $cond: [{ $and: [{ $in: ['$status', [...OPEN_STATUSES]] }, { $ne: ['$dueAt', null] }, { $lt: ['$dueAt', now] }] }, 1, 0] } },
                    executionFailed: { $sum: { $cond: [{ $eq: ['$status', 'EXECUTION_FAILED'] }, 1, 0] } },
                    needsReview: { $sum: { $cond: [{ $eq: ['$status', 'NEEDS_REVIEW'] }, 1, 0] } },
                } },
            ]),
            // 14. requests decided by approvers in the period
            (OrgApprovalRequest as any).aggregate([
                { $match: { companyId: company, decidedAt: { $gte: filters.from, $lte: filters.to }, status: { $nin: ['CANCELLED', 'EXPIRED'] } } },
                { $group: {
                    _id: null,
                    decided: { $sum: 1 },
                    rejected: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, 1, 0] } },
                    timed: { $sum: { $cond: [{ $ne: ['$submittedAt', null] }, 1, 0] } },
                    totalMs: { $sum: { $cond: [{ $ne: ['$submittedAt', null] }, { $subtract: ['$decidedAt', '$submittedAt'] }, 0] } },
                } },
            ]),
            // 15. permission policies by status and target
            (OrgPermissionPolicy as any).aggregate([
                { $match: { companyId: company, status: { $in: ['PUBLISHED', 'DRAFT'] } } },
                { $group: { _id: { status: '$status', target: '$targetType' }, n: { $sum: 1 } } },
            ]),
            // 16. individual overrides (PR 9 storage)
            (CompanyMember as any).aggregate([
                { $match: { companyId: company, $or: [{ 'grantedPermissions.0': { $exists: true } }, { 'revokedPermissions.0': { $exists: true } }] } },
                { $group: { _id: null, members: { $sum: 1 }, grants: { $sum: { $size: { $ifNull: ['$grantedPermissions', []] } } }, revokes: { $sum: { $size: { $ifNull: ['$revokedPermissions', []] } } } } },
            ]),
        ]);

        // ── Employees ───────────────────────────────────────────────────────────
        let activeEmployees = 0; let suspendedEmployees = 0; let clients = 0;
        for (const r of employeeCounts as any[]) {
            if (r._id.client) { if (r._id.status === 'ACTIVE') clients += r.n; continue; }
            if (r._id.status === 'ACTIVE') activeEmployees += r.n;
            else if (r._id.status === 'SUSPENDED') suspendedEmployees += r.n;
        }
        const buckets: Record<string, number> = { '1': 0, '2': 0, '3+': 0 };
        let withDepartment = 0;
        for (const r of perEmployee as any[]) { buckets[r._id >= 3 ? '3+' : String(r._id)] = r.employees; withDepartment += r.employees; }
        const withoutPrimary = (primaryCounts as any[]).find((r) => r._id === 0)?.n ?? 0;

        // ── Leadership and vacancies ───────────────────────────────────────────
        const effectiveHead = new Set<string>();
        let heads = 0; let assistants = 0; let inactiveLeaders = 0;
        for (const h of headRows as any[]) {
            if (h.organizationalPosition === 'HEAD') { heads++; if (h.active) effectiveHead.add(String(h.departmentId)); }
            else assistants++;
            if (!h.active) inactiveLeaders++;
        }
        const actingHeads = new Set((actingRows as any[]).filter((d) => d.type === 'ACTING_DEPARTMENT_HEAD' && d.departmentId).map((d) => String(d.departmentId)));
        const actingLeads = new Set((actingRows as any[]).filter((d) => d.type === 'ACTING_TEAM_LEAD' && d.teamId).map((d) => String(d.teamId)));
        const leadUserIds = [...new Set(teams.filter((t) => t.status === 'ACTIVE' && t.leadUserId).map((t) => t.leadUserId!))];
        const activeLeadUsers = new Set(leadUserIds.length
            ? ((await CompanyMember.find({ companyId: company, userId: { $in: leadUserIds.map(oid) }, status: 'ACTIVE' }, 'userId', { lean: true })) as any[]).map((m) => String(m.userId))
            : []);
        const inScopeDept = (id: string) => !deptScopeSet || deptScopeSet.has(id);
        const activeDepts = depts.list.filter((d) => d.status === 'ACTIVE' && inScopeDept(d.id));
        const headVacant = activeDepts.filter((d) => !effectiveHead.has(d.id) && !actingHeads.has(d.id));
        const activeScopedTeams = scopedTeams.filter((t) => t.status === 'ACTIVE');
        const leadVacant = activeScopedTeams.filter((t) => !(t.leadUserId && activeLeadUsers.has(t.leadUserId)) && !actingLeads.has(t.id));

        // ── Team figures ────────────────────────────────────────────────────────
        const positionsByTeam = new Map<string, Record<string, number>>();
        const teamPositionTotals: Record<string, number> = { TEAM_LEAD: 0, TEAM_OPERATOR: 0, TEAM_MEMBER: 0 };
        for (const r of teamPositionCounts as any[]) {
            const key = String(r._id.team);
            const p = positionsByTeam.get(key) ?? { TEAM_LEAD: 0, TEAM_OPERATOR: 0, TEAM_MEMBER: 0 };
            p[r._id.position] = (p[r._id.position] ?? 0) + r.n;
            positionsByTeam.set(key, p);
            teamPositionTotals[r._id.position] = (teamPositionTotals[r._id.position] ?? 0) + r.n;
        }
        const peopleByTeam = new Map((teamPeopleCounts as any[]).map((r) => [String(r._id), r.people as number]));
        const teamItemsAll = scopedTeams.map((t) => {
            const p = positionsByTeam.get(t.id) ?? { TEAM_LEAD: 0, TEAM_OPERATOR: 0, TEAM_MEMBER: 0 };
            return {
                id: t.id, name: t.name, status: t.status, departmentId: t.departmentId, departmentName: t.departmentId ? depts.byId.get(t.departmentId)?.name ?? null : null,
                people: peopleByTeam.get(t.id) ?? 0, leads: p.TEAM_LEAD, operators: p.TEAM_OPERATOR, members: p.TEAM_MEMBER,
                leadVacant: t.status === 'ACTIVE' && leadVacant.some((v) => v.id === t.id), acting: actingLeads.has(t.id),
            };
        }).sort((a, b) => b.people - a.people || a.name.localeCompare(b.name));
        const teamStart = (filters.teamPage - 1) * filters.teamLimit;

        // ── Department figures ─────────────────────────────────────────────────
        const byDept = new Map((membershipByDept as any[]).map((r) => [String(r._id), r]));
        const rollup = new Map((rollupByRoot as any[]).map((r) => [String(r._id), r.employees as number]));
        const teamsPerDept = new Map<string, number>();
        for (const t of teams) if (t.departmentId && t.status !== 'ARCHIVED') teamsPerDept.set(t.departmentId, (teamsPerDept.get(t.departmentId) ?? 0) + 1);
        const departmentItems = depts.list.filter((d) => d.status !== 'ARCHIVED' && inScopeDept(d.id)).map((d) => {
            const r = byDept.get(d.id);
            return {
                id: d.id, name: d.name, parentId: d.parentId, depth: depts.depthOf(d.id), status: d.status,
                employees: r?.employees ?? 0, memberships: r?.memberships ?? 0, primary: r?.primary ?? 0, secondary: r?.secondary ?? 0, suspended: r?.suspended ?? 0,
                heads: r?.heads ?? 0, assistantHeads: r?.assistants ?? 0, teams: teamsPerDept.get(d.id) ?? 0, subDepartments: (depts.children.get(d.id) ?? []).length,
                employeesIncludingSubdepartments: d.parentId ? null : rollup.get(d.id) ?? 0,
                headVacant: d.status === 'ACTIVE' && headVacant.some((v) => v.id === d.id), actingHead: actingHeads.has(d.id),
            };
        }).sort((a, b) => b.employees - a.employees || a.name.localeCompare(b.name));
        const totalMemberships = (membershipByDept as any[]).reduce((s, r) => s + r.memberships, 0);
        const sumOf = (k: string) => (membershipByDept as any[]).reduce((s, r) => s + (r[k] ?? 0), 0);

        // ── Approvals, policies, overrides ─────────────────────────────────────
        const ac = (approvalCounts as any[])[0] ?? {};
        const ad = (approvalDecided as any[])[0] ?? {};
        const policies = { published: 0, drafts: 0, byTarget: { COMPANY: 0, DEPARTMENT: 0, TEAM: 0, POSITION: 0 } as Record<string, number> };
        for (const r of policyCounts as any[]) {
            if (r._id.status === 'DRAFT') { policies.drafts += r.n; continue; }
            policies.published += r.n;
            const t = r._id.target === 'SUB_DEPARTMENT' ? 'DEPARTMENT' : r._id.target === 'ORGANIZATION_POSITION' ? 'POSITION' : r._id.target;
            policies.byTarget[t] = (policies.byTarget[t] ?? 0) + r.n;
        }
        const ov = (overrideCounts as any[])[0] ?? {};
        const dc = (delegationCounts as any[])[0] ?? {};

        const trends = await this.trends(companyId, filters, timezone, deptScope);

        return {
            generatedAt: now.toISOString(),
            timezone,
            filters: { ...filters, from: filters.from.toISOString(), to: filters.to.toISOString() },
            definitions: DEFINITIONS,
            summary: {
                departments: {
                    total: depts.list.filter((d) => d.status !== 'ARCHIVED').length,
                    active: depts.list.filter((d) => d.status === 'ACTIVE').length,
                    inactive: depts.list.filter((d) => d.status === 'INACTIVE').length,
                    archived: depts.list.filter((d) => d.status === 'ARCHIVED').length,
                    topLevel: depts.list.filter((d) => d.status !== 'ARCHIVED' && !d.parentId).length,
                    subDepartments: depts.list.filter((d) => d.status !== 'ARCHIVED' && d.parentId).length,
                },
                teams: {
                    total: teams.filter((t) => t.status !== 'ARCHIVED').length,
                    active: teams.filter((t) => t.status === 'ACTIVE').length,
                    inactive: teams.filter((t) => t.status === 'INACTIVE').length,
                    archived: teams.filter((t) => t.status === 'ARCHIVED').length,
                    mapped: teams.filter((t) => t.status !== 'ARCHIVED' && t.departmentId).length,
                    unmapped: teams.filter((t) => t.status !== 'ARCHIVED' && !t.departmentId).length,
                },
                employees: {
                    active: activeEmployees, suspended: suspendedEmployees, clients,
                    inDepartments: withDepartment, withoutDepartment: Math.max(activeEmployees - withDepartment, 0), withoutPrimary,
                    inScope: (distinctInScope as any[])[0]?.n ?? 0,
                    inTeams: (distinctInTeams as any[])[0]?.n ?? 0,
                },
                memberships: {
                    department: { total: totalMemberships, active: sumOf('active'), primary: sumOf('primary'), secondary: sumOf('secondary'), suspended: sumOf('suspended') },
                    team: { ...teamPositionTotals, total: Object.values(teamPositionTotals).reduce((s, n) => s + n, 0) },
                },
                leadership: {
                    heads, assistantHeads: assistants, teamLeads: teams.filter((t) => t.status === 'ACTIVE' && t.leadUserId).length, operators: teamPositionTotals.TEAM_OPERATOR,
                    departmentHeadVacancies: headVacant.length, teamLeadVacancies: leadVacant.length,
                    actingLeaders: (actingRows as any[]).length, leadersWithInactiveRecord: inactiveLeaders,
                },
                delegations: { active: dc.active ?? 0, scheduled: dc.scheduled ?? 0, pendingApproval: dc.pendingApproval ?? 0, suspended: dc.suspended ?? 0, expiringWithin7Days: dc.expiringSoon ?? 0 },
                approvals: {
                    pending: ac.pending ?? 0, overdue: ac.overdue ?? 0, executionFailed: ac.executionFailed ?? 0, needsReview: ac.needsReview ?? 0,
                    decidedInRange: ad.decided ?? 0, rejectedInRange: ad.rejected ?? 0, approvedInRange: (ad.decided ?? 0) - (ad.rejected ?? 0),
                    rejectionRate: ad.decided ? Math.round(((ad.rejected ?? 0) / ad.decided) * 1000) / 1000 : null,
                    averageProcessingHours: ad.timed ? Math.round((ad.totalMs / ad.timed / 3_600_000) * 10) / 10 : null,
                },
                permissions: { publishedPolicies: policies.published, draftPolicies: policies.drafts, byTarget: policies.byTarget, individualOverrides: { members: ov.members ?? 0, grants: ov.grants ?? 0, revokes: ov.revokes ?? 0 } },
            },
            distributions: {
                departments: departmentItems,
                teams: { items: teamItemsAll.slice(teamStart, teamStart + filters.teamLimit), pagination: { page: filters.teamPage, limit: filters.teamLimit, total: teamItemsAll.length, totalPages: Math.max(1, Math.ceil(teamItemsAll.length / filters.teamLimit)) } },
                membershipsPerEmployee: [
                    { departments: '0', employees: Math.max(activeEmployees - withDepartment, 0) },
                    { departments: '1', employees: buckets['1'] }, { departments: '2', employees: buckets['2'] }, { departments: '3+', employees: buckets['3+'] },
                ],
                positions: { HEAD: heads, ASSISTANT_HEAD: assistants, ...teamPositionTotals },
                vacancies: {
                    departments: headVacant.slice(0, 50).map((d) => ({ id: d.id, name: d.name })),
                    teams: leadVacant.slice(0, 50).map((t) => ({ id: t.id, name: t.name, departmentName: t.departmentId ? depts.byId.get(t.departmentId)?.name ?? null : null })),
                    totals: { departments: headVacant.length, teams: leadVacant.length },
                },
            },
            trends,
        };
    }

    /** Event counts per period, in the company timezone. Only stored events; see availableSince. */
    static async trends(companyId: string, filters: AnalyticsFilters, timezone: string, deptScope: string[] | null) {
        const company = oid(companyId);
        const bucket = bucketFor(filters.from, filters.to);
        const range = { $gte: filters.from, $lte: filters.to };
        const trunc = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', timezone, date: { $dateTrunc: { date: field, unit: bucket, timezone, startOfWeek: 'monday' } } } });
        const deptIn = deptScope ? { $in: deptScope.map(oid) } : null;
        const firstOf = async (model: any, match: Record<string, unknown>, field: string): Promise<string | null> => {
            const row: any = await model.findOne(match, field, { lean: true }).sort({ [field]: 1 });
            return row?.[field] ? new Date(row[field]).toISOString() : null;
        };
        const JOINED = ['PRIMARY_ASSIGNED', 'SECONDARY_ADDED', 'BULK_ASSIGNED', 'MEMBERSHIP_RESTORED'];
        const LEFT = ['MEMBERSHIP_ENDED', 'MEMBERSHIP_SUSPENDED'];
        const [membership, membershipSince, transfers, transfersSince, submitted, decided, approvalsSince, published, policiesSince, delegationsCreated, delegationsActivated, delegationsSince] = await Promise.all([
            (MembershipEvent as any).aggregate([
                { $match: { companyId: company, createdAt: range, ...(deptIn ? { departmentId: deptIn } : {}) } },
                { $group: { _id: trunc('$createdAt'), joined: { $sum: { $cond: [{ $in: ['$action', JOINED] }, 1, 0] } }, left: { $sum: { $cond: [{ $in: ['$action', LEFT] }, 1, 0] } }, changed: { $sum: { $cond: [{ $in: ['$action', [...JOINED, ...LEFT]] }, 0, 1] } } } },
            ]),
            firstOf(MembershipEvent, { companyId: company }, 'createdAt'),
            (OrgTransfer as any).aggregate([
                { $match: { companyId: company, createdAt: range, ...(deptIn ? { departmentIds: deptIn } : {}) } },
                { $group: { _id: trunc('$createdAt'), transfers: { $sum: { $cond: [{ $eq: ['$operation', 'TRANSFER'] }, 1, 0] } }, swaps: { $sum: { $cond: [{ $eq: ['$operation', 'SWAP'] }, 1, 0] } }, people: { $sum: { $size: { $ifNull: ['$subjects', []] } } } } },
            ]),
            firstOf(OrgTransfer, { companyId: company }, 'createdAt'),
            (OrgApprovalRequest as any).aggregate([
                { $match: { companyId: company, submittedAt: range, ...(deptIn ? { 'scope.departmentIds': deptIn } : {}) } },
                { $group: { _id: trunc('$submittedAt'), submitted: { $sum: 1 } } },
            ]),
            (OrgApprovalRequest as any).aggregate([
                { $match: { companyId: company, decidedAt: range, status: { $nin: ['CANCELLED', 'EXPIRED'] }, ...(deptIn ? { 'scope.departmentIds': deptIn } : {}) } },
                { $group: { _id: trunc('$decidedAt'), approved: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, 0, 1] } }, rejected: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, 1, 0] } } } },
            ]),
            firstOf(OrgApprovalRequest, { companyId: company, submittedAt: { $ne: null } }, 'submittedAt'),
            (OrgPermissionPolicy as any).aggregate([
                { $match: { companyId: company, status: { $in: ['PUBLISHED', 'ARCHIVED'] }, publishedAt: range } },
                { $group: { _id: trunc('$publishedAt'), published: { $sum: 1 }, rules: { $sum: { $size: { $ifNull: ['$rules', []] } } } } },
            ]),
            firstOf(OrgPermissionPolicy, { companyId: company, publishedAt: { $ne: null } }, 'publishedAt'),
            (OrgDelegation as any).aggregate([
                { $match: { companyId: company, createdAt: range, ...(deptIn ? { departmentId: deptIn } : {}) } },
                { $group: { _id: trunc('$createdAt'), created: { $sum: 1 } } },
            ]),
            (OrgDelegation as any).aggregate([
                { $match: { companyId: company, activatedAt: range, ...(deptIn ? { departmentId: deptIn } : {}) } },
                { $group: { _id: trunc('$activatedAt'), activated: { $sum: 1 } } },
            ]),
            firstOf(OrgDelegation, { companyId: company }, 'createdAt'),
        ]);
        const merge = <P extends Record<string, unknown>>(sources: any[][], zero: P): Array<P & { bucket: string }> => {
            const map = new Map<string, any>();
            for (const rows of sources) for (const r of rows) {
                const cur = map.get(r._id) ?? { bucket: r._id, ...zero };
                for (const [k, v] of Object.entries(r)) if (k !== '_id') cur[k] = v;
                map.set(r._id, cur);
            }
            return [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
        };
        const series = <P>(since: string | null, points: P[]): TrendSeries<P> => ({ availableSince: since, points });
        return {
            bucket,
            membership: series(membershipSince, merge([membership], { joined: 0, left: 0, changed: 0 })),
            transfers: series(transfersSince, merge([transfers], { transfers: 0, swaps: 0, people: 0 })),
            approvals: series(approvalsSince, merge([submitted, decided], { submitted: 0, approved: 0, rejected: 0 })),
            permissions: series(policiesSince, merge([published], { published: 0, rules: 0 })),
            delegations: series(delegationsSince, merge([delegationsCreated, delegationsActivated], { created: 0, activated: 0 })),
            note: 'Individual permission changes are recorded in the audit log only and are not part of these trends.',
        };
    }
}
