/**
 * Membership management (ORG 7C / 7D / 7J): add, change primary, convert, suspend, reactivate, end,
 * and bulk assignment of department memberships. Company Admins only.
 *
 * One plan, two uses (as ORG 6 transfers): `preview` builds the plan from the current state and
 * reports dependencies (teams, leadership, reporting, projects, tasks), the explicit resolutions
 * the change needs, and the person's organization permission impact; `apply` rebuilds the same
 * plan inside the company transaction (DepartmentManagementService.inCompanyTransaction), refuses
 * when the preview's basis moved (STALE_PREVIEW) or anything blocks, then writes every change, its
 * history (DepartmentMembershipEvent) and the new Department.membershipVersion together.
 *
 * Never changed here: projects, tasks, system roles, individual permission grants / revocations,
 * memberships the change does not name. Team memberships change only when the admin chose
 * `teams: 'END'`, through the ORG 6 team primitives (positions, reporting, lead vacancy).
 * Leadership is never kept through a suspended or ended membership and never restored on reactivation.
 */
import { ClientSession } from 'mongoose';
import { randomUUID } from 'crypto';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { TeamOrganizationService } from '../../teams/organization/team-organization.service';
import { peopleOf, Person, statusOfTeam, structureOf } from '../../teams/organization/team-organization.queries';
import { Project, ProjectInCharge, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Task } from '../../tasks/task.model';
import { DepartmentMembership } from '../department-membership.model';
import { Department } from '../department.model';
import { DepartmentManagementService, fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { buildPaths, holdGeneral, resolveOrg } from '../permissions/org-permission-resolver';
import { ORG_EDITABLE_PERMISSIONS, resolveOptionsFor, widestScope } from '../permissions/org-permission-catalogue';
import { scopeRank } from '../permissions/org-permission.types';
import type { OrgPath, PolicySet } from '../permissions/org-permission.types';
import type { PermissionImpact, TransferIssue } from '../transfers/org-transfer.types';
import { MembershipEvent, MembershipEventAction } from './membership-event.model';
import { bumpMembershipVersions } from './membership-version';
import { departmentTree, DeptNode, pathOf, personRefOf, teamLinksOf, toOid } from './membership.queries';
import type {
    BulkEntryCode, BulkMembershipEntry, BulkMembershipInput, BulkMembershipPreview, BulkPreviewFilter, MembershipBasis, MembershipChange, MembershipDependencies,
    MembershipPreview, MembershipResolution, MembershipStatus, MembershipView, TeamLinkView,
} from './membership.types';

const PENDING_TASK = /^(COMPLETED|DONE|CLOSED|RESOLVED|CANCELLED|CANCELED)$/i;
const BULK_PAGE = 50;
const blocking = (code: string, message: string): TransferIssue => ({ code, severity: 'BLOCKING', message, companyMemberId: null });
const warning = (code: string, message: string): TransferIssue => ({ code, severity: 'WARNING', message, companyMemberId: null });
const info = (code: string, message: string): TransferIssue => ({ code, severity: 'INFO', message, companyMemberId: null });
const isLeader = (position: string | null | undefined) => position === 'HEAD' || position === 'ASSISTANT_HEAD';
const POSITION_WORDS: Record<string, string> = { HEAD: 'department head', ASSISTANT_HEAD: 'assistant head', MEMBER: 'member' };

interface Row { id: string; departmentId: string; isPrimary: boolean; position: string; status: MembershipStatus; version: number; startDate: Date | null; suspendedAt: Date | null; endDate: Date | null; assignedBy: string | null; changeReason: string | null }

interface State {
    companyId: string;
    person: Person;
    designation: string | null;
    rows: Row[];
    tree: Map<string, DeptNode>;
    teams: TeamLinkView[];
    rawTeams: any[];
    /** ORG 8A: departments whose membership ENDED (latest end date), for the before/after impact. */
    ended: Map<string, Date>;
    /** ORG 8A: when the person joined each team (TeamMembership.startDate). */
    teamStartDates: Map<string, Date>;
}

/** ORG 8A: ENDED memberships → latest end date per department (as OrgPermissionEngine.paths reads them). */
function endedMapOf(docs: any[]): Map<string, Date> {
    const ended = new Map<string, Date>();
    for (const m of docs) {
        if (m.status !== 'ENDED' || !m.endDate) continue;
        const id = String(m.departmentId);
        const at = new Date(m.endDate);
        if (!ended.has(id) || ended.get(id)!.getTime() < at.getTime()) ended.set(id, at);
    }
    return ended;
}

const rowOf = (m: any): Row => ({
    id: String(m._id), departmentId: String(m.departmentId), isPrimary: Boolean(m.isPrimary), position: String(m.organizationalPosition ?? 'MEMBER'),
    status: m.status, version: m.version ?? 0, startDate: m.startDate ?? null, suspendedAt: m.suspendedAt ?? null, endDate: m.endDate ?? null,
    assignedBy: m.assignedBy ? String(m.assignedBy) : null, changeReason: m.changeReason ?? null,
});

type Op =
    | { t: 'CREATE'; departmentId: string; primary: boolean; action: MembershipEventAction }
    | { t: 'SET_PRIMARY'; membershipId: string; isPrimary: boolean; action: MembershipEventAction }
    | { t: 'SET_STATUS'; membershipId: string; status: MembershipStatus; resetPosition: boolean; action: MembershipEventAction }
    | { t: 'END_LEADERSHIP'; membershipId: string; departmentId: string; from: string }
    | { t: 'LEAVE_TEAM'; teamId: string };

interface Plan {
    kind: MembershipChange['kind'];
    summary: string;
    ops: Op[];
    issues: TransferIssue[];
    required: string[];
    departmentIds: string[];
    affectedTeams: Array<TeamLinkView & { resolution: 'KEEP' | 'END' | null }>;
}

export class MembershipService {
    // ── State ──────────────────────────────────────────────────────────────────

    static async load(companyId: string, companyMemberId: string, session?: ClientSession): Promise<State> {
        if (!isObjectId(companyMemberId)) throw fail(404, 'Employee not found', 'MEMBER_NOT_FOUND');
        const people = await peopleOf(companyId, { memberIds: [companyMemberId] });
        const person = people.byMember.get(companyMemberId);
        if (!person) throw fail(404, 'Employee not found', 'MEMBER_NOT_FOUND');
        // ORG 8A: ENDED memberships too (one indexed query), so the impact sees what enforcement sees.
        const q = DepartmentMembership.find({ companyId: toOid(companyId), companyMemberId: toOid(companyMemberId) });
        if (session) q.session(session);
        const [docs, tree] = await Promise.all([q.lean(), departmentTree(companyId, session)]);
        const { links, raw } = await teamLinksOf(companyId, person, tree, session);
        return {
            companyId, person, designation: null, tree, teams: links, rawTeams: raw,
            rows: (docs as any[]).filter((m) => m.status === 'ACTIVE' || m.status === 'SUSPENDED').map(rowOf),
            ended: endedMapOf(docs as any[]),
            teamStartDates: new Map(links.filter((l) => l.since).map((l) => [l.teamId, new Date(l.since!)])),
        };
    }

    /**
     * ORG 8A: the impact state of many people at once (bulk preview): a fixed number of queries
     * (people, memberships, departments, teams, team positions), never one set per person.
     * Team links carry what the impact needs (team, department, position, status), not display names.
     */
    static async loadMany(companyId: string, companyMemberIds: string[], session?: ClientSession): Promise<Map<string, State>> {
        const out = new Map<string, State>();
        const ids = [...new Set(companyMemberIds.filter(isObjectId))];
        if (!ids.length) return out;
        const company = toOid(companyId);
        const people = await peopleOf(companyId, { memberIds: ids });
        const persons = [...people.byMember.values()];
        if (!persons.length) return out;
        const mq = DepartmentMembership.find({ companyId: company, companyMemberId: { $in: persons.map((p) => toOid(p.companyMemberId)) } })
            .select('departmentId companyMemberId isPrimary status organizationalPosition version startDate suspendedAt endDate assignedBy changeReason');
        const userOids = persons.map((p) => toOid(p.userId));
        const tq = Team.find({ companyId: company, isArchived: { $ne: true }, $or: [{ leadId: { $in: userOids } }, { memberIds: { $in: userOids } }] })
            .select('name leadId memberIds organizationDepartmentId isActive isArchived projectIds');
        if (session) { mq.session(session); tq.session(session); }
        const [memberships, tree, teams] = await Promise.all([mq.lean(), departmentTree(companyId, session), tq.lean()]);
        const rq = TeamMembership.find({ companyId: company, teamId: { $in: (teams as any[]).map((t) => t._id) }, status: 'ACTIVE' })
            .select('teamId userId companyMemberId position startDate status');
        if (session) rq.session(session);
        const records: any[] = (teams as any[]).length ? await rq.lean() : [];
        const recordsByTeam = new Map<string, any[]>();
        for (const r of records) (recordsByTeam.get(String(r.teamId)) ?? recordsByTeam.set(String(r.teamId), []).get(String(r.teamId))!).push(r);
        const structures = new Map((teams as any[]).map((t) => [String(t._id), structureOf(t, recordsByTeam.get(String(t._id)) ?? [])]));
        const docsByMember = new Map<string, any[]>();
        for (const m of memberships as any[]) (docsByMember.get(String(m.companyMemberId)) ?? docsByMember.set(String(m.companyMemberId), []).get(String(m.companyMemberId))!).push(m);
        for (const person of persons) {
            const links: TeamLinkView[] = [];
            const rawTeams: any[] = [];
            const starts = new Map<string, Date>();
            for (const t of teams as any[]) {
                const st = structures.get(String(t._id))!;
                const position = st.leadUserId === person.userId ? 'TEAM_LEAD' : st.operatorUserIds.includes(person.userId) ? 'TEAM_OPERATOR' : st.memberUserIds.includes(person.userId) ? 'TEAM_MEMBER' : null;
                if (!position) continue;
                const record = st.recordByUser.get(person.userId);
                if (record?.startDate) starts.set(String(t._id), new Date(record.startDate));
                const departmentId = t.organizationDepartmentId ? String(t.organizationDepartmentId) : null;
                rawTeams.push(t);
                links.push({
                    teamId: String(t._id), teamName: t.name, teamStatus: statusOfTeam(t), departmentId, departmentName: departmentId ? tree.get(departmentId)?.name ?? null : null,
                    position, reportsTo: null, reportsFromCount: 0, since: record?.startDate ? new Date(record.startDate).toISOString() : null,
                });
            }
            const docs = docsByMember.get(person.companyMemberId) ?? [];
            out.set(person.companyMemberId, {
                companyId, person, designation: null, tree, teams: links, rawTeams,
                rows: docs.filter((m) => m.status === 'ACTIVE' || m.status === 'SUSPENDED').map(rowOf),
                ended: endedMapOf(docs), teamStartDates: starts,
            });
        }
        return out;
    }

    private static deptName(state: State, id: string) { return state.tree.get(id)?.name ?? 'Department'; }

    private static personIssue(person: Person): TransferIssue | null {
        if (person.memberType === 'CLIENT') return blocking('MEMBER_NOT_ELIGIBLE', 'Client accounts do not belong to departments.');
        if (person.issue === 'MEMBER_SUSPENDED') return blocking('MEMBER_SUSPENDED', `${person.name ?? 'This employee'} is suspended. Suspended employees cannot be assigned to departments.`);
        if (person.issue) return blocking('MEMBER_NOT_ELIGIBLE', `${person.name ?? 'This employee'} is not an active employee.`);
        return null;
    }

    // ── Planning ───────────────────────────────────────────────────────────────

    /** Dependencies of a membership that is suspended or ended, and the ops its resolution implies. */
    private static dependentOps(state: State, row: Row, resolution: MembershipResolution | undefined, plan: Plan) {
        const name = this.deptName(state, row.departmentId);
        const teams = state.teams.filter((t) => t.departmentId === row.departmentId);
        if (teams.length) {
            if (!resolution?.teams) plan.required.push('teams');
            for (const t of teams) plan.affectedTeams.push({ ...t, resolution: resolution?.teams ?? null });
            if (resolution?.teams === 'END') {
                for (const t of teams) plan.ops.push({ t: 'LEAVE_TEAM', teamId: t.teamId });
            } else if (resolution?.teams === 'KEEP') {
                plan.issues.push(info('TEAMS_KEPT', `${state.person.name ?? 'They'} stay in ${teams.length} team${teams.length === 1 ? '' : 's'} of ${name}; access that came from the ${name} department stops.`));
                const leads = teams.filter((t) => t.position === 'TEAM_LEAD');
                if (leads.length) plan.issues.push(warning('TEAM_LEAD_KEPT', `${state.person.name ?? 'They'} keep leading ${leads.map((t) => t.teamName).join(', ')} without an active ${name} membership.`));
            }
        }
        if (row.status === 'ACTIVE' && isLeader(row.position)) {
            if (resolution?.leadership !== 'END') {
                plan.required.push('leadership');
                plan.issues.push(blocking('LEADERSHIP_RESOLUTION_REQUIRED', `${state.person.name ?? 'This employee'} is the ${POSITION_WORDS[row.position]} of ${name}. Confirm that this leadership ends.`));
            } else {
                plan.ops.push({ t: 'END_LEADERSHIP', membershipId: row.id, departmentId: row.departmentId, from: row.position });
            }
        }
        if (row.isPrimary && row.status === 'ACTIVE') {
            const others = state.rows.filter((r) => r.id !== row.id && r.status === 'ACTIVE');
            if (others.length) {
                if (resolution?.replacementPrimaryMembershipId === undefined) {
                    plan.required.push('replacementPrimaryMembershipId');
                    plan.issues.push(blocking('PRIMARY_REPLACEMENT_REQUIRED', `${name} is the primary department. Choose the new primary department (or none).`));
                } else if (resolution.replacementPrimaryMembershipId) {
                    const next = others.find((r) => r.id === resolution.replacementPrimaryMembershipId);
                    if (!next) plan.issues.push(blocking('INVALID_REPLACEMENT', 'The new primary department must be one of their other active departments.'));
                    else return { promote: next };
                }
            }
        }
        return { promote: null as Row | null };
    }

    static plan(state: State, change: MembershipChange): Plan {
        const plan: Plan = { kind: change.kind, summary: '', ops: [], issues: [], required: [], departmentIds: [], affectedTeams: [] };
        const who = state.person.name ?? 'Employee';
        const personProblem = this.personIssue(state.person);
        const rowById = (id: string) => state.rows.find((r) => r.id === id);
        const activePrimary = state.rows.find((r) => r.status === 'ACTIVE' && r.isPrimary) ?? null;
        const deptUsable = (id: string): TransferIssue | null => {
            const d = state.tree.get(id);
            if (!d) return blocking('DEPARTMENT_NOT_FOUND', 'Department not found.');
            if (d.status !== 'ACTIVE') return blocking('DEPARTMENT_NOT_ACTIVE', `${d.name} is ${d.status === 'ARCHIVED' ? 'archived' : 'inactive'}. Only active departments take members.`);
            return null;
        };

        switch (change.kind) {
            case 'ADD': {
                if (personProblem) plan.issues.push(personProblem);
                const wanted = [...new Map(change.departments.map((d) => [d.departmentId, d])).values()];
                const primaries = wanted.filter((d) => d.primary);
                if (primaries.length > 1) plan.issues.push(blocking('ONE_PRIMARY', 'Only one department can be primary.'));
                if (primaries.length && activePrimary) plan.issues.push(blocking('HAS_PRIMARY', `${who} already has a primary department (${this.deptName(state, activePrimary.departmentId)}). Use Change primary department.`));
                for (const d of wanted) {
                    const problem = deptUsable(d.departmentId);
                    if (problem) { plan.issues.push(problem); continue; }
                    const existing = state.rows.find((r) => r.departmentId === d.departmentId);
                    if (existing?.status === 'ACTIVE') { plan.issues.push(blocking('DUPLICATE_MEMBERSHIP', `${who} already belongs to ${this.deptName(state, d.departmentId)}.`)); continue; }
                    if (existing?.status === 'SUSPENDED') { plan.issues.push(blocking('SUSPENDED_EXISTS', `${who}'s membership in ${this.deptName(state, d.departmentId)} is suspended. Reactivate it instead.`)); continue; }
                    plan.ops.push({ t: 'CREATE', departmentId: d.departmentId, primary: Boolean(d.primary), action: d.primary ? 'PRIMARY_ASSIGNED' : 'SECONDARY_ADDED' });
                    plan.departmentIds.push(d.departmentId);
                }
                const names = wanted.map((d) => this.deptName(state, d.departmentId));
                plan.summary = primaries.length && wanted.length === 1 ? `Assign ${names[0]} as ${who}'s primary department` : `Add ${who} to ${names.join(', ')}`;
                if (!activePrimary && !primaries.length && wanted.length) plan.issues.push(info('NO_PRIMARY', `${who} has no primary department. These memberships are secondary.`));
                break;
            }
            case 'CHANGE_PRIMARY': {
                if (personProblem) plan.issues.push(personProblem);
                const target = state.rows.find((r) => r.departmentId === change.departmentId);
                const problem = deptUsable(change.departmentId);
                if (problem) plan.issues.push(problem);
                if (target?.status === 'SUSPENDED') plan.issues.push(blocking('SUSPENDED_EXISTS', `${who}'s membership in ${this.deptName(state, change.departmentId)} is suspended. Reactivate it first.`));
                if (target?.isPrimary && target.status === 'ACTIVE') plan.issues.push(blocking('ALREADY_PRIMARY', `${this.deptName(state, change.departmentId)} is already the primary department.`));
                if (activePrimary && activePrimary.departmentId !== change.departmentId) {
                    plan.departmentIds.push(activePrimary.departmentId);
                    if (change.previousPrimary === 'END') {
                        this.dependentOps(state, activePrimary, { ...change.resolution, replacementPrimaryMembershipId: null }, plan);
                        plan.ops.push({ t: 'SET_STATUS', membershipId: activePrimary.id, status: 'ENDED', resetPosition: false, action: 'MEMBERSHIP_ENDED' });
                    } else {
                        plan.ops.push({ t: 'SET_PRIMARY', membershipId: activePrimary.id, isPrimary: false, action: 'CONVERTED_TO_SECONDARY' });
                    }
                }
                if (target && target.status === 'ACTIVE') plan.ops.push({ t: 'SET_PRIMARY', membershipId: target.id, isPrimary: true, action: 'PRIMARY_CHANGED' });
                else if (!target) plan.ops.push({ t: 'CREATE', departmentId: change.departmentId, primary: true, action: activePrimary ? 'PRIMARY_CHANGED' : 'PRIMARY_ASSIGNED' });
                plan.departmentIds.push(change.departmentId);
                plan.summary = activePrimary
                    ? `Change ${who}'s primary department from ${this.deptName(state, activePrimary.departmentId)} to ${this.deptName(state, change.departmentId)}${change.previousPrimary === 'END' ? ` and end the ${this.deptName(state, activePrimary.departmentId)} membership` : ''}`
                    : `Assign ${this.deptName(state, change.departmentId)} as ${who}'s primary department`;
                break;
            }
            case 'CONVERT_TO_SECONDARY': {
                const row = rowById(change.membershipId);
                if (!row || row.status !== 'ACTIVE' || !row.isPrimary) { plan.issues.push(blocking('NOT_PRIMARY', 'This membership is not the active primary department.')); break; }
                plan.departmentIds.push(row.departmentId);
                plan.ops.push({ t: 'SET_PRIMARY', membershipId: row.id, isPrimary: false, action: 'CONVERTED_TO_SECONDARY' });
                if (change.replacementPrimaryMembershipId) {
                    const next = state.rows.find((r) => r.id === change.replacementPrimaryMembershipId && r.status === 'ACTIVE' && r.id !== row.id);
                    if (!next) plan.issues.push(blocking('INVALID_REPLACEMENT', 'The new primary department must be one of their other active departments.'));
                    else { plan.ops.push({ t: 'SET_PRIMARY', membershipId: next.id, isPrimary: true, action: 'PRIMARY_CHANGED' }); plan.departmentIds.push(next.departmentId); }
                } else {
                    plan.issues.push(info('NO_PRIMARY', `${who} will have no primary department.`));
                }
                plan.summary = `Make ${this.deptName(state, row.departmentId)} a secondary department of ${who}`;
                break;
            }
            case 'SUSPEND':
            case 'END': {
                const row = rowById(change.membershipId);
                if (!row) { plan.issues.push(blocking('MEMBERSHIP_NOT_FOUND', 'This membership was not found or has already ended.')); break; }
                if (change.kind === 'SUSPEND' && row.status !== 'ACTIVE') { plan.issues.push(blocking('NOT_ACTIVE', 'Only active memberships can be suspended.')); break; }
                plan.departmentIds.push(row.departmentId);
                const { promote } = row.status === 'ACTIVE' ? this.dependentOps(state, row, change.resolution, plan) : { promote: null };
                if (row.isPrimary) plan.ops.push({ t: 'SET_PRIMARY', membershipId: row.id, isPrimary: false, action: change.kind === 'SUSPEND' ? 'MEMBERSHIP_SUSPENDED' : 'MEMBERSHIP_ENDED' });
                plan.ops.push({ t: 'SET_STATUS', membershipId: row.id, status: change.kind === 'SUSPEND' ? 'SUSPENDED' : 'ENDED', resetPosition: false, action: change.kind === 'SUSPEND' ? 'MEMBERSHIP_SUSPENDED' : 'MEMBERSHIP_ENDED' });
                if (promote) { plan.ops.push({ t: 'SET_PRIMARY', membershipId: promote.id, isPrimary: true, action: 'PRIMARY_CHANGED' }); plan.departmentIds.push(promote.departmentId); }
                plan.summary = `${change.kind === 'SUSPEND' ? 'Suspend' : 'End'} ${who}'s membership in ${this.deptName(state, row.departmentId)}`;
                if (change.kind === 'SUSPEND') plan.issues.push(info('SUSPENSION_GIVES_NOTHING', 'A suspended membership gives no access. Reactivating it restores a member position only, never leadership.'));
                break;
            }
            case 'REACTIVATE': {
                if (personProblem) plan.issues.push(personProblem);
                const row = rowById(change.membershipId);
                if (!row || row.status !== 'SUSPENDED') { plan.issues.push(blocking('NOT_SUSPENDED', 'Only suspended memberships can be reactivated.')); break; }
                const problem = deptUsable(row.departmentId);
                if (problem) plan.issues.push(problem);
                plan.departmentIds.push(row.departmentId);
                if (change.asPrimary && activePrimary) plan.issues.push(blocking('HAS_PRIMARY', `${who} already has a primary department (${this.deptName(state, activePrimary.departmentId)}). Reactivate as secondary or change the primary first.`));
                plan.ops.push({ t: 'SET_STATUS', membershipId: row.id, status: 'ACTIVE', resetPosition: true, action: 'MEMBERSHIP_RESTORED' });
                if (change.asPrimary && !activePrimary) plan.ops.push({ t: 'SET_PRIMARY', membershipId: row.id, isPrimary: true, action: 'PRIMARY_ASSIGNED' });
                if (row.position !== 'MEMBER') plan.issues.push(info('LEADERSHIP_NOT_RESTORED', `Reactivated as a member. The previous ${POSITION_WORDS[row.position] ?? row.position} position is not restored.`));
                plan.summary = `Reactivate ${who}'s membership in ${this.deptName(state, row.departmentId)}`;
                break;
            }
        }
        plan.departmentIds = [...new Set(plan.departmentIds)];
        plan.required = [...new Set(plan.required)];
        return plan;
    }

    /** The person's memberships after the plan (for the impact and the preview). */
    private static simulate(state: State, plan: Plan): { rows: Row[]; leftTeams: Set<string> } {
        const rows = state.rows.map((r) => ({ ...r }));
        const leftTeams = new Set<string>();
        for (const op of plan.ops) {
            if (op.t === 'CREATE') rows.push({ id: `new:${op.departmentId}`, departmentId: op.departmentId, isPrimary: op.primary, position: 'MEMBER', status: 'ACTIVE', version: 0, startDate: new Date(), suspendedAt: null, endDate: null, assignedBy: null, changeReason: null });
            if (op.t === 'SET_PRIMARY') { const r = rows.find((x) => x.id === op.membershipId); if (r) r.isPrimary = op.isPrimary; }
            if (op.t === 'SET_STATUS') { const r = rows.find((x) => x.id === op.membershipId); if (r) { r.status = op.status; if (op.resetPosition) r.position = 'MEMBER'; } }
            if (op.t === 'END_LEADERSHIP') { const r = rows.find((x) => x.id === op.membershipId); if (r) r.position = 'MEMBER'; }
            if (op.t === 'LEAVE_TEAM') leftTeams.add(op.teamId);
        }
        return { rows, leftTeams };
    }

    /**
     * Paths of the person for a membership state. ORG 8A: ENDED memberships already on record and
     * the ones this change ends both count (team paths lose department-derived access as
     * OrgPermissionEngine.paths decides it), with the recorded team start dates.
     */
    private static pathsFor(state: State, rows: Row[], leftTeams: Set<string>, ended: Set<string>): OrgPath[] {
        const tree = new Map([...state.tree.values()].map((d) => [d.id, { id: d.id, parentId: d.parentId, status: d.status }]));
        const teams = state.teams.filter((t) => !leftTeams.has(t.teamId) && t.teamStatus === 'ACTIVE');
        const endedDepartments = new Map(state.ended);
        const now = new Date();
        for (const id of ended) endedDepartments.set(id, now);
        return buildPaths({
            userId: state.person.userId,
            departmentMemberships: rows.filter((r) => r.status === 'ACTIVE').map((r) => ({ departmentId: r.departmentId, position: r.position, isPrimary: r.isPrimary })),
            suspendedDepartmentIds: new Set(rows.filter((r) => r.status === 'SUSPENDED').map((r) => r.departmentId)),
            endedDepartments,
            teamStartDates: state.teamStartDates,
            teams: teams.map((t) => ({ id: t.teamId, leadId: t.position === 'TEAM_LEAD' ? state.person.userId : null, memberIds: t.position === 'TEAM_LEAD' ? [] : [state.person.userId], departmentId: t.departmentId })),
            teamPositions: new Map(teams.map((t) => [t.teamId, t.position])),
            tree,
        });
    }

    static impactOf(set: PolicySet, before: OrgPath[], after: OrgPath[], mode: string): PermissionImpact {
        const summary = (paths: OrgPath[], permission: string) => {
            const decision = resolveOrg(set, paths, permission, widestScope(permission), resolveOptionsFor(permission));
            const widest = decision.grants.reduce<string | null>((acc, g) => (!acc || scopeRank(g.scope) > scopeRank(acc as any) ? g.scope : acc), null);
            return { hold: holdGeneral(decision), widest };
        };
        const out: PermissionImpact = { gained: [], lost: [], scopeChanged: [], basis: mode === 'enforce' ? 'ENFORCED' : 'ESTIMATE', policiesBefore: [], policiesAfter: [] };
        for (const permission of ORG_EDITABLE_PERMISSIONS) {
            const b = summary(before, permission);
            const a = summary(after, permission);
            if (b.hold !== 'HELD' && a.hold === 'HELD') out.gained.push(permission);
            else if (b.hold === 'HELD' && a.hold !== 'HELD') out.lost.push(permission);
            else if (b.hold === 'NONE' && a.hold === 'NOT_HELD') out.lost.push(permission);
            else if (b.hold === 'HELD' && a.hold === 'HELD' && b.widest !== a.widest) out.scopeChanged.push(permission);
        }
        return out;
    }

    private static basisOf(state: State, plan: Plan): MembershipBasis {
        const departments: Record<string, number> = {};
        for (const id of [...plan.departmentIds].sort()) departments[id] = state.tree.get(id)?.membershipVersion ?? 0;
        const memberships: Record<string, number> = {};
        for (const r of [...state.rows].sort((a, b) => a.id.localeCompare(b.id))) memberships[r.id] = r.version;
        return { departments, memberships };
    }

    private static view(state: State, r: Row): MembershipView {
        return {
            id: r.id, departmentId: r.departmentId, departmentName: this.deptName(state, r.departmentId), departmentPath: pathOf(state.tree, r.departmentId),
            departmentStatus: state.tree.get(r.departmentId)?.status ?? 'ARCHIVED', isPrimary: r.isPrimary, position: r.position, status: r.status,
            startDate: r.startDate ? new Date(r.startDate).toISOString() : null, endDate: r.endDate ? new Date(r.endDate).toISOString() : null,
            suspendedAt: r.suspendedAt ? new Date(r.suspendedAt).toISOString() : null, positionSince: null,
            assignedBy: { id: r.assignedBy, name: null }, changeReason: r.changeReason, head: null,
            teams: state.teams.filter((t) => t.departmentId === r.departmentId), version: r.version,
        };
    }

    private static async dependencies(state: State, plan: Plan): Promise<MembershipDependencies> {
        const userOid = toOid(state.person.userId);
        const company = toOid(state.companyId);
        const affected = new Set(plan.affectedTeams.map((t) => t.teamId));
        const [memberAny, inChargeAny, tasks] = await Promise.all([
            ProjectTeamMember.distinct('projectId', { userId: userOid }),
            ProjectInCharge.distinct('projectId', { userId: userOid }),
            Task.aggregate([{ $match: { companyId: company, assignedToId: userOid, isArchived: { $ne: true }, completedDate: null } }, { $group: { _id: '$statusId', n: { $sum: 1 } } }]),
        ]);
        // ORG 8A: assignment rows carry no company: keep only projects of this company (one query).
        const candidate = [...new Set([...memberAny, ...inChargeAny].map(String))];
        const ownProjects = new Set<string>(candidate.length ? ((await Project.distinct('_id', { _id: { $in: candidate.map(toOid) }, companyId: company })) as unknown[]).map(String) : []);
        const members = memberAny.filter((id: unknown) => ownProjects.has(String(id)));
        const inCharge = inChargeAny.filter((id: unknown) => ownProjects.has(String(id)));
        const StatusModel: any = Task.db.models.Status ?? null;
        const statusIds = (tasks as any[]).map((t) => t._id).filter(Boolean);
        const closed = new Set<string>(StatusModel && statusIds.length ? ((await StatusModel.find({ _id: { $in: statusIds } }).select('name').lean()) as any[]).filter((s) => PENDING_TASK.test(String(s.name ?? ''))).map((s) => String(s._id)) : []);
        const open = (tasks as any[]).filter((t) => !t._id || !closed.has(String(t._id))).reduce((n, t) => n + (t.n ?? 0), 0);
        const direct = new Set([...members, ...inCharge].map(String));
        const throughTeams = new Set<string>();
        for (const t of state.rawTeams) if (affected.has(String(t._id))) for (const pid of t.projectIds ?? []) if (!direct.has(String(pid))) throughTeams.add(String(pid));
        // ORG 8A: team project links are company-scoped by the team; count only live projects of this company.
        if (throughTeams.size) {
            const live = new Set(((await Project.distinct('_id', { _id: { $in: [...throughTeams].map(toOid) }, companyId: company })) as unknown[]).map(String));
            for (const id of [...throughTeams]) if (!live.has(id)) throughTeams.delete(id);
        }
        const leadershipRows = plan.ops.filter((o): o is Extract<Op, { t: 'END_LEADERSHIP' }> => o.t === 'END_LEADERSHIP');
        return {
            teams: plan.affectedTeams,
            departmentLeadership: leadershipRows.map((o) => ({ departmentId: o.departmentId, departmentName: this.deptName(state, o.departmentId), position: o.from })),
            teamLeadership: plan.affectedTeams.filter((t) => t.position === 'TEAM_LEAD').map((t) => ({ teamId: t.teamId, teamName: t.teamName })),
            reporting: { reportsFromCount: plan.affectedTeams.reduce((n, t) => n + t.reportsFromCount, 0) },
            projects: { assigned: members.length, inCharge: inCharge.length, throughAffectedTeams: throughTeams.size },
            tasks: { open },
        };
    }

    // ── Public API ─────────────────────────────────────────────────────────────

    static async preview(companyId: string, change: MembershipChange): Promise<MembershipPreview> {
        const state = await this.load(companyId, change.companyMemberId);
        const plan = this.plan(state, change);
        const mode = OrgPermissionEngine.mode(companyId);
        const set = await OrgPermissionEngine.policySet(companyId);
        const { rows, leftTeams } = this.simulate(state, plan);
        const ended = new Set(plan.ops.filter((o) => o.t === 'SET_STATUS' && o.status === 'ENDED').map((o) => state.rows.find((r) => r.id === (o as any).membershipId)?.departmentId).filter(Boolean) as string[]);
        const permissions = this.impactOf(set, this.pathsFor(state, state.rows, new Set(), new Set()), this.pathsFor(state, rows, leftTeams, ended), mode);
        const dependencies = await this.dependencies(state, plan);
        if (dependencies.tasks.open && (change.kind === 'END' || change.kind === 'SUSPEND')) plan.issues.push(info('OPEN_TASKS_STAY', `${dependencies.tasks.open} open task${dependencies.tasks.open === 1 ? '' : 's'} stay assigned. Projects and tasks are never moved.`));
        if (dependencies.projects.throughAffectedTeams) plan.issues.push(warning('TEAM_PROJECT_ACCESS_ENDS', `Access to ${dependencies.projects.throughAffectedTeams} project${dependencies.projects.throughAffectedTeams === 1 ? '' : 's'} came only through the teams being left.`));
        if (plan.required.includes('teams')) plan.issues.push(blocking('TEAMS_RESOLUTION_REQUIRED', 'Choose whether they stay in or leave their teams in this department.'));
        if (!plan.ops.length && !plan.issues.some((i) => i.severity === 'BLOCKING')) plan.issues.push(blocking('NOTHING_TO_CHANGE', 'Nothing would change.'));
        return {
            kind: plan.kind, summary: plan.summary, person: personRefOf(state.person, null),
            before: state.rows.map((r) => this.view(state, r)),
            after: rows.filter((r) => r.status !== 'ENDED').map((r) => ({ departmentId: r.departmentId, departmentName: this.deptName(state, r.departmentId), isPrimary: r.isPrimary, position: r.position, status: r.status })),
            dependencies, requiredResolutions: plan.required, permissions, issues: plan.issues,
            basis: this.basisOf(state, plan), canExecute: !plan.issues.some((i) => i.severity === 'BLOCKING'),
            rolloutMode: mode, enforced: mode === 'enforce',
            note: mode === 'enforce'
                ? 'Organization permission changes apply as soon as this is confirmed. Module Access, subscription and individual permissions still apply.'
                : 'Organization permission changes are an estimate: organization policies are not enforced for your company yet. Department and team relationships change now.',
        };
    }

    /** Applies one change in one transaction (basis must equal the preview's). */
    static async apply(actor: { companyId: string; userId: string }, change: MembershipChange, basis: MembershipBasis, reason: string | null) {
        const companyId = actor.companyId;
        const operationId = randomUUID();
        const revokedLeads: { userId: string; teamId: string }[] = [];
        let outcome: { plan: Plan; state: State; permissions: PermissionImpact; leftTeams: string[] } | null = null;
        try {
            outcome = await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
                const state = await this.load(companyId, change.companyMemberId, session);
                const plan = this.plan(state, change);
                const current = this.basisOf(state, plan);
                if (JSON.stringify(current) !== JSON.stringify(normalizeBasis(basis))) {
                    throw fail(409, 'Something changed since the preview. Review the new preview and confirm again.', 'STALE_PREVIEW', { basis: current });
                }
                if (plan.required.length) throw fail(400, 'This change needs a decision first: ' + plan.required.join(', ') + '.', 'RESOLUTION_REQUIRED', { required: plan.required });
                const block = plan.issues.find((i) => i.severity === 'BLOCKING');
                if (block) throw fail(block.code.endsWith('NOT_FOUND') ? 404 : 409, block.message, block.code);
                if (!plan.ops.length) throw fail(409, 'Nothing would change.', 'NOTHING_TO_CHANGE');
                const mode = OrgPermissionEngine.mode(companyId);
                const set = await OrgPermissionEngine.policySet(companyId);
                const { rows, leftTeams } = this.simulate(state, plan);
                const ended = new Set(plan.ops.filter((o) => o.t === 'SET_STATUS' && o.status === 'ENDED').map((o) => state.rows.find((r) => r.id === (o as any).membershipId)?.departmentId).filter(Boolean) as string[]);
                const permissions = this.impactOf(set, this.pathsFor(state, state.rows, new Set(), new Set()), this.pathsFor(state, rows, leftTeams, ended), mode);
                await this.write(session, actor, state, plan, reason, operationId, permissions, revokedLeads);
                return { plan, state, permissions, leftTeams: [...leftTeams] };
            });
        } catch (error: any) {
            if (error?.code === 11000) {
                const text = String(error?.message ?? '');
                if (/active_primary_unique/.test(text)) throw fail(409, 'A primary department changed at the same time. Review the preview again.', 'STALE_PREVIEW');
                if (/active_member_department_unique/.test(text)) throw fail(409, 'A membership changed at the same time. Review the preview again.', 'STALE_PREVIEW');
            }
            throw error;
        }
        const { plan, state, permissions, leftTeams } = outcome!;
        if (leftTeams.length) await TeamOrganizationService.afterTransfer(companyId, leftTeams, [state.person.userId], revokedLeads).catch(() => undefined);
        return { operationId, summary: plan.summary, departmentIds: plan.departmentIds, teamIds: leftTeams, userId: state.person.userId, companyMemberId: state.person.companyMemberId, permissions, kind: plan.kind };
    }

    /** Writes a plan inside the caller's transaction, with its history and the new versions. */
    private static async write(session: ClientSession, actor: { companyId: string; userId: string }, state: State, plan: Plan, reason: string | null, operationId: string, permissions: PermissionImpact, revokedLeads: { userId: string; teamId: string }[]) {
        const companyId = actor.companyId;
        const company = toOid(companyId);
        const by = toOid(actor.userId);
        const now = new Date();
        const why = reason?.trim() ? reason.trim().slice(0, 500) : null;
        const snapshots = new Map(state.rows.map((r) => [r.id, { status: r.status, isPrimary: r.isPrimary, position: r.position }]));
        const touched = new Map<string, { departmentId: string; action: MembershipEventAction; before: any }>();
        const touch = (membershipId: string, departmentId: string, action: MembershipEventAction) => {
            if (!touched.has(membershipId)) touched.set(membershipId, { departmentId, action, before: snapshots.get(membershipId) ?? null });
            else touched.get(membershipId)!.action = action === 'PRIMARY_CHANGED' || action === 'MEMBERSHIP_ENDED' || action === 'MEMBERSHIP_SUSPENDED' ? action : touched.get(membershipId)!.action;
        };
        // Order: leadership and teams first, then primary flags off, statuses, primary flags on, new memberships
        // (the one-primary and one-membership indexes never see two holders at once).
        const order = (op: Op) => (op.t === 'END_LEADERSHIP' ? 0 : op.t === 'LEAVE_TEAM' ? 1 : op.t === 'SET_PRIMARY' && !op.isPrimary ? 2 : op.t === 'SET_STATUS' ? 3 : op.t === 'SET_PRIMARY' ? 4 : 5);
        const ops = [...plan.ops].sort((a, b) => order(a) - order(b));
        for (const op of ops) {
            switch (op.t) {
                case 'END_LEADERSHIP': {
                    const claimed = await Department.updateOne({ _id: toOid(op.departmentId), companyId: company }, { $inc: { leadershipVersion: 1 } }, { session, timestamps: false });
                    if (claimed.matchedCount !== 1) throw fail(409, 'The department changed since the preview.', 'STALE_PREVIEW');
                    const res = await DepartmentMembership.updateOne({ _id: toOid(op.membershipId), companyId: company, status: 'ACTIVE', organizationalPosition: op.from },
                        { $set: { organizationalPosition: 'MEMBER', positionAssignedAt: now, positionAssignedBy: by, positionReason: why ?? 'Membership suspended or ended', updatedBy: by }, $inc: { version: 1 } }, { session });
                    if (res.matchedCount !== 1) throw fail(409, 'The leadership changed since the preview.', 'STALE_PREVIEW');
                    const dept: any = await Department.findOne({ _id: toOid(op.departmentId) }).select('version leadershipVersion').session(session).lean();
                    await DepartmentManagementService.record(session, {
                        companyId, departmentId: op.departmentId, actorId: actor.userId, action: 'LEADER_REMOVED', reason: why ?? 'Membership suspended or ended', version: dept?.version ?? 0,
                        changes: [{ field: 'organizationalPosition', from: op.from, to: 'MEMBER' }],
                        leadership: { companyMemberId: toOid(state.person.companyMemberId), membershipId: toOid(op.membershipId), fromPosition: op.from, toPosition: null, heldSince: null, membershipCreated: false, relatedCompanyMemberId: null, leadershipVersion: dept?.leadershipVersion ?? 0 },
                    });
                    touch(op.membershipId, op.departmentId, 'LEADERSHIP_ENDED');
                    break;
                }
                case 'LEAVE_TEAM': {
                    const loaded = await TeamOrganizationService.loadForTransfer(companyId, op.teamId, session, actor.userId);
                    loaded.revokedLeads.forEach((u) => revokedLeads.push({ userId: u, teamId: op.teamId }));
                    const r = await TeamOrganizationService.removeInSession(session, companyId, op.teamId, state.person, actor.userId, { reason: why ?? 'Department membership suspended or ended', action: 'MEMBER_REMOVED' });
                    r.revokedLeads.forEach((u) => revokedLeads.push({ userId: u, teamId: op.teamId }));
                    break;
                }
                case 'SET_PRIMARY': {
                    const row = state.rows.find((r) => r.id === op.membershipId)!;
                    const res = await DepartmentMembership.updateOne({ _id: toOid(op.membershipId), companyId: company, status: { $in: ['ACTIVE', 'SUSPENDED'] } },
                        { $set: { isPrimary: op.isPrimary, updatedBy: by, changeReason: why }, $inc: { version: 1 } }, { session });
                    if (res.matchedCount !== 1) throw fail(409, 'A membership changed since the preview.', 'STALE_PREVIEW');
                    touch(op.membershipId, row.departmentId, op.action);
                    break;
                }
                case 'SET_STATUS': {
                    const row = state.rows.find((r) => r.id === op.membershipId)!;
                    const set: Record<string, unknown> = { status: op.status, updatedBy: by, changeReason: why };
                    if (op.status === 'SUSPENDED') Object.assign(set, { suspendedAt: now, suspendedBy: by });
                    if (op.status === 'ENDED') Object.assign(set, { endDate: now, endedBy: by, endReason: why ? why.slice(0, 200) : null });
                    if (op.status === 'ACTIVE') Object.assign(set, { suspendedAt: null, suspendedBy: null });
                    if (op.resetPosition) Object.assign(set, { organizationalPosition: 'MEMBER', positionAssignedAt: now, positionAssignedBy: by, positionReason: 'Reactivated as a member' });
                    if (op.status === 'ACTIVE') {
                        // A reactivated membership may not duplicate one created meanwhile (the unique index also refuses it).
                        if (await DepartmentMembership.exists({ companyId: company, companyMemberId: toOid(state.person.companyMemberId), departmentId: toOid(row.departmentId), status: 'ACTIVE' }).session(session)) {
                            throw fail(409, 'They already have an active membership in this department.', 'DUPLICATE_MEMBERSHIP');
                        }
                    }
                    const res = await DepartmentMembership.updateOne({ _id: toOid(op.membershipId), companyId: company, status: row.status }, { $set: set, $inc: { version: 1 } }, { session });
                    if (res.matchedCount !== 1) throw fail(409, 'A membership changed since the preview.', 'STALE_PREVIEW');
                    touch(op.membershipId, row.departmentId, op.action);
                    break;
                }
                case 'CREATE': {
                    if (await DepartmentMembership.exists({ companyId: company, companyMemberId: toOid(state.person.companyMemberId), departmentId: toOid(op.departmentId), status: { $in: ['ACTIVE', 'SUSPENDED'] } }).session(session)) {
                        throw fail(409, 'A membership in this department was created meanwhile. Review the preview again.', 'STALE_PREVIEW');
                    }
                    const [created] = await DepartmentMembership.create([{
                        companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(state.person.companyMemberId), organizationalPosition: 'MEMBER',
                        isPrimary: op.primary, status: 'ACTIVE' as const, assignmentKind: 'PERMANENT' as const, startDate: now, assignedBy: by, updatedBy: by,
                        positionAssignedAt: now, positionAssignedBy: by, changeReason: why,
                    }], { session });
                    snapshots.set(String(created._id), null as any);
                    touched.set(String(created._id), { departmentId: op.departmentId, action: op.action, before: null });
                    break;
                }
            }
        }
        // History: one record per membership, with its state before and after.
        const after: any[] = touched.size ? await DepartmentMembership.find({ _id: { $in: [...touched.keys()].map(toOid) } }).select('status isPrimary organizationalPosition').session(session).lean() : [];
        const afterOf = new Map(after.map((m) => [String(m._id), { status: m.status, isPrimary: Boolean(m.isPrimary), position: String(m.organizationalPosition ?? 'MEMBER') }]));
        if (touched.size) {
            await MembershipEvent.create([...touched].map(([membershipId, t]) => ({
                companyId: company, companyMemberId: toOid(state.person.companyMemberId), departmentId: toOid(t.departmentId), membershipId: toOid(membershipId),
                action: t.action, before: t.before, after: afterOf.get(membershipId) ?? null, actorId: by, reason: why, operationId,
                permissionImpact: { gained: permissions.gained, lost: permissions.lost, basis: permissions.basis },
            })), { session, ordered: true });
        }
        await bumpMembershipVersions(session, companyId, plan.departmentIds);
    }

    // ── Bulk assignment (ORG 7F) ─────────────────────────────────────────────────

    private static async bulkPlan(companyId: string, input: BulkMembershipInput, session?: ClientSession) {
        const company = toOid(companyId);
        const cms = [...new Set(input.companyMemberIds.filter(isObjectId))];
        const depts = [...new Set(input.departmentIds.filter(isObjectId))];
        const q = DepartmentMembership.find({ companyId: company, companyMemberId: { $in: cms.map(toOid) }, status: { $in: ['ACTIVE', 'SUSPENDED'] } }).select('departmentId companyMemberId isPrimary status organizationalPosition');
        if (session) q.session(session);
        const [people, memberships, tree] = await Promise.all([peopleOf(companyId, { memberIds: cms }), q.lean(), departmentTree(companyId, session)]);
        const entries: Array<BulkMembershipEntry & { _eligible: boolean }> = [];
        for (const cm of cms) {
            const person = people.byMember.get(cm);
            const own = (memberships as any[]).filter((m) => String(m.companyMemberId) === cm);
            for (const departmentId of depts) {
                const d = tree.get(departmentId);
                const entry = (code: BulkEntryCode, message: string) => entries.push({ companyMemberId: cm, name: person?.name ?? null, departmentId, departmentName: d?.name ?? 'Department', code, message, permissions: null, _eligible: code === 'ELIGIBLE' });
                if (!person) { entry('MEMBER_NOT_FOUND', 'Not an employee of your organization.'); continue; }
                const problem = this.personIssue(person);
                if (problem) { entry('MEMBER_NOT_ELIGIBLE', problem.message); continue; }
                if (!d || d.status !== 'ACTIVE') { entry('DEPARTMENT_NOT_ACTIVE', `${d?.name ?? 'This department'} is not active.`); continue; }
                const here = own.find((m) => String(m.departmentId) === departmentId);
                if (here?.status === 'ACTIVE') { entry('DUPLICATE', `Already a ${here.isPrimary ? 'primary' : 'secondary'} member.`); continue; }
                if (here?.status === 'SUSPENDED') { entry('SUSPENDED_EXISTS', 'Membership is suspended: reactivate it instead.'); continue; }
                if (input.membershipType === 'PRIMARY' && own.some((m) => m.isPrimary && m.status === 'ACTIVE')) { entry('HAS_PRIMARY', 'Already has a primary department: use Change primary department.'); continue; }
                entry('ELIGIBLE', input.membershipType === 'PRIMARY' ? 'Will get this primary department.' : 'Will be added as a secondary member.');
            }
        }
        const basis: MembershipBasis = { departments: Object.fromEntries(depts.sort().map((id) => [id, tree.get(id)?.membershipVersion ?? 0])), memberships: {} };
        return { entries, basis, people, tree };
    }

    /**
     * ORG 8A: impact for every eligible person from one batched load (loadMany), issue details
     * paginated over ALL pages (`filter: 'ISSUES'` pages through skipped pairs only), and a per-code
     * summary with the people concerned, so nothing is reported as a bare total.
     */
    static async bulkPreview(companyId: string, input: BulkMembershipInput, page = 1, filter: BulkPreviewFilter = 'ALL'): Promise<BulkMembershipPreview> {
        if (input.membershipType === 'PRIMARY' && new Set(input.departmentIds).size > 1) throw fail(400, 'A primary department assignment names one department.', 'ONE_PRIMARY');
        const { entries, basis } = await this.bulkPlan(companyId, input);
        const mode = OrgPermissionEngine.mode(companyId);
        const set = await OrgPermissionEngine.policySet(companyId);
        const byPerson = new Map<string, string[]>();
        for (const e of entries) if (e._eligible) (byPerson.get(e.companyMemberId) ?? byPerson.set(e.companyMemberId, []).get(e.companyMemberId)!).push(e.departmentId);
        const states = await this.loadMany(companyId, [...byPerson.keys()]);
        const impacts = new Map<string, PermissionImpact>();
        for (const [cm, depts] of byPerson) {
            const state = states.get(cm);
            if (!state) continue;
            const rows: Row[] = [...state.rows, ...depts.map((d) => ({ id: `new:${d}`, departmentId: d, isPrimary: input.membershipType === 'PRIMARY', position: 'MEMBER', status: 'ACTIVE' as const, version: 0, startDate: null, suspendedAt: null, endDate: null, assignedBy: null, changeReason: null }))];
            impacts.set(cm, this.impactOf(set, this.pathsFor(state, state.rows, new Set(), new Set()), this.pathsFor(state, rows, new Set(), new Set()), mode));
        }
        for (const e of entries) { const i = impacts.get(e.companyMemberId); if (e._eligible && i) e.permissions = { gained: i.gained, lost: i.lost }; }
        const visible = filter === 'ISSUES' ? entries.filter((e) => !e._eligible) : filter === 'ELIGIBLE' ? entries.filter((e) => e._eligible) : entries;
        const total = visible.length;
        const totalPages = Math.max(1, Math.ceil(total / BULK_PAGE));
        const p = Math.min(Math.max(1, Math.trunc(page) || 1), totalPages);
        const count = (codes: BulkEntryCode[]) => entries.filter((e) => codes.includes(e.code)).length;
        const summary = new Map<BulkEntryCode, { code: BulkEntryCode; count: number; message: string; people: Array<{ companyMemberId: string; name: string | null; departmentName: string }> }>();
        for (const e of entries) {
            if (e._eligible) continue;
            const item = summary.get(e.code) ?? summary.set(e.code, { code: e.code, count: 0, message: e.message, people: [] }).get(e.code)!;
            item.count++;
            if (item.people.length < 20) item.people.push({ companyMemberId: e.companyMemberId, name: e.name, departmentName: e.departmentName });
        }
        return {
            membershipType: input.membershipType,
            totals: {
                pairs: entries.length, eligible: count(['ELIGIBLE']), duplicates: count(['DUPLICATE']), conflicts: count(['SUSPENDED_EXISTS', 'HAS_PRIMARY']),
                ineligible: count(['MEMBER_NOT_ELIGIBLE', 'MEMBER_NOT_FOUND', 'DEPARTMENT_NOT_ACTIVE']),
                peopleGaining: [...impacts.values()].filter((i) => i.gained.length).length, peopleLosing: [...impacts.values()].filter((i) => i.lost.length).length,
            },
            entries: visible.slice((p - 1) * BULK_PAGE, p * BULK_PAGE).map(({ _eligible, ...e }) => e),
            issueSummary: [...summary.values()],
            filter,
            pagination: { page: p, limit: BULK_PAGE, total, totalPages, hasNextPage: p < totalPages },
            basis, canExecute: count(['ELIGIBLE']) > 0, rolloutMode: mode, enforced: mode === 'enforce',
            note: 'Only eligible people are added; duplicates and conflicts are skipped and listed. Existing memberships are never changed by a bulk assignment.',
        };
    }

    static async bulkApply(actor: { companyId: string; userId: string }, input: BulkMembershipInput, basis: MembershipBasis, reason: string | null) {
        if (input.membershipType === 'PRIMARY' && new Set(input.departmentIds).size > 1) throw fail(400, 'A primary department assignment names one department.', 'ONE_PRIMARY');
        const companyId = actor.companyId;
        const operationId = randomUUID();
        let result: { added: Array<{ companyMemberId: string; userId: string; departmentId: string }>; skipped: number } = { added: [], skipped: 0 };
        try {
            result = await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
                const { entries, basis: current, people } = await this.bulkPlan(companyId, input, session);
                if (JSON.stringify(current.departments) !== JSON.stringify(normalizeBasis(basis).departments)) {
                    throw fail(409, 'Something changed since the preview. Review the new preview and confirm again.', 'STALE_PREVIEW', { basis: current });
                }
                const eligible = entries.filter((e) => e._eligible);
                if (!eligible.length) throw fail(400, 'None of the selected assignments can be made.', 'NOTHING_TO_ADD');
                const now = new Date();
                const by = toOid(actor.userId);
                const why = reason?.trim() ? reason.trim().slice(0, 500) : null;
                const docs = eligible.map((e) => ({
                    companyId: toOid(companyId), departmentId: toOid(e.departmentId), companyMemberId: toOid(e.companyMemberId), organizationalPosition: 'MEMBER' as const,
                    isPrimary: input.membershipType === 'PRIMARY', status: 'ACTIVE' as const, assignmentKind: 'PERMANENT' as const, startDate: now, assignedBy: by, updatedBy: by,
                    positionAssignedAt: now, positionAssignedBy: by, changeReason: why,
                }));
                const created = await DepartmentMembership.create(docs, { session, ordered: true });
                await MembershipEvent.create(created.map((m: any) => ({
                    companyId: toOid(companyId), companyMemberId: m.companyMemberId, departmentId: m.departmentId, membershipId: m._id, action: 'BULK_ASSIGNED',
                    before: null, after: { status: 'ACTIVE', isPrimary: Boolean(m.isPrimary), position: 'MEMBER' }, actorId: by, reason: why, operationId, permissionImpact: null,
                })), { session, ordered: true });
                await bumpMembershipVersions(session, companyId, input.departmentIds);
                return {
                    added: eligible.map((e) => ({ companyMemberId: e.companyMemberId, userId: people.byMember.get(e.companyMemberId)!.userId, departmentId: e.departmentId })),
                    skipped: entries.length - eligible.length,
                };
            });
        } catch (error: any) {
            if (error?.code === 11000) throw fail(409, 'A membership changed at the same time. Review the preview again.', 'STALE_PREVIEW');
            throw error;
        }
        return { operationId, ...result };
    }
}

/** Basis with sorted keys (stable comparison of what the client sent back). */
function normalizeBasis(b: MembershipBasis): MembershipBasis {
    const sort = (r: Record<string, number> = {}) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]]));
    return { departments: sort(b?.departments), memberships: sort(b?.memberships) };
}

export default MembershipService;
