/**
 * My Department and My Team: the units a person leads, with their teams and people. Read only.
 *
 * Who leads what comes from the organization chart (resolveChartViewer): active heads and assistant
 * heads, team leads and operators, and acting leaders while their delegation is in force. It is read
 * on every request, so an assignment, transfer, new team or removal counts at once. A job title or a
 * system role gives nothing here.
 *
 *   department leaders  their departments with all sub-departments, teams and people
 *   team leaders        their own teams only
 *   Company Admins      every unit of the company
 *
 * Anything else is reported as not found, and no contact data is ever returned.
 */
import { fail } from '../department-management.service';
import { DepartmentMembership } from '../department-membership.model';
import { memoizeInRequest } from '../../access-control/access-context';
import { Team } from '../../teams/team.model';
import { designationNames, peopleOf, type Person } from '../../teams/organization/team-organization.queries';
import { type ChartViewer, descendantsOf, resolveChartViewer, type Structure, structureOf, toChartPerson } from '../chart/org-chart.service';
import type { ChartPerson } from '../chart/org-chart.types';

export type UnitKind = 'departments' | 'teams';
export type UnitPosition = 'HEAD' | 'ASSISTANT_HEAD' | 'TEAM_LEAD' | 'TEAM_OPERATOR' | 'MEMBER';
export const RANK: Record<UnitPosition, number> = { HEAD: 0, ASSISTANT_HEAD: 1, TEAM_LEAD: 2, TEAM_OPERATOR: 3, MEMBER: 4 };

interface UnitRole { position: UnitPosition; unitId: string; unitName: string; acting: boolean }
export interface UnitMember extends ChartPerson { position: UnitPosition; roles: UnitRole[]; teams: { id: string; name: string }[]; departments: { id: string; name: string }[] }
export interface MemberQuery { search?: string; teamId?: string; position?: UnitPosition; status?: 'ACTIVE' | 'SUSPENDED'; withoutTeam?: boolean; page: number; limit: number }

const departmentNotFound = () => fail(404, 'Department not found', 'UNIT_NOT_FOUND');
const teamNotFound = () => fail(404, 'Team not found', 'UNIT_NOT_FOUND');
const listed = (p: Person | undefined): p is Person => !!p && p.memberType !== 'CLIENT' && (p.status === 'ACTIVE' || p.status === 'SUSPENDED');

function rolesOf(s: Structure, departments: string[], teams: string[]): Map<string, UnitRole[]> {
    const roles = new Map<string, UnitRole[]>();
    const add = (memberId: string, role: UnitRole) => {
        const own = roles.get(memberId) ?? [];
        if (!own.some((r) => r.unitId === role.unitId && r.position === role.position)) roles.set(memberId, [...own, role]);
    };
    for (const id of departments) {
        const unit = { unitId: id, unitName: s.depts.get(id)!.name, acting: false };
        const head = s.heads.get(id);
        if (head) add(head.memberId, { position: 'HEAD', ...unit });
        for (const m of s.assistants.get(id) ?? []) add(m, { position: 'ASSISTANT_HEAD', ...unit });
    }
    for (const id of teams) {
        const unit = { unitId: id, unitName: s.teams.get(id)!.name, acting: false };
        const lead = s.teamLead.get(id);
        if (lead) add(lead, { position: 'TEAM_LEAD', ...unit });
        for (const m of s.operators.get(id) ?? []) add(m, { position: 'TEAM_OPERATOR', ...unit });
    }
    for (const a of s.acting) {
        const name = a.departmentId && departments.includes(a.departmentId) ? s.depts.get(a.departmentId)!.name
            : a.teamId && teams.includes(a.teamId) ? s.teams.get(a.teamId)!.name : null;
        if (name) add(a.delegateMemberId, { position: a.position as UnitPosition, unitId: (a.departmentId ?? a.teamId)!, unitName: name, acting: true });
    }
    return roles;
}

