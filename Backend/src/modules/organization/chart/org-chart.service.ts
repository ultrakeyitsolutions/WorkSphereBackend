/**
 * Interactive Organization Chart (ORG 10B): one company-scoped read service over the existing
 * organization records. It never writes; moves, transfers and swaps go through their services.
 *
 * Loading (no N+1, no whole-graph people load):
 *   - the STRUCTURE of a company (departments, teams with member counts, leaders, acting leaders in
 *     force, open requests) is read with a fixed number of queries and memoized per request;
 *     people records are read only for the leaders and the viewer;
 *   - PEOPLE of a department or team (members) are loaded on demand, one page at a time
 *     (GET /nodes/:nodeId/children), never for the whole company;
 *   - hierarchy responses are depth-limited (`depth`, default 2) from any root; deeper units keep
 *     their childCount and are expanded lazily.
 *
 * Visibility (decided once per request):
 *   COMPANY  Company Admins (DepartmentAccessService COMPANY scope): the whole chart.
 *   LEADER   department heads / assistant heads and team leads / operators (permanent, or acting
 *            through a delegation in force): their relationship departments with ancestors as a path,
 *            the leaders of those units, and the PEOPLE of the units they lead (sub-units included).
 *   SELF     every other active member: their own departments and teams with ancestors as a path,
 *            the leaders of those units, and themselves. No member lists: the company directory is
 *            never exposed automatically.
 *   NONE     clients, removed members, foundation off.
 * A unit or person outside the viewer's scope is reported as not found. No email address, phone
 * number or other contact data is ever part of a chart response or export.
 */