/** Everyone of the given departments and teams, once each, leaders first. */
async function peopleIn(s: Structure, departments: string[], teams: string[]): Promise<UnitMember[]> {
    const [seats, teamRows] = await Promise.all([
        DepartmentMembership.find({ companyId: s.companyId, departmentId: { $in: departments }, status: 'ACTIVE' }).select('departmentId companyMemberId').lean(),
        Team.find({ _id: { $in: teams }, companyId: s.companyId }).select('leadId memberIds').lean(),
    ]);
    const roles = rolesOf(s, departments, teams);
    const found = await peopleOf(s.companyId, {
        memberIds: [...seats.map((r) => r.companyMemberId), ...roles.keys()],
        userIds: teamRows.flatMap((t) => [t.leadId, ...(t.memberIds ?? [])]),
    });
    const titles = await designationNames(s.companyId, [...found.byMember.values()].map((p) => p.designationId));
    const members = new Map<string, UnitMember>();
    const entry = (p: Person | undefined) => {
        if (!listed(p)) return null;
        let m = members.get(p.companyMemberId);
        if (!m) {
            const own = (roles.get(p.companyMemberId) ?? []).sort((a, b) => RANK[a.position] - RANK[b.position]);
            members.set(p.companyMemberId, m = { ...toChartPerson(p, titles), position: own[0]?.position ?? 'MEMBER', roles: own, teams: [], departments: [] });
        }
        return m;
    };
    for (const r of seats) {
        const d = s.depts.get(String(r.departmentId));
        if (d) entry(found.byMember.get(String(r.companyMemberId)))?.departments.push({ id: d.id, name: d.name });
    }
    for (const t of teamRows) {
        const team = s.teams.get(String(t._id))!;
        for (const user of new Set([t.leadId, ...(t.memberIds ?? [])].filter(Boolean).map(String))) entry(found.byUser.get(user))?.teams.push({ id: team.id, name: team.name });
    }
    for (const id of roles.keys()) entry(found.byMember.get(id));
    return [...members.values()].sort((a, b) => RANK[a.position] - RANK[b.position] || (a.name ?? '').localeCompare(b.name ?? '') || a.companyMemberId.localeCompare(b.companyMemberId));
}

const teamsOf = (s: Structure, departments: Iterable<string>) => [...departments].flatMap((id) => s.teamsByDept.get(id) ?? []);
const leadersOf = (people: UnitMember[], unitId: string, position: UnitPosition) =>
    people.flatMap((p) => p.roles.filter((r) => r.unitId === unitId && r.position === position).map((r) => ({
        companyMemberId: p.companyMemberId, userId: p.userId, name: p.name, avatar: p.avatar, designation: p.designation, status: p.status, acting: r.acting,
    })));

function teamView(s: Structure, people: UnitMember[], id: string) {
    const t = s.teams.get(id)!;
    const members = people.filter((p) => p.teams.some((x) => x.id === id));
    return {
        id, name: t.name, code: t.code, status: t.status,
        department: t.departmentId ? { id: t.departmentId, name: s.depts.get(t.departmentId)!.name } : null,
        leads: leadersOf(people, id, 'TEAM_LEAD'), operators: leadersOf(people, id, 'TEAM_OPERATOR'),
        memberCount: members.length, faces: members.slice(0, 5).map((p) => ({ companyMemberId: p.companyMemberId, name: p.name, avatar: p.avatar })),
    };
}

function pageOf(people: UnitMember[], q: MemberQuery) {
    const text = q.search?.trim().toLowerCase();
    const rows = people.filter((p) => (!q.teamId || p.teams.some((t) => t.id === q.teamId) || p.roles.some((r) => r.unitId === q.teamId))
        && (!q.status || p.status === q.status) && (!q.withoutTeam || !p.teams.length)
        && (!q.position || (q.position === 'MEMBER' ? p.position === 'MEMBER' : p.roles.some((r) => r.position === q.position)))
        && (!text || [p.name, p.designation].some((v) => v?.toLowerCase().includes(text))));
    const total = rows.length;
    return { items: rows.slice((q.page - 1) * q.limit, q.page * q.limit), pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) } };
}

export class OrganizationUnitService {
    /** The units the caller leads. Always answers: empty for everyone else. */
    static async access(userId: string, companyId: string) {
        const viewer = await resolveChartViewer(userId, companyId);
        if (viewer.scope !== 'LEADER') return { departments: [], teams: [] };
        const s = await structureOf(companyId);
        const me = viewer.companyMemberId!;
        const departments = [...viewer.ledDepts].filter((id) => s.depts.has(id));
        const teams = [...viewer.ledTeams].filter((id) => s.teams.has(id));
        const roles = (rolesOf(s, departments, teams).get(me) ?? []).sort((a, b) => RANK[a.position] - RANK[b.position]);
        const unit = (id: string, name: string) => { const r = roles.find((x) => x.unitId === id); return { id, name, position: r?.position ?? 'MEMBER', acting: r?.acting ?? false }; };
        const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
        return {
            departments: departments.map((id) => unit(id, s.depts.get(id)!.name)).sort(byName),
            teams: teams.map((id) => unit(id, s.teams.get(id)!.name)).sort(byName),
        };
    }