import { Types } from 'mongoose';
import { fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { DepartmentAccessService } from '../department-access.service';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { memoizeInRequest, withRequestReuse } from '../../access-control/access-context';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { designationNames, peopleOf, type Person } from '../../teams/organization/team-organization.queries';
import { Company } from '../../super-admin/companies/company.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { OrgDelegation } from '../delegations/delegation.model';
import { IN_FORCE_STATUSES } from '../delegations/delegation.types';
import { OrgApprovalRequest } from '../approvals/approval.models';
import type {
    ChartExportRow, ChartFilters, ChartGraph, ChartLink, ChartMembershipView, ChartNode, ChartNodeActions, ChartNodeType, ChartPage, ChartPending, ChartPerson,
    ChartRelation, ChartReportingStep, ChartScope, ChartSearchResult, ChartStatistics, ChartVacancy, ChartView,
} from './org-chart.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);
const MAX_DEPTH = 6;
const MAX_NODES = 1500;
/** ORG 12B: rows per export chunk (the export itself has no limit). */
export const EXPORT_CHUNK = 5000;
const PENDING_STATUSES = ['PENDING_APPROVAL', 'PARTIALLY_APPROVED', 'ESCALATED', 'APPROVED', 'EXECUTING'];
const ACTING_POSITION: Record<string, string> = { ACTING_DEPARTMENT_HEAD: 'HEAD', ACTING_ASSISTANT_HEAD: 'ASSISTANT_HEAD', ACTING_TEAM_LEAD: 'TEAM_LEAD', ACTING_TEAM_OPERATOR: 'TEAM_OPERATOR' };
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Structure (memoized per request) ─────────────────────────────────────────

interface SDept { id: string; name: string; code: string | null; status: string; parentId: string | null; sortOrder: number; color: string | null; icon: string | null; members: number; primary: number }
interface STeam { id: string; name: string; code: string | null; status: string; departmentId: string | null; leadUserId: string | null; memberCount: number; sortOrder: number; color: string | null; icon: string | null }
interface SActing { id: string; type: string; position: string; departmentId: string | null; teamId: string | null; sourceMemberId: string; delegateMemberId: string; endAt: string; timezone: string }
interface SPending extends ChartPending { departmentIds: string[]; teamIds: string[]; subjectUserIds: string[] }

export interface Structure {
    companyId: string;
    companyName: string;
    depts: Map<string, SDept>;
    deptChildren: Map<string, string[]>;
    teams: Map<string, STeam>;
    teamsByDept: Map<string, string[]>;
    heads: Map<string, { memberId: string; status: string }>;
    assistants: Map<string, string[]>;
    teamLead: Map<string, string>;
    operators: Map<string, string[]>;
    acting: SActing[];
    pending: SPending[];
    people: Map<string, ChartPerson>;
    peopleByUser: Map<string, string>;
}

const ROOT = '__root__';
const byOrder = <T extends { sortOrder: number; name: string; id: string }>(a: T, b: T) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

export function toChartPerson(p: Person, designations: Map<string, string>): ChartPerson {
    return { companyMemberId: p.companyMemberId, userId: p.userId, name: p.name, avatar: p.avatar, designation: p.designationId ? designations.get(p.designationId) ?? null : null, status: p.status };
}

async function loadStructure(companyId: string): Promise<Structure> {
    const cid = toOid(companyId);
    const now = new Date();
    const [company, deptRows, teamRows, leaderRows, teamPosRows, counts, delegations, requests] = await Promise.all([
        Company.findById(cid).select('name').lean(),
        Department.find({ companyId: cid, status: { $ne: 'ARCHIVED' } }).select('name code status parentDepartmentId sortOrder color icon').lean(),
        Team.aggregate([
            { $match: { companyId: cid, isArchived: { $ne: true } } },
            { $project: { name: 1, code: 1, isActive: 1, organizationDepartmentId: 1, leadId: 1, sortOrder: 1, color: 1, icon: 1, memberCount: { $size: { $ifNull: ['$memberIds', []] } } } },
        ]),
        DepartmentMembership.find({ companyId: cid, status: { $in: ['ACTIVE', 'SUSPENDED'] }, organizationalPosition: { $in: ['HEAD', 'ASSISTANT_HEAD'] } }).select('departmentId companyMemberId organizationalPosition status').lean(),
        TeamMembership.find({ companyId: cid, status: 'ACTIVE', position: { $in: ['TEAM_LEAD', 'TEAM_OPERATOR'] } }).select('teamId companyMemberId position').lean(),
        DepartmentMembership.aggregate([
            { $match: { companyId: cid, status: 'ACTIVE' } },
            { $group: { _id: '$departmentId', members: { $sum: 1 }, primary: { $sum: { $cond: ['$isPrimary', 1, 0] } } } },
        ]),
        OrgDelegation.find({ companyId: cid, status: { $in: IN_FORCE_STATUSES as any }, type: { $ne: 'SELECTED_PERMISSIONS' }, startAt: { $lte: now }, endAt: { $gt: now } })
            .select('type departmentId teamId sourceCompanyMemberId delegateCompanyMemberId endAt timezone').limit(500).lean(),
        OrgApprovalRequest.find({ companyId: cid, status: { $in: PENDING_STATUSES } }).select('number requestType status title units subjectUserIds').sort({ createdAt: -1 }).limit(500).lean(),
    ]);
    const countBy = new Map((counts as any[]).map((c) => [String(c._id), { members: c.members as number, primary: c.primary as number }]));
    const depts = new Map<string, SDept>();
    for (const d of deptRows as any[]) {
        const id = String(d._id);
        depts.set(id, {
            id, name: d.name, code: d.code ?? null, status: d.status, parentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null, sortOrder: d.sortOrder ?? 0,
            color: d.color ?? null, icon: d.icon ?? null, members: countBy.get(id)?.members ?? 0, primary: countBy.get(id)?.primary ?? 0,
        });
    }
    // Parent links that are missing, archived or cyclic make the department a root (never a loop).
    const deptChildren = new Map<string, string[]>();
    for (const d of depts.values()) {
        let parent = d.parentId && depts.has(d.parentId) ? d.parentId : null;
        if (parent) {
            const seen = new Set([d.id]);
            for (let cur: string | null = parent, guard = 0; cur && guard <= depts.size; guard++) {
                if (seen.has(cur)) { parent = null; break; }
                seen.add(cur);
                cur = depts.get(cur)?.parentId ?? null;
                if (cur && !depts.has(cur)) break;
            }
        }
        d.parentId = parent;
        const key = parent ?? ROOT;
        deptChildren.set(key, [...(deptChildren.get(key) ?? []), d.id]);
    }
    for (const [k, ids] of deptChildren) deptChildren.set(k, ids.map((id) => depts.get(id)!).sort(byOrder).map((d) => d.id));

    const teams = new Map<string, STeam>();
    const teamsByDept = new Map<string, string[]>();
    for (const t of teamRows as any[]) {
        const id = String(t._id);
        const dept = t.organizationDepartmentId && depts.has(String(t.organizationDepartmentId)) ? String(t.organizationDepartmentId) : null;
        teams.set(id, {
            id, name: t.name, code: t.code ?? null, status: t.isActive === false ? 'INACTIVE' : 'ACTIVE', departmentId: dept, leadUserId: t.leadId ? String(t.leadId) : null,
            memberCount: t.memberCount ?? 0, sortOrder: t.sortOrder ?? 0, color: t.color ?? null, icon: t.icon ?? null,
        });
        const key = dept ?? ROOT;
        teamsByDept.set(key, [...(teamsByDept.get(key) ?? []), id]);
    }
    for (const [k, ids] of teamsByDept) teamsByDept.set(k, ids.map((id) => teams.get(id)!).sort(byOrder).map((t) => t.id));

    const heads = new Map<string, { memberId: string; status: string }>();
    const assistants = new Map<string, string[]>();
    for (const r of leaderRows as any[]) {
        const dept = String(r.departmentId);
        if (!depts.has(dept)) continue;
        if (r.organizationalPosition === 'HEAD') { if (!heads.has(dept) || r.status === 'ACTIVE') heads.set(dept, { memberId: String(r.companyMemberId), status: r.status }); }
        else if (r.status === 'ACTIVE') assistants.set(dept, [...(assistants.get(dept) ?? []), String(r.companyMemberId)]);
    }
    const teamLead = new Map<string, string>();
    const operators = new Map<string, string[]>();
    for (const r of teamPosRows as any[]) {
        const team = String(r.teamId);
        if (!teams.has(team)) continue;
        if (r.position === 'TEAM_LEAD') teamLead.set(team, String(r.companyMemberId));
        else operators.set(team, [...(operators.get(team) ?? []), String(r.companyMemberId)]);
    }
    const acting: SActing[] = (delegations as any[]).map((d) => ({
        id: String(d._id), type: d.type, position: ACTING_POSITION[d.type] ?? 'ACTING', departmentId: d.departmentId ? String(d.departmentId) : null, teamId: d.teamId ? String(d.teamId) : null,
        sourceMemberId: String(d.sourceCompanyMemberId), delegateMemberId: String(d.delegateCompanyMemberId), endAt: iso(d.endAt)!, timezone: d.timezone ?? 'UTC',
    }));
    const pending: SPending[] = (requests as any[]).map((r) => ({
        requestId: String(r._id), number: r.number, requestType: r.requestType, status: r.status, title: String(r.title ?? '').slice(0, 200),
        departmentIds: [...new Set([...(r.units?.departmentIds ?? []), r.units?.sourceDepartmentId, r.units?.destinationDepartmentId].filter(Boolean).map(String))],
        teamIds: [...new Set([...(r.units?.teamIds ?? []), r.units?.sourceTeamId, r.units?.destinationTeamId].filter(Boolean).map(String))],
        subjectUserIds: (r.subjectUserIds ?? []).map(String),
    }));

    // People: only leaders, team leads without a position record, and acting people (bounded).
    const memberIds = new Set<string>();
    for (const h of heads.values()) memberIds.add(h.memberId);
    for (const ids of assistants.values()) ids.forEach((x) => memberIds.add(x));
    for (const x of teamLead.values()) memberIds.add(x);
    for (const ids of operators.values()) ids.forEach((x) => memberIds.add(x));
    for (const a of acting) { memberIds.add(a.sourceMemberId); memberIds.add(a.delegateMemberId); }
    const leadUsers = [...teams.values()].filter((t) => !teamLead.has(t.id) && t.leadUserId).map((t) => t.leadUserId!);
    const found = await peopleOf(companyId, { memberIds: [...memberIds], userIds: leadUsers });
    const designations = await designationNames(companyId, [...found.byMember.values()].map((p) => p.designationId));
    const people = new Map<string, ChartPerson>();
    const peopleByUser = new Map<string, string>();
    for (const p of found.byMember.values()) {
        if (p.status === 'REMOVED' || p.status === 'DELETED') continue;
        people.set(p.companyMemberId, toChartPerson(p, designations));
        if (!peopleByUser.has(p.userId) || p.status === 'ACTIVE') peopleByUser.set(p.userId, p.companyMemberId);
    }
    for (const t of teams.values()) {
        if (!teamLead.has(t.id) && t.leadUserId && peopleByUser.has(t.leadUserId)) teamLead.set(t.id, peopleByUser.get(t.leadUserId)!);
    }
    return {
        companyId, companyName: (company as any)?.name ?? 'Company', depts, deptChildren, teams, teamsByDept, heads, assistants, teamLead, operators, acting, pending, people, peopleByUser,
    };
}

export const structureOf = (companyId: string) => memoizeInRequest(`org-chart-structure:${companyId}`, () => loadStructure(companyId));

// ── Viewer ────────────────────────────────────────────────────────────────

export interface ChartViewer {
    userId: string;
    companyId: string;
    scope: ChartScope;
    isAdmin: boolean;
    companyMemberId: string | null;
    /** Departments whose name / structure the viewer may see (null: all). */
    visibleDepts: Set<string> | null;
    /** Teams the viewer may see (null: all). */
    visibleTeams: Set<string> | null;
    /** Units whose people (members) the viewer may list (null: all). */
    peopleDepts: Set<string> | null;
    peopleTeams: Set<string> | null;
    /** Units the viewer leads directly, permanently or acting (sub-units not included; empty for admins). */
    ledDepts: Set<string>;
    ledTeams: Set<string>;
}

export function descendantsOf(s: Structure, roots: Iterable<string>): Set<string> {
    const out = new Set<string>();
    const stack = [...roots];
    while (stack.length && out.size <= s.depts.size) {
        const id = stack.pop()!;
        if (out.has(id) || !s.depts.has(id)) continue;
        out.add(id);
        stack.push(...(s.deptChildren.get(id) ?? []));
    }
    return out;
}

function ancestorsOf(s: Structure, id: string): string[] {
    const out: string[] = [];
    let cur = s.depts.get(id)?.parentId ?? null;
    for (let guard = 0; cur && guard <= s.depts.size; guard++) { out.unshift(cur); cur = s.depts.get(cur)?.parentId ?? null; }
    return out;
}

export async function resolveChartViewer(userId: string, companyId: string): Promise<ChartViewer> {
    return memoizeInRequest(`org-chart-viewer:${companyId}:${userId}`, async () => {
        const base = { userId, companyId, ledDepts: new Set<string>(), ledTeams: new Set<string>() };
        if (!isOrganizationFoundationEnabled(companyId)) return { ...base, scope: 'NONE' as const, isAdmin: false, companyMemberId: null, visibleDepts: new Set<string>(), visibleTeams: new Set<string>(), peopleDepts: new Set<string>(), peopleTeams: new Set<string>() };
        const viewer = await DepartmentAccessService.resolveViewer(userId, companyId);
        if (viewer.scope === 'COMPANY') return { ...base, scope: 'COMPANY' as const, isAdmin: true, companyMemberId: viewer.companyMemberId, visibleDepts: null, visibleTeams: null, peopleDepts: null, peopleTeams: null };
        if (viewer.scope === 'NONE' || !viewer.companyMemberId) return { ...base, scope: 'NONE' as const, isAdmin: false, companyMemberId: null, visibleDepts: new Set<string>(), visibleTeams: new Set<string>(), peopleDepts: new Set<string>(), peopleTeams: new Set<string>() };
        const s = await structureOf(companyId);
        const me = viewer.companyMemberId;
        // Units the viewer leads: permanent positions and acting ones in force.
        const ledDepts = new Set<string>();
        for (const [dept, h] of s.heads) if (h.memberId === me && h.status === 'ACTIVE') ledDepts.add(dept);
        for (const [dept, ids] of s.assistants) if (ids.includes(me)) ledDepts.add(dept);
        const ledTeams = new Set<string>();
        for (const [team, lead] of s.teamLead) if (lead === me) ledTeams.add(team);
        for (const [team, ids] of s.operators) if (ids.includes(me)) ledTeams.add(team);
        for (const a of s.acting) {
            if (a.delegateMemberId !== me) continue;
            if (a.departmentId) ledDepts.add(a.departmentId);
            if (a.teamId) ledTeams.add(a.teamId);
        }
        const peopleDepts = descendantsOf(s, ledDepts);
        const peopleTeams = new Set<string>(ledTeams);
        for (const t of s.teams.values()) if (t.departmentId && peopleDepts.has(t.departmentId)) peopleTeams.add(t.id);
        // Own units (relationship scope) + their ancestors as a path + led units.
        const own = new Set<string>([...(viewer.visibleIds ?? []), ...peopleDepts]);
        const visibleDepts = new Set<string>();
        for (const id of own) { if (!s.depts.has(id)) continue; visibleDepts.add(id); ancestorsOf(s, id).forEach((a) => visibleDepts.add(a)); }
        const myTeams: any[] = await Team.find({ companyId: toOid(companyId), isArchived: { $ne: true }, $or: [{ leadId: toOid(userId) }, { memberIds: toOid(userId) }] }).select('_id organizationDepartmentId').limit(200).lean();
        const visibleTeams = new Set<string>([...peopleTeams, ...myTeams.map((t) => String(t._id))]);
        for (const t of visibleTeams) { const dept = s.teams.get(t)?.departmentId; if (dept) { visibleDepts.add(dept); ancestorsOf(s, dept).forEach((a) => visibleDepts.add(a)); } }
        const scope: ChartScope = ledDepts.size || ledTeams.size ? 'LEADER' : 'SELF';
        return { ...base, scope, isAdmin: false, companyMemberId: me, visibleDepts, visibleTeams, peopleDepts, peopleTeams, ledDepts, ledTeams };
    });
}

const seesDept = (v: ChartViewer, id: string) => v.visibleDepts === null || v.visibleDepts.has(id);
const seesTeam = (v: ChartViewer, id: string) => v.visibleTeams === null || v.visibleTeams.has(id);
const seesDeptPeople = (v: ChartViewer, id: string) => v.peopleDepts === null || v.peopleDepts.has(id);
const seesTeamPeople = (v: ChartViewer, id: string) => v.peopleTeams === null || v.peopleTeams.has(id);

// ── Node builders ───────────────────────────────────────────────────────────

const NO_ACTIONS: ChartNodeActions = {
    canOpen: false, canEdit: false, canAddSubDepartment: false, canAddTeam: false, canAssignLeader: false, canAddMembers: false,
    canTransfer: false, canSwap: false, canDelegate: false, canSimulate: false, canDrag: false, canDrop: false,
};

function actionsFor(v: ChartViewer, type: ChartNodeType, status: string): ChartNodeActions {
    if (!v.isAdmin) return { ...NO_ACTIONS, canOpen: type !== 'VACANT_POSITION' && type !== 'COMPANY' };
    const live = status === 'ACTIVE';
    const unit = type === 'DEPARTMENT' || type === 'SUB_DEPARTMENT';
    const person = ['DEPARTMENT_HEAD', 'ASSISTANT_HEAD', 'DEPARTMENT_MEMBER', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'].includes(type);
    return {
        canOpen: type !== 'COMPANY',
        canEdit: unit || type === 'TEAM',
        canAddSubDepartment: unit && live,
        canAddTeam: unit && live,
        canAssignLeader: (unit || type === 'TEAM' || type === 'VACANT_POSITION') && (live || type === 'VACANT_POSITION'),
        canAddMembers: (unit || type === 'TEAM') && live,
        canTransfer: person || type === 'TEAM',
        canSwap: ['DEPARTMENT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER'].includes(type),
        canDelegate: ['DEPARTMENT_HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR'].includes(type),
        canSimulate: person,
        canDrag: (person && type !== 'DEPARTMENT_HEAD') || type === 'TEAM',
        canDrop: (unit || type === 'TEAM') && live,
    };
}

function pendingFor(s: Structure, unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string } | null, userId: string | null): ChartPending[] {
    const hit = s.pending.filter((p) => (unit && (unit.kind === 'DEPARTMENT' ? p.departmentIds.includes(unit.id) : p.teamIds.includes(unit.id))) || (userId && p.subjectUserIds.includes(userId)));
    return hit.slice(0, 5).map(({ requestId, number, requestType, status, title }) => ({ requestId, number, requestType, status, title }));
}

function node(v: ChartViewer, s: Structure, n: Partial<ChartNode> & Pick<ChartNode, 'id' | 'type' | 'label'>): ChartNode {
    const pending = v.isAdmin ? pendingFor(s, n.unit && n.unit.kind !== 'COMPANY' ? (n.unit as any) : null, n.person && n.type !== 'ACTING_LEADER' ? n.person.userId : null) : [];
    return {
        parentId: null, relation: null, subtitle: null, unit: null, person: null, status: 'ACTIVE', depth: 0, color: null, icon: null, childCount: 0, memberCount: null, hasPeople: false,
        badges: [], acting: null, ...n, pending: n.pending ?? pending, actions: n.actions ?? actionsFor(v, n.type, n.status ?? 'ACTIVE'),
    };
}

function personNode(v: ChartViewer, s: Structure, unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string }, memberId: string, type: ChartNodeType, parentId: string, depth: number, relation: ChartRelation, extra: Partial<ChartNode> = {}): ChartNode | null {
    const person = s.people.get(memberId);
    if (!person) return null;
    const badges = [...(extra.badges ?? [])];
    if (person.status !== 'ACTIVE') badges.push(person.status === 'SUSPENDED' ? 'SUSPENDED' : 'INACTIVE');
    return node(v, s, {
        id: `pos:${unit.kind === 'DEPARTMENT' ? 'dept' : 'team'}:${unit.id}:${memberId}`, type, label: person.name ?? 'Unnamed', subtitle: person.designation, unit, person,
        status: person.status, parentId, depth, relation, ...extra, badges,
    });
}