    private static async departmentScope(viewer: ChartViewer, id: string) {
        const s = await structureOf(viewer.companyId);
        if (!s.depts.has(id) || (viewer.peopleDepts !== null && !viewer.peopleDepts.has(id))) throw departmentNotFound();
        const departments = [...descendantsOf(s, [id])];
        const teams = teamsOf(s, departments);
        const people = await memoizeInRequest(`unit-people:${viewer.companyId}:${id}`, () => peopleIn(s, departments, teams));
        return { s, departments, teams, people };
    }

    private static async teamScope(viewer: ChartViewer, id: string) {
        const s = await structureOf(viewer.companyId);
        if (!s.teams.has(id) || (viewer.peopleTeams !== null && !viewer.peopleTeams.has(id))) throw teamNotFound();
        return { s, people: await memoizeInRequest(`unit-team:${viewer.companyId}:${id}`, () => peopleIn(s, [], [id])) };
    }

    /** The people and teams of one unit the viewer leads. An id outside their reach is a 404. */
    static async unit(viewer: ChartViewer, kind: UnitKind, id: string) {
        const { s, people, teams } = kind === 'departments' ? await this.departmentScope(viewer, id) : { ...await this.teamScope(viewer, id), teams: [id] };
        return { people, teams: teams.map((t) => ({ id: t, name: s.teams.get(t)!.name, status: s.teams.get(t)!.status })) };
    }

    static async department(viewer: ChartViewer, id: string) {
        const { s, departments, teams, people } = await this.departmentScope(viewer, id);
        const d = s.depts.get(id)!;
        const views = teams.map((t) => teamView(s, people, t));
        const inTree = new Set(departments);
        return {
            department: { id, name: d.name, code: d.code, status: d.status, parent: d.parentId && (viewer.peopleDepts === null || viewer.peopleDepts.has(d.parentId)) ? { id: d.parentId, name: s.depts.get(d.parentId)!.name } : null },
            heads: leadersOf(people, id, 'HEAD'), assistants: leadersOf(people, id, 'ASSISTANT_HEAD'),
            subDepartments: departments.filter((x) => x !== id).map((x) => {
                const sub = s.depts.get(x)!;
                const tree = descendantsOf(s, [x]);
                return {
                    id: x, name: sub.name, status: sub.status, heads: leadersOf(people, x, 'HEAD'), teamCount: teams.filter((t) => tree.has(s.teams.get(t)!.departmentId!)).length,
                    memberCount: people.filter((p) => p.departments.some((y) => tree.has(y.id)) || p.teams.some((y) => tree.has(s.teams.get(y.id)?.departmentId ?? ''))).length,
                };
            }),
            teams: views,
            totals: {
                people: people.length, active: people.filter((p) => p.status === 'ACTIVE').length, teams: views.length, subDepartments: inTree.size - 1,
                leaders: people.filter((p) => p.roles.some((r) => r.position === 'TEAM_LEAD' || r.position === 'TEAM_OPERATOR')).length,
                teamsWithoutLead: views.filter((t) => t.status === 'ACTIVE' && !t.leads.length).length,
                withoutTeam: people.filter((p) => !p.teams.length && p.position === 'MEMBER').length,
            },
        };
    }

    static async departmentMembers(viewer: ChartViewer, id: string, q: MemberQuery) {
        const { people, teams } = await this.departmentScope(viewer, id);
        if (q.teamId && !teams.includes(q.teamId)) throw teamNotFound();
        return pageOf(people, q);
    }

    static async team(viewer: ChartViewer, id: string) {
        const { s, people } = await this.teamScope(viewer, id);
        return { team: teamView(s, people, id) };
    }

    static async teamMembers(viewer: ChartViewer, id: string, q: MemberQuery) {
        return pageOf((await this.teamScope(viewer, id)).people, { ...q, teamId: undefined });
    }
}