function actingNodes(v: ChartViewer, s: Structure, unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string }, parentId: string, depth: number): ChartNode[] {
    return s.acting.filter((a) => (unit.kind === 'DEPARTMENT' ? a.departmentId === unit.id : a.teamId === unit.id)).map((a) => {
        const person = s.people.get(a.delegateMemberId) ?? null;
        const source = s.people.get(a.sourceMemberId) ?? null;
        return node(v, s, {
            id: `acting:${a.id}`, type: 'ACTING_LEADER', label: person?.name ?? 'Acting leader', subtitle: `Acting ${a.position.replace(/_/g, ' ').toLowerCase()}${source?.name ? ` for ${source.name}` : ''}`,
            unit, person, parentId, depth, relation: 'TEMPORARY_LEADERSHIP', badges: ['ACTING'], acting: { delegationId: a.id, forName: source?.name ?? null, endAt: a.endAt, timezone: a.timezone },
            actions: { ...NO_ACTIONS, canOpen: true },
        });
    });
}

// ── Service ────────────────────────────────────────────────────────────────

export class OrganizationChartService {
    static async viewerOrFail(userId: string, companyId: string): Promise<ChartViewer> {
        if (!isOrganizationFoundationEnabled(companyId)) throw fail(404, 'The organization chart is not available for your organization yet.', 'ORGANIZATION_CHART_DISABLED');
        const v = await resolveChartViewer(userId, companyId);
        if (v.scope === 'NONE') throw fail(403, 'You do not have access to the organization chart.', 'NOT_AUTHORIZED');
        return v;
    }

    /** What the viewer may do (always answers; the client hides the chart when disabled). */
    static async access(userId: string, companyId: string) {
        if (!isOrganizationFoundationEnabled(companyId)) return { enabled: false, scope: 'NONE' as ChartScope, canManage: false, canExport: false, companyMemberId: null };
        const v = await resolveChartViewer(userId, companyId);
        return { enabled: v.scope !== 'NONE', scope: v.scope, canManage: v.isAdmin, canExport: v.scope === 'COMPANY' || v.scope === 'LEADER', companyMemberId: v.companyMemberId };
    }

    private static deptNode(v: ChartViewer, s: Structure, d: SDept, parentId: string, depth: number): ChartNode {
        const sub = !!d.parentId;
        const childDepts = (s.deptChildren.get(d.id) ?? []).filter((id) => seesDept(v, id));
        const childTeams = (s.teamsByDept.get(d.id) ?? []).filter((id) => seesTeam(v, id));
        const badges: string[] = [];
        if (d.status !== 'ACTIVE') badges.push(d.status);
        const head = s.heads.get(d.id);
        if (!head || head.status !== 'ACTIVE') badges.push('HEAD_VACANT');
        if (s.acting.some((a) => a.departmentId === d.id)) badges.push('ACTING');
        return node(v, s, {
            id: `dept:${d.id}`, type: sub ? 'SUB_DEPARTMENT' : 'DEPARTMENT', label: d.name, subtitle: d.code, unit: { kind: 'DEPARTMENT', id: d.id }, status: d.status,
            parentId, depth, relation: 'DEPARTMENT_HIERARCHY', color: d.color, icon: d.icon, childCount: childDepts.length + childTeams.length,
            memberCount: seesDeptPeople(v, d.id) ? d.members : null, hasPeople: seesDeptPeople(v, d.id) || (v.companyMemberId !== null && d.members > 0), badges,
        });
    }

    private static teamNode(v: ChartViewer, s: Structure, t: STeam, parentId: string, depth: number): ChartNode {
        const badges: string[] = [];
        if (t.status !== 'ACTIVE') badges.push(t.status);
        if (!s.teamLead.has(t.id)) badges.push('LEAD_VACANT');
        if (!t.departmentId) badges.push('NO_DEPARTMENT');
        if (s.acting.some((a) => a.teamId === t.id)) badges.push('ACTING');
        return node(v, s, {
            id: `team:${t.id}`, type: 'TEAM', label: t.name, subtitle: t.code, unit: { kind: 'TEAM', id: t.id }, status: t.status, parentId, depth,
            relation: 'TEAM_OWNERSHIP', color: t.color, icon: t.icon, childCount: 0, memberCount: seesTeamPeople(v, t.id) ? t.memberCount : null, hasPeople: seesTeamPeople(v, t.id) || t.memberCount > 0, badges,
        });
    }

    /** Leaders of a department: head (or vacant), assistants, acting. */
    private static deptLeaders(v: ChartViewer, s: Structure, d: SDept, parentId: string, depth: number): ChartNode[] {
        const unit = { kind: 'DEPARTMENT' as const, id: d.id };
        const out: ChartNode[] = [];
        const head = s.heads.get(d.id);
        const headNode = head ? personNode(v, s, unit, head.memberId, 'DEPARTMENT_HEAD', parentId, depth, 'PERMANENT_LEADERSHIP', head.status !== 'ACTIVE' ? { badges: ['NOT_EFFECTIVE'] } : {}) : null;
        if (headNode) out.push(headNode);
        if (!head || head.status !== 'ACTIVE') {
            out.push(node(v, s, { id: `vacant:dept:${d.id}:HEAD`, type: 'VACANT_POSITION', label: 'Department head (vacant)', subtitle: d.name, unit, parentId, depth, relation: 'PERMANENT_LEADERSHIP', status: 'VACANT', badges: ['VACANT'] }));
        }
        for (const id of s.assistants.get(d.id) ?? []) { const n = personNode(v, s, unit, id, 'ASSISTANT_HEAD', parentId, depth, 'PERMANENT_LEADERSHIP'); if (n) out.push(n); }
        out.push(...actingNodes(v, s, unit, parentId, depth));
        return out;
    }

    private static teamLeaders(v: ChartViewer, s: Structure, t: STeam, parentId: string, depth: number): ChartNode[] {
        const unit = { kind: 'TEAM' as const, id: t.id };
        const out: ChartNode[] = [];
        const lead = s.teamLead.get(t.id);
        const leadNode = lead ? personNode(v, s, unit, lead, 'TEAM_LEAD', parentId, depth, 'PERMANENT_LEADERSHIP', { hasPeople: seesTeamPeople(v, t.id) }) : null;
        if (leadNode) out.push(leadNode);
        else out.push(node(v, s, { id: `vacant:team:${t.id}:TEAM_LEAD`, type: 'VACANT_POSITION', label: 'Team lead (vacant)', subtitle: t.name, unit, parentId, depth, relation: 'PERMANENT_LEADERSHIP', status: 'VACANT', badges: ['VACANT'] }));
        for (const id of s.operators.get(t.id) ?? []) { const n = personNode(v, s, unit, id, 'TEAM_OPERATOR', parentId, depth, 'PERMANENT_LEADERSHIP', { hasPeople: seesTeamPeople(v, t.id) }); if (n) out.push(n); }
        out.push(...actingNodes(v, s, unit, parentId, depth));
        return out;
    }

    private static matchesStatus(status: string, filters: ChartFilters) {
        const want = filters.status ?? 'ACTIVE';
        return want === 'ALL' || status === want;
    }

    /**
     * GET /hierarchy: the structure from a root (company, department or team), `depth` levels deep.
     * ORGANIZATION / LIST: units with their leaders. LEADERSHIP / PEOPLE: a tree of people where
     * each leader hangs under the nearest leader above (vacant positions keep the chain).
     */
    /**
     * `unbounded` (export only, never from a request): every unit at every depth, no node cap. The
     * structure is cycle-safe (visited set), so it ends on any data.
     */
    static async hierarchy(v: ChartViewer, q: { view?: ChartView; rootId?: string | null; depth?: number; filters?: ChartFilters; unbounded?: boolean }): Promise<ChartGraph> {
        const s = await structureOf(v.companyId);
        const view: ChartView = q.view ?? 'ORGANIZATION';
        const depthLimit = q.unbounded ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(MAX_DEPTH, q.depth ?? 2));
        const maxNodes = q.unbounded ? Number.POSITIVE_INFINITY : MAX_NODES;
        const filters = q.filters ?? {};
        const nodes: ChartNode[] = [];
        const links: ChartLink[] = [];
        let truncated = false;
        const companyNode = node(v, s, { id: `company:${s.companyId}`, type: 'COMPANY', label: s.companyName, unit: { kind: 'COMPANY', id: s.companyId }, actions: { ...NO_ACTIONS } });

        const rootId = q.rootId ?? companyNode.id;
        let startDepts: string[] = [];
        let startTeams: string[] = [];
        let rootNode: ChartNode = companyNode;
        if (rootId.startsWith('dept:')) {
            const id = rootId.slice(5);
            const d = s.depts.get(id);
            if (!d || !seesDept(v, id)) throw fail(404, 'Department not found', 'NODE_NOT_FOUND');
            rootNode = this.deptNode(v, s, d, null as any, 0);
            rootNode.parentId = null;
            startDepts = (s.deptChildren.get(id) ?? []);
            startTeams = (s.teamsByDept.get(id) ?? []);
        } else if (rootId.startsWith('team:')) {
            const id = rootId.slice(5);
            const t = s.teams.get(id);
            if (!t || !seesTeam(v, id)) throw fail(404, 'Team not found', 'NODE_NOT_FOUND');
            rootNode = this.teamNode(v, s, t, null as any, 0);
            rootNode.parentId = null;
        } else if (rootId !== companyNode.id) {
            throw fail(404, 'Node not found', 'NODE_NOT_FOUND');
        } else {
            startDepts = s.deptChildren.get(ROOT) ?? [];
            startTeams = s.teamsByDept.get(ROOT) ?? [];
        }
        // A department filter keeps that department, its ancestors (as a path) and its descendants.
        const focus = filters.departmentId && rootId === companyNode.id && s.depts.has(filters.departmentId) && seesDept(v, filters.departmentId) ? filters.departmentId : null;
        const chain = focus ? new Set([...ancestorsOf(s, focus), focus]) : null;
        if (focus) { startDepts = [[...ancestorsOf(s, focus), focus][0]]; startTeams = []; }
        const underFocus = (deptId: string | null) => !focus || (!!deptId && (deptId === focus || ancestorsOf(s, deptId).includes(focus)));

        const push = (n: ChartNode) => { if (nodes.length < maxNodes) nodes.push(n); else truncated = true; };
        push(rootNode);
        const people = view === 'LEADERSHIP' || view === 'PEOPLE';
        if (rootNode.type === 'TEAM') {
            for (const l of this.teamLeaders(v, s, s.teams.get(rootNode.unit!.id)!, rootNode.id, 1)) push(l);
        } else if (rootNode.type !== 'COMPANY') {
            for (const l of this.deptLeaders(v, s, s.depts.get(rootNode.unit!.id)!, rootNode.id, 1)) push(l);
        }

        const wantTeam = (t: STeam) => seesTeam(v, t.id) && this.matchesStatus(t.status, filters) && (!filters.teamId || filters.teamId === t.id)
            && (!filters.activeDelegation || s.acting.some((a) => a.teamId === t.id));
        const wantDept = (d: SDept) => seesDept(v, d.id) && (this.matchesStatus(d.status, filters) || (chain?.has(d.id) ?? false)) && (!chain || chain.has(d.id) || underFocus(d.id));

        // Walk (iterative, bounded): units and their leaders. `leaderOf` is the nearest leader node
        // id above (for the people views).
        type Item = { kind: 'DEPT' | 'TEAM'; id: string; parentId: string; depth: number; leaderOf: string };
        const queue: Item[] = [
            ...startDepts.map((id) => ({ kind: 'DEPT' as const, id, parentId: rootNode.id, depth: 1, leaderOf: rootNode.id })),
            ...startTeams.map((id) => ({ kind: 'TEAM' as const, id, parentId: rootNode.id, depth: 1, leaderOf: rootNode.id })),
        ];
        if (people && rootNode.type !== 'COMPANY') {
            const first = nodes.find((n) => n.parentId === rootNode.id && (n.type === 'DEPARTMENT_HEAD' || n.type === 'TEAM_LEAD' || n.type === 'VACANT_POSITION'));
            if (first) for (const item of queue) item.leaderOf = first.id;
        }
        const visited = new Set<string>();
        while (queue.length) {
            const item = queue.shift()!;
            const key = `${item.kind}:${item.id}`;
            if (visited.has(key)) continue;
            visited.add(key);
            if (item.kind === 'DEPT') {
                const d = s.depts.get(item.id);
                if (!d || !wantDept(d)) continue;
                if (item.depth > depthLimit) { truncated = true; continue; }
                const dn = this.deptNode(v, s, d, item.parentId, item.depth);
                const leaders = this.deptLeaders(v, s, d, dn.id, item.depth + 1);
                let nextLeader = item.leaderOf;
                if (people) {
                    // People views: leaders become the tree; the unit is shown as their subtitle.
                    const main = leaders.find((l) => l.type === 'DEPARTMENT_HEAD' || l.type === 'VACANT_POSITION');
                    for (const l of leaders) {
                        if (filters.position && !(l.type === 'DEPARTMENT_HEAD' && filters.position === 'HEAD') && !(l.type === 'ASSISTANT_HEAD' && filters.position === 'ASSISTANT_HEAD') && l.type !== 'VACANT_POSITION') continue;
                        l.parentId = l === main ? item.leaderOf : main?.id ?? item.leaderOf;
                        l.subtitle = l.type === 'VACANT_POSITION' ? `${d.name} · head vacant` : `${d.name}${l.subtitle ? ` · ${l.subtitle}` : ''}`;
                        l.depth = item.depth;
                        push(l);
                    }
                    nextLeader = main?.id ?? item.leaderOf;
                } else {
                    push(dn);
                    for (const l of leaders) if (!filters.position || (l.type === 'DEPARTMENT_HEAD' && filters.position === 'HEAD') || (l.type === 'ASSISTANT_HEAD' && filters.position === 'ASSISTANT_HEAD') || l.type === 'VACANT_POSITION' || l.type === 'ACTING_LEADER') push(l);
                }
                if (item.depth === depthLimit) {
                    if (dn.childCount) truncated = true;
                    continue;
                }
                for (const child of s.deptChildren.get(d.id) ?? []) queue.push({ kind: 'DEPT', id: child, parentId: dn.id, depth: item.depth + 1, leaderOf: nextLeader });
                for (const team of s.teamsByDept.get(d.id) ?? []) queue.push({ kind: 'TEAM', id: team, parentId: dn.id, depth: item.depth + 1, leaderOf: nextLeader });
            } else {
                const t = s.teams.get(item.id);
                if (!t || !wantTeam(t)) continue;
                if (focus && !underFocus(t.departmentId)) continue;
                if (item.depth > depthLimit) { truncated = true; continue; }
                const tn = this.teamNode(v, s, t, item.parentId, item.depth);
                const leaders = this.teamLeaders(v, s, t, tn.id, item.depth + 1);
                if (people) {
                    const main = leaders.find((l) => l.type === 'TEAM_LEAD' || l.type === 'VACANT_POSITION');
                    for (const l of leaders) {
                        if (filters.position && !(l.type === 'TEAM_LEAD' && filters.position === 'TEAM_LEAD') && !(l.type === 'TEAM_OPERATOR' && filters.position === 'TEAM_OPERATOR') && l.type !== 'VACANT_POSITION') continue;
                        l.parentId = l === main ? item.leaderOf : main?.id ?? item.leaderOf;
                        l.subtitle = l.type === 'VACANT_POSITION' ? `${t.name} · lead vacant` : `${t.name}${l.subtitle ? ` · ${l.subtitle}` : ''}`;
                        l.depth = item.depth;
                        push(l);
                    }
                } else {
                    push(tn);
                    for (const l of leaders) if (!filters.position || (l.type === 'TEAM_LEAD' && filters.position === 'TEAM_LEAD') || (l.type === 'TEAM_OPERATOR' && filters.position === 'TEAM_OPERATOR') || l.type === 'VACANT_POSITION' || l.type === 'ACTING_LEADER') push(l);
                }
            }
        }
        // ORG 10B: the viewer's own placement (SELF scope) so "my position" is always on the chart.
        if (v.scope !== 'COMPANY' && v.companyMemberId && !people) {
            const mine = await this.placementsOf(v, s, v.companyMemberId);
            for (const p of mine) {
                const parentId = p.unit.kind === 'DEPARTMENT' ? `dept:${p.unit.id}` : `team:${p.unit.id}`;
                if (!nodes.some((n) => n.id === parentId) || nodes.some((n) => n.id === p.nodeId)) continue;
                const me = s.people.get(v.companyMemberId) ?? (await this.personOf(v.companyId, v.companyMemberId));
                if (!me) continue;
                push(node(v, s, {
                    id: p.nodeId, type: p.unit.kind === 'DEPARTMENT' ? 'DEPARTMENT_MEMBER' : 'TEAM_MEMBER', label: me.name ?? 'You', subtitle: me.designation, unit: { kind: p.unit.kind, id: p.unit.id },
                    person: me, parentId, depth: (nodes.find((n) => n.id === parentId)?.depth ?? 0) + 1, relation: p.primary ? 'PRIMARY_MEMBERSHIP' : 'SECONDARY_MEMBERSHIP', badges: ['YOU'],
                }));
            }
        }
        // Cross links: a person leading several units is one person (the same companyMemberId);
        // acting leaders link to the person they act for.
        for (const n of nodes) {
            if (n.type === 'ACTING_LEADER' && n.acting) {
                const a = s.acting.find((x) => x.id === n.acting!.delegationId);
                const target = a ? nodes.find((m) => m.person?.companyMemberId === a.sourceMemberId && m.unit?.id === (a.teamId ?? a.departmentId)) : null;
                if (target) links.push({ id: `link:acting:${n.id}`, from: n.id, to: target.id, type: 'TEMPORARY_LEADERSHIP' });
            }
            // A pending change points at the request (not a chart node): clients show it as a
            // proposed change on the node, never as done.
            for (const p of n.pending) links.push({ id: `link:pending:${p.requestId}:${n.id}`, from: n.id, to: `request:${p.requestId}`, type: 'PENDING_CHANGE' });
        }
        return { view, scope: v.scope, rootId: rootNode.id, nodes, links, truncated, generatedAt: new Date().toISOString(), rolloutMode: 'on' };
    }

    private static async personOf(companyId: string, memberId: string): Promise<ChartPerson | null> {
        const found = await peopleOf(companyId, { memberIds: [memberId] });
        const p = found.byMember.get(memberId);
        if (!p) return null;
        return toChartPerson(p, await designationNames(companyId, [p.designationId]));
    }

    /** A person's placements: department memberships and team seats. */
    private static async placementsOf(v: ChartViewer, s: Structure, memberId: string): Promise<ChartMembershipView['placements']> {
        return (await this.placementsOfMany(v, s, [memberId])).get(memberId) ?? [];
    }

    /** Placements of several people at once (3 queries whatever their number). */
    private static async placementsOfMany(v: ChartViewer, s: Structure, memberIds: string[]): Promise<Map<string, ChartMembershipView['placements']>> {
        const out = new Map<string, ChartMembershipView['placements']>();
        const ids = [...new Set(memberIds.filter(isObjectId))];
        if (!ids.length) return out;
        const cid = toOid(v.companyId);
        const members: any[] = await CompanyMember.find({ _id: { $in: ids.map(toOid) }, companyId: cid }).select('userId').lean();
        const memberOfUser = new Map(members.filter((m) => m.userId).map((m) => [String(m.userId), String(m._id)]));
        const [dms, teams] = await Promise.all([
            DepartmentMembership.find({ companyId: cid, companyMemberId: { $in: members.map((m) => m._id) }, status: { $in: ['ACTIVE', 'SUSPENDED'] } }).select('companyMemberId departmentId organizationalPosition isPrimary status').lean(),
            memberOfUser.size
                ? Team.find({ companyId: cid, isArchived: { $ne: true }, $or: [{ leadId: { $in: [...memberOfUser.keys()].map(toOid) } }, { memberIds: { $in: [...memberOfUser.keys()].map(toOid) } }] }).select('_id leadId memberIds').limit(1000).lean()
                : Promise.resolve([]),
        ]);
        const push = (id: string, p: ChartMembershipView['placements'][number]) => out.set(id, [...(out.get(id) ?? []), p]);
        for (const m of dms as any[]) {
            const d = s.depts.get(String(m.departmentId));
            if (!d || !seesDept(v, d.id)) continue;
            const id = String(m.companyMemberId);
            push(id, { nodeId: `pos:dept:${d.id}:${id}`, unit: { kind: 'DEPARTMENT', id: d.id, name: d.name }, position: m.organizationalPosition, primary: Boolean(m.isPrimary), status: m.status, path: [`company:${s.companyId}`, ...ancestorsOf(s, d.id).map((x) => `dept:${x}`), `dept:${d.id}`] });
        }
        for (const t of teams as any[]) {
            const team = s.teams.get(String(t._id));
            if (!team || !seesTeam(v, team.id)) continue;
            const seated = new Set([t.leadId ? String(t.leadId) : null, ...(t.memberIds ?? []).map(String)].filter(Boolean) as string[]);
            for (const [userId, id] of memberOfUser) {
                if (!seated.has(userId)) continue;
                const position = s.teamLead.get(team.id) === id ? 'TEAM_LEAD' : (s.operators.get(team.id) ?? []).includes(id) ? 'TEAM_OPERATOR' : 'TEAM_MEMBER';
                const deptPath = team.departmentId ? [...ancestorsOf(s, team.departmentId), team.departmentId].map((x) => `dept:${x}`) : [];
                push(id, { nodeId: `pos:team:${team.id}:${id}`, unit: { kind: 'TEAM', id: team.id, name: team.name }, position, primary: false, status: 'ACTIVE', path: [`company:${s.companyId}`, ...deptPath, `team:${team.id}`] });
            }
        }
        for (const [id, list] of out) out.set(id, list.sort((a, b) => Number(b.primary) - Number(a.primary) || (a.unit.kind === 'DEPARTMENT' ? -1 : 1)));
        return out;
    }

    /** Whether the viewer may see this person (admins: anyone; others: themselves, visible leaders, people of units they lead). */
    private static async canSeePerson(v: ChartViewer, s: Structure, memberId: string): Promise<boolean> {
        return (await this.visibleAmong(v, s, [memberId])).has(memberId);
    }

    /** The people among `memberIds` the viewer may see (at most 3 queries whatever their number). */
    private static async visibleAmong(v: ChartViewer, s: Structure, memberIds: string[]): Promise<Set<string>> {
        const ids = [...new Set(memberIds.filter(isObjectId))];
        if (v.isAdmin) return new Set(ids);
        const out = new Set<string>();
        const leaderOfVisible = (id: string) => [...s.heads].some(([d, h]) => h.memberId === id && seesDept(v, d))
            || [...s.assistants].some(([d, list]) => list.includes(id) && seesDept(v, d))
            || [...s.teamLead].some(([t, x]) => x === id && seesTeam(v, t))
            || [...s.operators].some(([t, list]) => list.includes(id) && seesTeam(v, t))
            || s.acting.some((a) => a.delegateMemberId === id && ((a.departmentId && seesDept(v, a.departmentId)) || (a.teamId && seesTeam(v, a.teamId))));
        const rest: string[] = [];
        for (const id of ids) {
            if (id === v.companyMemberId || leaderOfVisible(id)) out.add(id);
            else rest.push(id);
        }
        if (v.scope !== 'LEADER' || !rest.length) return out;
        const cid = toOid(v.companyId);
        if (v.peopleDepts?.size) {
            const rows: any[] = await DepartmentMembership.find({ companyId: cid, companyMemberId: { $in: rest.map(toOid) }, status: { $in: ['ACTIVE', 'SUSPENDED'] }, departmentId: { $in: [...v.peopleDepts].map(toOid) } }).select('companyMemberId').lean();
            rows.forEach((r) => out.add(String(r.companyMemberId)));
        }
        const left = rest.filter((id) => !out.has(id));
        if (left.length && v.peopleTeams?.size) {
            const members: any[] = await CompanyMember.find({ _id: { $in: left.map(toOid) }, companyId: cid }).select('userId').lean();
            const byUser = new Map(members.filter((m) => m.userId).map((m) => [String(m.userId), String(m._id)]));
            const teams: any[] = byUser.size ? await Team.find({ companyId: cid, _id: { $in: [...v.peopleTeams].map(toOid) }, $or: [{ leadId: { $in: [...byUser.keys()].map(toOid) } }, { memberIds: { $in: [...byUser.keys()].map(toOid) } }] }).select('leadId memberIds').lean() : [];
            for (const t of teams) for (const u of [t.leadId, ...(t.memberIds ?? [])].filter(Boolean).map(String)) { const id = byUser.get(u); if (id) out.add(id); }
        }
        return out;
    }

    /**
     * GET /nodes/:nodeId/children: what expanding a node shows.
     *   dept:<id>      its sub-units (structure) and a page of its members (people of led units only)
     *   team:<id>      a page of its members (lead and operators are already on the chart)
     *   pos:team:<t>:<member>  (people views) the team members reporting to this lead / operator
     */
    static async children(v: ChartViewer, nodeId: string, q: { page?: number; limit?: number; view?: ChartView; filters?: ChartFilters; search?: string }): Promise<{ structure: ChartNode[]; people: ChartPage<ChartNode> }> {
        const s = await structureOf(v.companyId);
        const page = Math.max(1, q.page ?? 1);
        const limit = Math.max(1, Math.min(100, q.limit ?? 30));
        const filters = q.filters ?? {};
        const empty = { items: [], pagination: { page, limit, total: 0, totalPages: 0, hasNextPage: false } };
        const cid = toOid(v.companyId);
        if (nodeId.startsWith('dept:')) {
            const id = nodeId.slice(5);
            const d = s.depts.get(id);
            if (!d || !seesDept(v, id)) throw fail(404, 'Department not found', 'NODE_NOT_FOUND');
            const graph = await this.hierarchy(v, { view: q.view ?? 'ORGANIZATION', rootId: nodeId, depth: 1, filters });
            const structure = graph.nodes.filter((n) => n.id !== nodeId).map((n) => ({ ...n, depth: n.depth }));
            if (!seesDeptPeople(v, id)) {
                // Not a unit the viewer leads: only their own placement here, if any.
                if (!v.companyMemberId) return { structure, people: empty };
                const own: any = await DepartmentMembership.findOne({ companyId: cid, departmentId: toOid(id), companyMemberId: toOid(v.companyMemberId), status: 'ACTIVE', organizationalPosition: 'MEMBER' }).select('isPrimary').lean();
                const me = own ? await this.personOf(v.companyId, v.companyMemberId) : null;
                const items = me ? [node(v, s, { id: `pos:dept:${id}:${me.companyMemberId}`, type: 'DEPARTMENT_MEMBER', label: me.name ?? 'You', subtitle: me.designation, unit: { kind: 'DEPARTMENT', id }, person: me, parentId: nodeId, depth: 1, relation: own.isPrimary ? 'PRIMARY_MEMBERSHIP' : 'SECONDARY_MEMBERSHIP', badges: ['YOU'] })] : [];
                return { structure, people: { items, pagination: { page: 1, limit, total: items.length, totalPages: items.length ? 1 : 0, hasNextPage: false } } };
            }
            const match: Record<string, unknown> = { companyId: cid, departmentId: toOid(id), organizationalPosition: 'MEMBER', status: filters.status === 'ALL' ? { $in: ['ACTIVE', 'SUSPENDED'] } : filters.status === 'INACTIVE' ? 'SUSPENDED' : 'ACTIVE' };
            if (filters.membership === 'PRIMARY') match.isPrimary = true;
            if (filters.membership === 'SECONDARY') match.isPrimary = false;
            if (q.search?.trim()) {
                const ids = await this.memberIdsByName(v.companyId, q.search.trim(), 200);
                match.companyMemberId = { $in: ids.map(toOid) };
            }
            const [total, rows] = await Promise.all([
                DepartmentMembership.countDocuments(match),
                DepartmentMembership.find(match).select('companyMemberId isPrimary status').sort({ isPrimary: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
            ]);
            const found = await peopleOf(v.companyId, { memberIds: (rows as any[]).map((r) => String(r.companyMemberId)) });
            const designations = await designationNames(v.companyId, [...found.byMember.values()].map((p) => p.designationId));
            const items = (rows as any[]).map((r) => {
                const p = found.byMember.get(String(r.companyMemberId));
                if (!p) return null;
                const person = toChartPerson(p, designations);
                return node(v, s, {
                    id: `pos:dept:${id}:${person.companyMemberId}`, type: 'DEPARTMENT_MEMBER', label: person.name ?? 'Unnamed', subtitle: person.designation, unit: { kind: 'DEPARTMENT', id }, person,
                    parentId: nodeId, depth: 1, relation: r.isPrimary ? 'PRIMARY_MEMBERSHIP' : 'SECONDARY_MEMBERSHIP', status: r.status === 'ACTIVE' ? person.status : r.status,
                    badges: [...(r.isPrimary ? [] : ['SECONDARY']), ...(r.status === 'SUSPENDED' ? ['SUSPENDED'] : []), ...(v.companyMemberId === person.companyMemberId ? ['YOU'] : [])],
                });
            }).filter((x): x is ChartNode => !!x);
            return { structure, people: { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasNextPage: page * limit < total } } };
        }
        if (nodeId.startsWith('team:') || nodeId.startsWith('pos:team:')) {
            const parts = nodeId.split(':');
            const teamId = nodeId.startsWith('team:') ? parts[1] : parts[2];
            const reportsTo = nodeId.startsWith('pos:team:') ? parts[3] : undefined;
            const t = s.teams.get(teamId);
            if (!t || !seesTeam(v, teamId)) throw fail(404, 'Team not found', 'NODE_NOT_FOUND');
            if (!seesTeamPeople(v, teamId)) return { structure: [], people: empty };
            const leaders = new Set<string>([s.teamLead.get(teamId), ...(s.operators.get(teamId) ?? [])].filter(Boolean) as string[]);
            let memberUserIds: string[];
            let total: number;
            const isLead = reportsTo ? s.teamLead.get(teamId) === reportsTo : false;
            if (reportsTo && !isLead) {
                // People views: members who report to this operator.
                const filter: Record<string, unknown> = { companyId: cid, teamId: toOid(teamId), status: 'ACTIVE', position: 'TEAM_MEMBER', reportsToCompanyMemberId: toOid(reportsTo) };
                total = await TeamMembership.countDocuments(filter);
                const rows: any[] = await TeamMembership.find(filter).select('userId').sort({ _id: 1 }).skip((page - 1) * limit).limit(limit).lean();
                memberUserIds = rows.map((r) => String(r.userId));
            } else {
                // The team's members (lead and operators excluded). Under the lead (people views):
                // also without those reporting to an operator; members without a position record
                // report to the lead.
                const leaderUsers = [...leaders].map((m) => s.people.get(m)?.userId).filter(Boolean).map((u) => toOid(u));
                if (t.leadUserId) leaderUsers.push(toOid(t.leadUserId));
                if (isLead) {
                    const viaOperator: any[] = await TeamMembership.find({ companyId: cid, teamId: toOid(teamId), status: 'ACTIVE', position: 'TEAM_MEMBER', reportsToCompanyMemberId: { $ne: null } }).select('userId').limit(5000).lean();
                    leaderUsers.push(...viaOperator.map((r) => r.userId));
                }
                const [res] = await Team.aggregate([
                    { $match: { _id: toOid(teamId), companyId: cid } },
                    { $project: { ids: { $filter: { input: { $ifNull: ['$memberIds', []] }, as: 'm', cond: { $not: [{ $in: ['$$m', leaderUsers] }] } } } } },
                    { $project: { total: { $size: '$ids' }, page: { $slice: ['$ids', (page - 1) * limit, limit] } } },
                ]);
                total = res?.total ?? 0;
                memberUserIds = (res?.page ?? []).map(String);
            }
            const found = await peopleOf(v.companyId, { userIds: memberUserIds });
            const designations = await designationNames(v.companyId, [...found.byUser.values()].map((p) => p.designationId));
            const parentId = reportsTo ? nodeId : `team:${teamId}`;
            const items = memberUserIds.map((u) => found.byUser.get(u)).filter((p): p is Person => !!p && p.status !== 'REMOVED').map((p) => {
                const person = toChartPerson(p, designations);
                return node(v, s, {
                    id: `pos:team:${teamId}:${person.companyMemberId}`, type: 'TEAM_MEMBER', label: person.name ?? 'Unnamed', subtitle: person.designation, unit: { kind: 'TEAM', id: teamId }, person,
                    parentId, depth: 1, relation: reportsTo ? 'REPORTING' : 'PRIMARY_MEMBERSHIP', status: person.status,
                    badges: [...(person.status !== 'ACTIVE' ? [person.status] : []), ...(v.companyMemberId === person.companyMemberId ? ['YOU'] : [])],
                });
            });
            return { structure: [], people: { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasNextPage: page * limit < total } } };
        }
        if (nodeId.startsWith('company:')) {
            const graph = await this.hierarchy(v, { view: q.view ?? 'ORGANIZATION', depth: 1, filters });
            return { structure: graph.nodes.filter((n) => n.id !== nodeId), people: empty };
        }
        throw fail(404, 'Node not found', 'NODE_NOT_FOUND');
    }

    /** Company member ids whose account name matches (bounded; one aggregation). */
    private static async memberIdsByName(companyId: string, text: string, limit: number): Promise<string[]> {
        const rows: any[] = await CompanyMember.aggregate([
            { $match: { companyId: toOid(companyId), status: { $in: ['ACTIVE', 'SUSPENDED'] } } },
            { $lookup: { from: 'users', let: { uid: '$userId' }, as: 'u', pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$uid'] } } }, { $match: { name: { $regex: escapeRegex(text.slice(0, 80)), $options: 'i' } } }, { $project: { _id: 1 } }] } },
            { $match: { 'u.0': { $exists: true } } },
            { $project: { _id: 1 } },
            { $limit: limit },
        ]);
        return rows.map((r) => String(r._id));
    }

    /** GET /search?q: people (within what the viewer may see) and units, with the path to expand. */
    static async search(v: ChartViewer, text: string, page = 1): Promise<ChartPage<ChartSearchResult>> {
        const s = await structureOf(v.companyId);
        const q = text.trim().toLowerCase();
        const limit = 20;
        if (q.length < 2) return { items: [], pagination: { page: 1, limit, total: 0, totalPages: 0, hasNextPage: false } };
        const results: ChartSearchResult[] = [];
        for (const d of s.depts.values()) {
            if (!seesDept(v, d.id) || !(d.name.toLowerCase().includes(q) || (d.code ?? '').toLowerCase().includes(q))) continue;
            results.push({ person: null, unit: { kind: 'DEPARTMENT', id: d.id, name: d.name }, nodeId: `dept:${d.id}`, path: [`company:${s.companyId}`, ...ancestorsOf(s, d.id).map((x) => `dept:${x}`), `dept:${d.id}`], positions: [] });
        }
        for (const t of s.teams.values()) {
            if (!seesTeam(v, t.id) || !(t.name.toLowerCase().includes(q) || (t.code ?? '').toLowerCase().includes(q))) continue;
            const deptPath = t.departmentId ? [...ancestorsOf(s, t.departmentId), t.departmentId].map((x) => `dept:${x}`) : [];
            results.push({ person: null, unit: { kind: 'TEAM', id: t.id, name: t.name }, nodeId: `team:${t.id}`, path: [`company:${s.companyId}`, ...deptPath, `team:${t.id}`], positions: [] });
        }
        const candidates = await this.memberIdsByName(v.companyId, text.trim(), 60);
        const allowed = await this.visibleAmong(v, s, candidates);
        const visible = candidates.filter((id) => allowed.has(id));
        const [found, placementMap] = await Promise.all([peopleOf(v.companyId, { memberIds: visible }), this.placementsOfMany(v, s, visible)]);
        const designations = await designationNames(v.companyId, [...found.byMember.values()].map((p) => p.designationId));
        for (const id of visible) {
            const p = found.byMember.get(id);
            if (!p) continue;
            const placements = placementMap.get(id) ?? [];
            const first = placements[0];
            results.push({
                person: toChartPerson(p, designations), unit: first ? first.unit : null, nodeId: first?.nodeId ?? `person:${id}`,
                path: first ? [...first.path, first.nodeId] : [`company:${s.companyId}`], positions: placements.map((x) => x.position),
            });
        }
        const total = results.length;
        const start = (Math.max(1, page) - 1) * limit;
        return { items: results.slice(start, start + limit), pagination: { page: Math.max(1, page), limit, total, totalPages: Math.ceil(total / limit), hasNextPage: start + limit < total } };
    }

    /** GET /people/:companyMemberId/memberships */
    static async memberships(v: ChartViewer, memberId: string): Promise<ChartMembershipView> {
        if (!isObjectId(memberId)) throw fail(400, 'Invalid id', 'INVALID_ID');
        const s = await structureOf(v.companyId);
        if (!(await this.canSeePerson(v, s, memberId))) throw fail(404, 'Person not found', 'PERSON_NOT_FOUND');
        const person = s.people.get(memberId) ?? (await this.personOf(v.companyId, memberId));
        if (!person) throw fail(404, 'Person not found', 'PERSON_NOT_FOUND');
        const placements = await this.placementsOf(v, s, memberId);
        const acting = s.acting.filter((a) => a.delegateMemberId === memberId).map((a) => ({
            delegationId: a.id, type: a.type, unitName: a.teamId ? s.teams.get(a.teamId)?.name ?? null : a.departmentId ? s.depts.get(a.departmentId)?.name ?? null : null,
            forName: s.people.get(a.sourceMemberId)?.name ?? null, endAt: a.endAt,
        }));
        return { person, placements, acting };
    }

    /** GET /people/:companyMemberId/path: node ids from the root to the person's primary placement. */
    static async pathOf(v: ChartViewer, memberId: string): Promise<{ nodeId: string; path: string[] }> {
        const m = await this.memberships(v, memberId);
        const first = m.placements[0];
        if (!first) throw fail(404, 'This person has no place in the organization yet.', 'NO_PLACEMENT');
        return { nodeId: first.nodeId, path: first.path };
    }

    /**
     * GET /reporting-chain/:companyMemberId: from the person up to the top. Team member → their
     * operator (reportsTo) → team lead (acting lead shown, permanent kept) → the team's department
     * head → parent department heads. Vacant positions stay in the chain (never skipped silently).
     */
    static async reportingChain(v: ChartViewer, memberId: string): Promise<ChartReportingStep[]> {
        const s = await structureOf(v.companyId);
        const m = await this.memberships(v, memberId);
        const steps: ChartReportingStep[] = [{ nodeId: m.placements[0]?.nodeId ?? `person:${memberId}`, person: m.person, position: m.placements[0]?.position ?? 'MEMBER', unit: m.placements[0]?.unit ?? null, acting: false, vacant: false }];
        const cid = toOid(v.companyId);
        const team = m.placements.find((p) => p.unit.kind === 'TEAM');
        const dept = m.placements.find((p) => p.unit.kind === 'DEPARTMENT' && p.primary) ?? m.placements.find((p) => p.unit.kind === 'DEPARTMENT');
        const addActing = (unit: { kind: 'DEPARTMENT' | 'TEAM'; id: string; name: string }, position: string) => {
            for (const a of s.acting.filter((x) => (unit.kind === 'TEAM' ? x.teamId === unit.id : x.departmentId === unit.id) && x.position === position)) {
                steps.push({ nodeId: `acting:${a.id}`, person: s.people.get(a.delegateMemberId) ?? null, position, unit, acting: true, vacant: false });
            }
        };
        let startDept: string | null = dept?.unit.id ?? null;
        if (team && team.position !== 'TEAM_LEAD') {
            const t = s.teams.get(team.unit.id)!;
            if (team.position === 'TEAM_MEMBER') {
                const row: any = await TeamMembership.findOne({ companyId: cid, teamId: toOid(t.id), companyMemberId: toOid(memberId), status: 'ACTIVE' }).select('reportsToCompanyMemberId').lean();
                const op = row?.reportsToCompanyMemberId ? String(row.reportsToCompanyMemberId) : null;
                if (op && s.people.has(op)) steps.push({ nodeId: `pos:team:${t.id}:${op}`, person: s.people.get(op)!, position: 'TEAM_OPERATOR', unit: team.unit, acting: false, vacant: false });
            }
            const lead = s.teamLead.get(t.id);
            addActing(team.unit, 'TEAM_LEAD');
            steps.push(lead && s.people.has(lead)
                ? { nodeId: `pos:team:${t.id}:${lead}`, person: s.people.get(lead)!, position: 'TEAM_LEAD', unit: team.unit, acting: false, vacant: false }
                : { nodeId: `vacant:team:${t.id}:TEAM_LEAD`, person: null, position: 'TEAM_LEAD', unit: team.unit, acting: false, vacant: true });
            startDept = t.departmentId ?? startDept;
        } else if (team) {
            startDept = s.teams.get(team.unit.id)?.departmentId ?? startDept;
        }
        // Department heads upward (the person's own headship is skipped).
        const chain = startDept ? [startDept, ...ancestorsOf(s, startDept).reverse()] : [];
        for (const id of chain) {
            const d = s.depts.get(id);
            if (!d || !seesDept(v, id)) continue;
            const unit = { kind: 'DEPARTMENT' as const, id, name: d.name };
            const head = s.heads.get(id);
            if (head?.memberId === memberId) continue;
            addActing(unit, 'HEAD');
            steps.push(head && head.status === 'ACTIVE' && s.people.has(head.memberId)
                ? { nodeId: `pos:dept:${id}:${head.memberId}`, person: s.people.get(head.memberId)!, position: 'HEAD', unit, acting: false, vacant: false }
                : { nodeId: `vacant:dept:${id}:HEAD`, person: null, position: 'HEAD', unit, acting: false, vacant: true });
        }
        return steps;
    }

    /** GET /statistics: unique people (never counted twice), units, leaders, vacancies. */
    static async statistics(v: ChartViewer): Promise<ChartStatistics> {
        const s = await structureOf(v.companyId);
        const depts = [...s.depts.values()].filter((d) => seesDept(v, d.id));
        const teams = [...s.teams.values()].filter((t) => seesTeam(v, t.id));
        const cid = toOid(v.companyId);
        const peopleDepts = v.peopleDepts === null ? null : [...v.peopleDepts];
        const match: Record<string, unknown> = { companyId: cid, status: 'ACTIVE', ...(peopleDepts ? { departmentId: { $in: peopleDepts.map(toOid) } } : {}) };
        const [unique] = peopleDepts && !peopleDepts.length ? [{ n: 0 }] : await DepartmentMembership.aggregate([{ $match: match }, { $group: { _id: '$companyMemberId' } }, { $count: 'n' }]);
        const secondary = peopleDepts && !peopleDepts.length ? 0 : await DepartmentMembership.countDocuments({ ...match, isPrimary: false });
        const activeMembers = v.isAdmin ? await CompanyMember.countDocuments({ companyId: cid, status: 'ACTIVE' }) : null;
        let maxDepth = 0;
        for (const d of depts) maxDepth = Math.max(maxDepth, ancestorsOf(s, d.id).length + 1);
        const n = (unique as any)?.n ?? 0;
        return {
            people: n, departments: depts.filter((d) => !d.parentId).length, subDepartments: depts.filter((d) => !!d.parentId).length, teams: teams.length,
            heads: depts.filter((d) => s.heads.get(d.id)?.status === 'ACTIVE').length,
            assistantHeads: depts.reduce((sum, d) => sum + (s.assistants.get(d.id)?.length ?? 0), 0),
            teamLeads: teams.filter((t) => s.teamLead.has(t.id)).length,
            operators: teams.reduce((sum, t) => sum + (s.operators.get(t.id)?.length ?? 0), 0),
            vacancies: { heads: depts.filter((d) => s.heads.get(d.id)?.status !== 'ACTIVE').length, teamLeads: teams.filter((t) => !s.teamLead.has(t.id)).length },
            secondaryMemberships: secondary,
            withoutDepartment: activeMembers === null ? null : Math.max(0, activeMembers - n),
            activeDelegations: s.acting.filter((a) => (a.departmentId && seesDept(v, a.departmentId)) || (a.teamId && seesTeam(v, a.teamId))).length,
            pendingChanges: v.isAdmin ? s.pending.length : 0,
            maxDepth,
        };
    }

    /** GET /vacancies */
    static async vacancies(v: ChartViewer, page = 1): Promise<ChartPage<ChartVacancy>> {
        const s = await structureOf(v.companyId);
        const all: ChartVacancy[] = [];
        for (const d of s.depts.values()) {
            if (!seesDept(v, d.id) || d.status !== 'ACTIVE') continue;
            const head = s.heads.get(d.id);
            if (head?.status === 'ACTIVE') continue;
            const a = s.acting.find((x) => x.departmentId === d.id && x.position === 'HEAD');
            all.push({ nodeId: `vacant:dept:${d.id}:HEAD`, unit: { kind: 'DEPARTMENT', id: d.id, name: d.name }, position: 'HEAD', reason: head ? 'NOT_EFFECTIVE' : 'NONE', acting: a ? { delegationId: a.id, name: s.people.get(a.delegateMemberId)?.name ?? null } : null, path: [`company:${s.companyId}`, ...ancestorsOf(s, d.id).map((x) => `dept:${x}`), `dept:${d.id}`] });
        }
        for (const t of s.teams.values()) {
            if (!seesTeam(v, t.id) || t.status !== 'ACTIVE' || s.teamLead.has(t.id)) continue;
            const a = s.acting.find((x) => x.teamId === t.id && x.position === 'TEAM_LEAD');
            const deptPath = t.departmentId ? [...ancestorsOf(s, t.departmentId), t.departmentId].map((x) => `dept:${x}`) : [];
            all.push({ nodeId: `vacant:team:${t.id}:TEAM_LEAD`, unit: { kind: 'TEAM', id: t.id, name: t.name }, position: 'TEAM_LEAD', reason: 'NONE', acting: a ? { delegationId: a.id, name: s.people.get(a.delegateMemberId)?.name ?? null } : null, path: [`company:${s.companyId}`, ...deptPath, `team:${t.id}`] });
        }
        const limit = 30;
        const p = Math.max(1, page);
        return { items: all.slice((p - 1) * limit, p * limit), pagination: { page: p, limit, total: all.length, totalPages: Math.ceil(all.length / limit), hasNextPage: p * limit < all.length } };
    }

    /** GET /pending: proposed changes (open approval requests). Company Admins only: never shown as completed. */
    static async pending(v: ChartViewer, page = 1): Promise<ChartPage<ChartPending & { nodeIds: string[] }>> {
        if (!v.isAdmin) throw fail(403, 'Only Company Admins can view pending organization changes.', 'NOT_AUTHORIZED');
        const s = await structureOf(v.companyId);
        const all = s.pending.map((p) => ({
            requestId: p.requestId, number: p.number, requestType: p.requestType, status: p.status, title: p.title,
            nodeIds: [...p.departmentIds.filter((d) => s.depts.has(d)).map((d) => `dept:${d}`), ...p.teamIds.filter((t) => s.teams.has(t)).map((t) => `team:${t}`)],
        }));
        const limit = 30;
        const pg = Math.max(1, page);
        return { items: all.slice((pg - 1) * limit, pg * limit), pagination: { page: pg, limit, total: all.length, totalPages: Math.ceil(all.length / limit), hasNextPage: pg * limit < all.length } };
    }

    /**
     * GET /export: an authorized, privacy-safe flat export of the chart from a root (units, leaders,
     * acting leaders, vacancies and, for units whose people the viewer may list, all their active
     * members). No email, phone or internal ids. Employees (SELF scope) cannot export.
     *
     * ORG 12B: no artificial limit. Every unit at every depth and every member page is read; the rows
     * are returned in chunks (`offset`, `limit` up to EXPORT_CHUNK) with `total` and `nextOffset`, and
     * the CSV form streams every row. `truncated` is never set by a cap (kept for compatibility).
     */
    static async exportRows(v: ChartViewer, q: { rootId?: string | null; includeMembers?: boolean; offset?: number; limit?: number }): Promise<{ rows: ChartExportRow[]; truncated: boolean; total: number; offset: number; nextOffset: number | null; generatedAt: string; scope: ChartScope }> {
        const all = await this.allExportRows(v, q);
        const offset = Math.max(0, q.offset ?? 0);
        const limit = Math.max(1, Math.min(EXPORT_CHUNK, q.limit ?? EXPORT_CHUNK));
        const rows = all.rows.slice(offset, offset + limit);
        const next = offset + rows.length;
        return { rows, truncated: all.truncated, total: all.rows.length, offset, nextOffset: next < all.rows.length ? next : null, generatedAt: all.generatedAt, scope: v.scope };
    }

    /**
     * Every export row (used for the chunks and for the streamed CSV). ORG 12.1C: read-only, so the
     * organization structure and other lookups are read once for the whole export (withRequestReuse),
     * and every unit's people are read in a bounded number of queries (exportPeople).
     */
    static async allExportRows(v: ChartViewer, q: { rootId?: string | null; includeMembers?: boolean }): Promise<{ rows: ChartExportRow[]; truncated: boolean; generatedAt: string }> {
        if (v.scope === 'SELF') throw fail(403, 'Exporting the organization chart is available to Company Admins and leaders.', 'NOT_AUTHORIZED');
        return withRequestReuse(() => this.buildExportRows(v, q));
    }

    private static async buildExportRows(v: ChartViewer, q: { rootId?: string | null; includeMembers?: boolean }): Promise<{ rows: ChartExportRow[]; truncated: boolean; generatedAt: string }> {
        const graph = await this.hierarchy(v, { view: 'ORGANIZATION', rootId: q.rootId ?? null, filters: { status: 'ALL' }, unbounded: true });
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));
        const pathOf = (n: ChartNode): string => {
            const names: string[] = [];
            const seen = new Set<string>();
            let cur = n.parentId ? byId.get(n.parentId) : undefined;
            while (cur && !seen.has(cur.id)) { seen.add(cur.id); if (cur.type !== 'COMPANY') names.unshift(cur.label); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
            return names.join(' / ');
        };
        const rows: ChartExportRow[] = [];
        for (const n of graph.nodes) {
            if (n.type === 'COMPANY') continue;
            const isUnit = n.type === 'DEPARTMENT' || n.type === 'SUB_DEPARTMENT' || n.type === 'TEAM';
            rows.push({
                path: pathOf(n), unit: isUnit ? n.label : byId.get(n.parentId ?? '')?.label ?? '', unitType: isUnit ? n.type : byId.get(n.parentId ?? '')?.type ?? '',
                position: isUnit ? '' : n.type, name: isUnit ? '' : n.type === 'VACANT_POSITION' ? '(vacant)' : n.label, designation: n.person?.designation ?? '',
                membership: n.relation === 'SECONDARY_MEMBERSHIP' ? 'SECONDARY' : n.relation === 'PRIMARY_MEMBERSHIP' ? 'PRIMARY' : '',
                acting: n.acting ? `Acting${n.acting.forName ? ` for ${n.acting.forName}` : ''} until ${n.acting.endAt}` : '', status: n.status,
            });
        }
        if (q.includeMembers) {
            // ORG 12.1C: every unit's people in a bounded number of queries (instead of children() per
            // unit and page), with the same visibility rules, order and row content.
            const units = graph.nodes.filter((n) => (n.type === 'DEPARTMENT' || n.type === 'SUB_DEPARTMENT' || n.type === 'TEAM') && n.hasPeople && n.memberCount !== null);
            const people = await this.exportPeople(v, units.map((n) => n.id));
            for (const n of units) {
                const path = `${pathOf(n)}${pathOf(n) ? ' / ' : ''}${n.label}`;
                for (const p of people.get(n.id) ?? []) rows.push({ path, unit: n.label, unitType: n.type, position: p.type, name: p.label, designation: p.person?.designation ?? '', membership: p.relation === 'SECONDARY_MEMBERSHIP' ? 'SECONDARY' : 'PRIMARY', acting: '', status: p.status });
            }
        }
        return { rows, truncated: graph.truncated, generatedAt: new Date().toISOString() };
    }

    /**
     * ORG 12.1C: the people children() lists for each unit (all pages, active members, primary and
     * secondary), for many units at once. Queries: department rows (1), the viewer's own rows where they
     * see only themselves (≤1, plus 2–3 for their own person), teams (1), people (2 + 2) and designations
     * (≤2), whatever the number of units or people.
     */
    private static async exportPeople(v: ChartViewer, nodeIds: string[]): Promise<Map<string, ChartNode[]>> {
        const s = await structureOf(v.companyId);
        const cid = toOid(v.companyId);
        const out = new Map<string, ChartNode[]>();
        const deptIds: string[] = [];
        const teamIds: string[] = [];
        for (const nodeId of nodeIds) {
            if (nodeId.startsWith('dept:')) {
                const id = nodeId.slice(5);
                if (!s.depts.get(id) || !seesDept(v, id)) throw fail(404, 'Department not found', 'NODE_NOT_FOUND');
                deptIds.push(id);
            } else if (nodeId.startsWith('team:')) {
                const id = nodeId.split(':')[1];
                if (!s.teams.get(id) || !seesTeam(v, id)) throw fail(404, 'Team not found', 'NODE_NOT_FOUND');
                teamIds.push(id);
            } else {
                throw fail(404, 'Node not found', 'NODE_NOT_FOUND');
            }
        }

        // Departments the viewer sees people in: every active member row, in children()'s order.
        const fullDepts = deptIds.filter((id) => seesDeptPeople(v, id));
        const ownDepts = deptIds.filter((id) => !seesDeptPeople(v, id));
        const deptRows: any[] = fullDepts.length
            ? await DepartmentMembership.find({ companyId: cid, departmentId: { $in: fullDepts.map(toOid) }, organizationalPosition: 'MEMBER', status: 'ACTIVE' })
                .select('departmentId companyMemberId isPrimary status').sort({ departmentId: 1, isPrimary: -1, _id: 1 }).lean()
            : [];
        // Departments where the viewer sees only their own placement.
        const ownRows: any[] = ownDepts.length && v.companyMemberId
            ? await DepartmentMembership.find({ companyId: cid, departmentId: { $in: ownDepts.map(toOid) }, companyMemberId: toOid(v.companyMemberId), status: 'ACTIVE', organizationalPosition: 'MEMBER' }).select('departmentId isPrimary').lean()
            : [];
        const me = ownRows.length ? await this.personOf(v.companyId, v.companyMemberId!) : null;

        // Teams the viewer sees people in: members other than the lead and operators, in stored order.
        const peopleTeams = teamIds.filter((id) => seesTeamPeople(v, id));
        const teamDocs: any[] = peopleTeams.length ? await Team.find({ _id: { $in: peopleTeams.map(toOid) }, companyId: cid }).select('memberIds').lean() : [];
        const membersOfTeam = new Map<string, string[]>();
        for (const t of teamDocs) {
            const teamId = String(t._id);
            const leaders = new Set<string>([s.teamLead.get(teamId), ...(s.operators.get(teamId) ?? [])].filter(Boolean) as string[]);
            const leaderUsers = new Set([...leaders].map((m) => s.people.get(m)?.userId).filter(Boolean).map(String));
            const lead = s.teams.get(teamId)?.leadUserId;
            if (lead) leaderUsers.add(String(lead));
            membersOfTeam.set(teamId, ((t.memberIds ?? []) as unknown[]).map(String).filter((u) => !leaderUsers.has(u)));
        }

        const [byMember, byUser] = await Promise.all([
            peopleOf(v.companyId, { memberIds: deptRows.map((r) => String(r.companyMemberId)) }),
            peopleOf(v.companyId, { userIds: [...membersOfTeam.values()].flat() }),
        ]);
        const designations = await designationNames(v.companyId, [...byMember.byMember.values(), ...byUser.byUser.values()].map((p) => p.designationId));

        for (const r of deptRows) {
            const id = String(r.departmentId);
            const p = byMember.byMember.get(String(r.companyMemberId));
            if (!p) continue;
            const person = toChartPerson(p, designations);
            const nodeId = `dept:${id}`;
            const list = out.get(nodeId) ?? [];
            list.push(node(v, s, {
                id: `pos:dept:${id}:${person.companyMemberId}`, type: 'DEPARTMENT_MEMBER', label: person.name ?? 'Unnamed', subtitle: person.designation, unit: { kind: 'DEPARTMENT', id }, person,
                parentId: nodeId, depth: 1, relation: r.isPrimary ? 'PRIMARY_MEMBERSHIP' : 'SECONDARY_MEMBERSHIP', status: r.status === 'ACTIVE' ? person.status : r.status,
                badges: [...(r.isPrimary ? [] : ['SECONDARY']), ...(r.status === 'SUSPENDED' ? ['SUSPENDED'] : []), ...(v.companyMemberId === person.companyMemberId ? ['YOU'] : [])],
            }));
            out.set(nodeId, list);
        }
        if (me) {
            for (const r of ownRows) {
                const id = String(r.departmentId);
                const nodeId = `dept:${id}`;
                out.set(nodeId, [node(v, s, { id: `pos:dept:${id}:${me.companyMemberId}`, type: 'DEPARTMENT_MEMBER', label: me.name ?? 'You', subtitle: me.designation, unit: { kind: 'DEPARTMENT', id }, person: me, parentId: nodeId, depth: 1, relation: r.isPrimary ? 'PRIMARY_MEMBERSHIP' : 'SECONDARY_MEMBERSHIP', badges: ['YOU'] })]);
            }
        }
        for (const [teamId, userIds] of membersOfTeam) {
            const nodeId = `team:${teamId}`;
            out.set(nodeId, userIds.map((u) => byUser.byUser.get(u)).filter((p): p is Person => !!p && p.status !== 'REMOVED').map((p) => {
                const person = toChartPerson(p, designations);
                return node(v, s, {
                    id: `pos:team:${teamId}:${person.companyMemberId}`, type: 'TEAM_MEMBER', label: person.name ?? 'Unnamed', subtitle: person.designation, unit: { kind: 'TEAM', id: teamId }, person,
                    parentId: nodeId, depth: 1, relation: 'PRIMARY_MEMBERSHIP', status: person.status,
                    badges: [...(person.status !== 'ACTIVE' ? [person.status] : []), ...(v.companyMemberId === person.companyMemberId ? ['YOU'] : [])],
                });
            }));
        }
        return out;
    }

    /**
     * ORG 12B reference implementation: people read unit by unit, page by page, through children()
     * (about 4.5 queries per unit). Kept only to prove that allExportRows (batched) returns exactly the
     * same rows (tests/organization-chart-export.equivalence.test.ts). Not used by any endpoint.
     */
    static async allExportRowsPaged(v: ChartViewer, q: { rootId?: string | null; includeMembers?: boolean }): Promise<{ rows: ChartExportRow[]; truncated: boolean; generatedAt: string }> {
        if (v.scope === 'SELF') throw fail(403, 'Exporting the organization chart is available to Company Admins and leaders.', 'NOT_AUTHORIZED');
        const graph = await this.hierarchy(v, { view: 'ORGANIZATION', rootId: q.rootId ?? null, filters: { status: 'ALL' }, unbounded: true });
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));
        const pathOf = (n: ChartNode): string => {
            const names: string[] = [];
            const seen = new Set<string>();
            let cur = n.parentId ? byId.get(n.parentId) : undefined;
            while (cur && !seen.has(cur.id)) { seen.add(cur.id); if (cur.type !== 'COMPANY') names.unshift(cur.label); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
            return names.join(' / ');
        };
        const rows: ChartExportRow[] = [];
        for (const n of graph.nodes) {
            if (n.type === 'COMPANY') continue;
            const isUnit = n.type === 'DEPARTMENT' || n.type === 'SUB_DEPARTMENT' || n.type === 'TEAM';
            rows.push({
                path: pathOf(n), unit: isUnit ? n.label : byId.get(n.parentId ?? '')?.label ?? '', unitType: isUnit ? n.type : byId.get(n.parentId ?? '')?.type ?? '',
                position: isUnit ? '' : n.type, name: isUnit ? '' : n.type === 'VACANT_POSITION' ? '(vacant)' : n.label, designation: n.person?.designation ?? '',
                membership: n.relation === 'SECONDARY_MEMBERSHIP' ? 'SECONDARY' : n.relation === 'PRIMARY_MEMBERSHIP' ? 'PRIMARY' : '',
                acting: n.acting ? `Acting${n.acting.forName ? ` for ${n.acting.forName}` : ''} until ${n.acting.endAt}` : '', status: n.status,
            });
        }
        if (q.includeMembers) {
            for (const n of graph.nodes) {
                if (!(n.type === 'DEPARTMENT' || n.type === 'SUB_DEPARTMENT' || n.type === 'TEAM') || !n.hasPeople || n.memberCount === null) continue;
                const path = `${pathOf(n)}${pathOf(n) ? ' / ' : ''}${n.label}`;
                // Every page (100 people each) until the server says there is no next page.
                for (let page = 1; ; page++) {
                    const res = await this.children(v, n.id, { page, limit: 100, filters: { status: 'ACTIVE', membership: 'ALL' } });
                    for (const p of res.people.items) rows.push({ path, unit: n.label, unitType: n.type, position: p.type, name: p.label, designation: p.person?.designation ?? '', membership: p.relation === 'SECONDARY_MEMBERSHIP' ? 'SECONDARY' : 'PRIMARY', acting: '', status: p.status });
                    if (!res.people.pagination.hasNextPage || res.people.items.length === 0) break;
                }
            }
        }
        return { rows, truncated: graph.truncated, generatedAt: new Date().toISOString() };
    }
}

/** CSV with a header; formula-like cells are neutralised (spreadsheet injection). */
export function toCsv(rows: ChartExportRow[], note: string): string {
    const cols: (keyof ChartExportRow)[] = ['path', 'unit', 'unitType', 'position', 'name', 'designation', 'membership', 'acting', 'status'];
    const cell = (v: string) => {
        const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
        return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    return [`# ${note}`, cols.join(','), ...rows.map((r) => cols.map((c) => cell(String(r[c] ?? ''))).join(','))].join('\n');
}

export default OrganizationChartService;
