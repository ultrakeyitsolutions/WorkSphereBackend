/**
 * Organization transfers and swaps (ORG 6E / 6F), Company Admin controlled (delegated
 * capabilities: org-transfer.authorization.ts).
 *
 * One plan, two uses: `preview` builds the plan from the current state and simulates it (people's
 * resulting departments, teams, positions, reporting and permission impact, dependencies);
 * `execute` rebuilds the same plan inside the company transaction from the state read in the
 * session, refuses when the preview's basis moved (STALE_PREVIEW) or anything blocks, then applies
 * it. Both sides of a swap, every person of a bulk transfer and every history record commit
 * together or not at all (DepartmentManagementService.inCompanyTransaction: one organization write
 * per company at a time; unique indexes stay the last line of defence: positions are always ended
 * before new ones are written, so one-lead / one-head indexes never see two holders).
 *
 * Never changed here: project ownership, project and task assignments, tasks, manager assignments,
 * individual permission grants and revocations, other teams and other department memberships of
 * the people moved. Only the selected source membership is removed.
 */
import { ClientSession } from 'mongoose';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { TeamOrganizationService } from '../../teams/organization/team-organization.service';
import { peopleOf, Person, statusOfTeam, structureOf, toOid } from '../../teams/organization/team-organization.queries';
import type { TeamHistoryAction } from '../../teams/organization/team-organization.types';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { DepartmentManagementService, fail } from '../department-management.service';
import { isObjectId } from '../department-validation.service';
import { MAX_ASSISTANT_HEADS } from '../department.types';
import type { DepartmentHistoryAction } from '../department.types';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { buildPaths, holdGeneral, resolveOrg } from '../permissions/org-permission-resolver';
import { ORG_EDITABLE_PERMISSIONS, resolveOptionsFor, widestScope } from '../permissions/org-permission-catalogue';
import { scopeRank } from '../permissions/org-permission.types';
import type { OrgPath } from '../permissions/org-permission.types';
import { ProjectInCharge, ProjectTeamMember } from '../../companyadmin/projects/project.model';
import { Task } from '../../tasks/task.model';
import { OrgTransfer } from './org-transfer.model';
import { bumpMembershipVersions } from '../memberships/membership-version';
import type {
    EmployeeTransferInput, HeadTransferInput, PermissionImpact, PersonPlacement, SubjectImpact, SwapInput, TeamResultPosition,
    TeamTransferInput, TransferBasis, TransferInput, TransferIssue, TransferPreview, TransferRecordView, UnitRef,
} from './org-transfer.types';

/** ORG 7A: subjects per preview page (totals always cover every subject). */
export const SUBJECT_PAGE_SIZE = 50;
const PENDING_TASK = /^(COMPLETED|DONE|CLOSED|RESOLVED|CANCELLED|CANCELED)$/i;

// ── State ──────────────────────────────────────────────────────────────────────

interface DeptMembership { id: string; departmentId: string; position: string; isPrimary: boolean; version: number }
interface Placement { departments: Map<string, { position: string; isPrimary: boolean }>; teams: Map<string, TeamResultPosition> }
interface TeamFacts { id: string; name: string; status: string; departmentId: string | null; version: number; leadershipVersion: number; leadUserId: string | null; memberUserIds: string[]; operatorUserIds: string[]; projectIds: string[]; reportsTo: Map<string, string | null> }
interface DeptFacts { id: string; name: string; status: string; parentId: string | null; version: number; leadershipVersion: number; membershipVersion: number; headCompanyMemberId: string | null; assistantCount: number }
interface State {
    companyId: string;
    people: Map<string, Person>;
    memberships: Map<string, DeptMembership[]>;
    teams: Map<string, TeamFacts>;
    departments: Map<string, DeptFacts>;
    teamsOfUser: Map<string, string[]>;
}

type Op =
    | { t: 'TEAM_OUT'; teamId: string; cm: string; demoteTo?: 'TEAM_OPERATOR' | 'TEAM_MEMBER' | null; action: TeamHistoryAction; related?: string | null }
    | { t: 'TEAM_IN'; teamId: string; cm: string; position: TeamResultPosition; reportsTo?: string | null; previousLeadPosition?: 'TEAM_OPERATOR' | 'TEAM_MEMBER' | null; allowPromotion?: boolean; action: TeamHistoryAction; related?: string | null }
    | { t: 'TEAM_CARRY_REPORTS'; teamId: string; members: string[]; toCm: string }
    | { t: 'DEPT_END'; departmentId: string; cm: string; reason: string }
    | { t: 'DEPT_POSITION'; departmentId: string; cm: string; position: string }
    | { t: 'DEPT_JOIN'; departmentId: string; cm: string; position: string; primary: boolean }
    | { t: 'DEPT_DEMOTE_HEAD'; departmentId: string; to: 'ASSISTANT_HEAD' | 'MEMBER' }
    | { t: 'TEAM_MOVE'; teamId: string; departmentId: string }
    | { t: 'DEPT_ADD_SECONDARY'; departmentId: string; cms: string[] };

interface Plan {
    operation: 'TRANSFER' | 'SWAP';
    kind: string;
    mode: string | null;
    summary: string;
    source: UnitRef | null;
    destination: UnitRef | null;
    subjects: { cm: string; side?: 'A' | 'B' }[];
    ops: Op[];
    issues: TransferIssue[];
    teamIds: string[];
    departmentIds: string[];
    /** Departments whose head / assistant heads change (their leadershipVersion is claimed). */
    leadershipDepartments: string[];
    team: TransferPreview['team'];
}

const blocking = (code: string, message: string, cm?: string | null): TransferIssue => ({ code, severity: 'BLOCKING', message, companyMemberId: cm ?? null });
const warning = (code: string, message: string, cm?: string | null): TransferIssue => ({ code, severity: 'WARNING', message, companyMemberId: cm ?? null });
const info = (code: string, message: string, cm?: string | null): TransferIssue => ({ code, severity: 'INFO', message, companyMemberId: cm ?? null });
const POSITION_TITLE: Record<string, string> = {
    TEAM_LEAD: 'team lead', TEAM_OPERATOR: 'team operator', TEAM_MEMBER: 'team member', HEAD: 'department head', ASSISTANT_HEAD: 'assistant head', MEMBER: 'member',
};

function eligibilityIssue(person: Person | undefined, cm: string): TransferIssue | null {
    if (!person) return blocking('MEMBER_NOT_FOUND', 'This person was not found in your organization.', cm);
    if (person.memberType === 'CLIENT') return blocking('MEMBER_NOT_ELIGIBLE', `${person.name ?? 'This person'} is a client account.`, cm);
    if (person.issue === 'MEMBER_SUSPENDED') return blocking('MEMBER_SUSPENDED', `${person.name ?? 'This person'} is suspended. Suspended employees cannot be assigned.`, cm);
    if (person.issue) return blocking('MEMBER_NOT_ELIGIBLE', `${person.name ?? 'This person'} is not an active employee.`, cm);
    return null;
}

export class OrgTransferService {
    // ── Loading ────────────────────────────────────────────────────────────────

    private static async loadState(companyId: string, input: { cms: string[]; teamIds: string[]; departmentIds: string[] }, session?: ClientSession): Promise<State> {
        const company = toOid(companyId);
        const withSession = <Q extends { session: (s: ClientSession) => Q }>(q: Q): Q => (session ? q.session(session) : q);
        const people = await peopleOf(companyId, { memberIds: input.cms });
        const cms = [...people.byMember.keys()];
        const userIds = [...people.byMember.values()].map((p) => p.userId);
        const [memberships, userTeams] = await Promise.all([
            cms.length ? withSession(DepartmentMembership.find({ companyId: company, companyMemberId: { $in: cms.map(toOid) }, status: 'ACTIVE' }).select('departmentId companyMemberId organizationalPosition isPrimary version') as any).lean() : Promise.resolve([]),
            userIds.length ? withSession(Team.find({ companyId: company, isArchived: { $ne: true }, $or: [{ leadId: { $in: userIds.map(toOid) } }, { memberIds: { $in: userIds.map(toOid) } }] }).select('_id') as any).lean() : Promise.resolve([]),
        ]);
        const teamIds = [...new Set([...input.teamIds, ...(userTeams as any[]).map((t) => String(t._id))].filter(isObjectId))];
        const teamDocs: any[] = teamIds.length ? await withSession(Team.find({ _id: { $in: teamIds.map(toOid) }, companyId: company }) as any).lean() : [];
        const records: any[] = teamDocs.length ? await withSession(TeamMembership.find({ companyId: company, teamId: { $in: teamDocs.map((t) => t._id) }, status: 'ACTIVE' }) as any).lean() : [];
        const teams = new Map<string, TeamFacts>();
        const teamsOfUser = new Map<string, string[]>();
        for (const t of teamDocs) {
            const own = records.filter((r) => String(r.teamId) === String(t._id));
            const s = structureOf(t, own);
            const reportsTo = new Map<string, string | null>();
            for (const r of own) reportsTo.set(String(r.companyMemberId), r.reportsToCompanyMemberId ? String(r.reportsToCompanyMemberId) : null);
            teams.set(String(t._id), {
                id: String(t._id), name: t.name, status: statusOfTeam(t), departmentId: t.organizationDepartmentId ? String(t.organizationDepartmentId) : null,
                version: t.version ?? 0, leadershipVersion: t.leadershipVersion ?? 0, leadUserId: s.leadUserId, memberUserIds: s.memberUserIds, operatorUserIds: s.operatorUserIds,
                projectIds: (t.projectIds ?? []).map(String), reportsTo,
            });
            if (t.isArchived) continue;
            for (const uid of [...(s.leadUserId ? [s.leadUserId] : []), ...s.memberUserIds]) (teamsOfUser.get(uid) ?? teamsOfUser.set(uid, []).get(uid)!).push(String(t._id));
        }
        const departmentIds = [...new Set([...input.departmentIds, ...(memberships as any[]).map((m) => String(m.departmentId)), ...[...teams.values()].map((t) => t.departmentId).filter(Boolean) as string[]].filter(isObjectId))];
        const [deptDocs, heads, assistants] = await Promise.all([
            withSession(Department.find({ companyId: company }).select('name status parentDepartmentId version leadershipVersion membershipVersion') as any).lean(),
            departmentIds.length ? withSession(DepartmentMembership.find({ companyId: company, departmentId: { $in: departmentIds.map(toOid) }, status: 'ACTIVE', organizationalPosition: 'HEAD' }).select('departmentId companyMemberId') as any).lean() : Promise.resolve([]),
            departmentIds.length ? DepartmentMembership.aggregate([{ $match: { companyId: company, departmentId: { $in: departmentIds.map(toOid) }, status: 'ACTIVE', organizationalPosition: 'ASSISTANT_HEAD' } }, { $group: { _id: '$departmentId', n: { $sum: 1 } } }]).session(session ?? null) : Promise.resolve([]),
        ]);
        const departments = new Map<string, DeptFacts>();
        for (const d of deptDocs as any[]) {
            const id = String(d._id);
            departments.set(id, {
                id, name: d.name, status: d.status, parentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null, version: d.version ?? 0, leadershipVersion: d.leadershipVersion ?? 0, membershipVersion: d.membershipVersion ?? 0,
                headCompanyMemberId: ((heads as any[]).find((h) => String(h.departmentId) === id)?.companyMemberId ?? null) && String((heads as any[]).find((h) => String(h.departmentId) === id).companyMemberId),
                assistantCount: (assistants as any[]).find((a) => String(a._id) === id)?.n ?? 0,
            });
        }
        const byMember = new Map<string, DeptMembership[]>();
        for (const m of memberships as any[]) {
            const list = byMember.get(String(m.companyMemberId)) ?? [];
            list.push({ id: String(m._id), departmentId: String(m.departmentId), position: String(m.organizationalPosition ?? 'MEMBER'), isPrimary: Boolean(m.isPrimary), version: m.version ?? 0 });
            byMember.set(String(m.companyMemberId), list);
        }
        return { companyId, people: people.byMember, memberships: byMember, teams, departments, teamsOfUser };
    }

    private static placementOf(state: State, cm: string): Placement {
        const person = state.people.get(cm);
        const departments = new Map<string, { position: string; isPrimary: boolean }>();
        for (const m of state.memberships.get(cm) ?? []) departments.set(m.departmentId, { position: m.position, isPrimary: m.isPrimary });
        const teams = new Map<string, TeamResultPosition>();
        if (person) {
            for (const teamId of state.teamsOfUser.get(person.userId) ?? []) {
                const t = state.teams.get(teamId)!;
                teams.set(teamId, t.leadUserId === person.userId ? 'TEAM_LEAD' : t.operatorUserIds.includes(person.userId) ? 'TEAM_OPERATOR' : 'TEAM_MEMBER');
            }
        }
        return { departments, teams };
    }

    private static deptName(state: State, id: string | null | undefined) { return id ? state.departments.get(id)?.name ?? 'Department' : null; }
    private static teamName(state: State, id: string) { return state.teams.get(id)?.name ?? 'Team'; }
    private static deptPath(state: State, id: string): string {
        const names: string[] = [];
        let current = state.departments.get(id);
        for (let guard = 0; current && guard < 20; guard++) { names.unshift(current.name); current = current.parentId ? state.departments.get(current.parentId) : undefined; }
        return names.join(' → ');
    }
    private static unitDept(state: State, id: string): UnitRef { return { id, name: this.deptName(state, id)!, kind: 'DEPARTMENT', path: this.deptPath(state, id) }; }
    private static unitTeam(state: State, id: string): UnitRef {
        const t = state.teams.get(id);
        return { id, name: t?.name ?? 'Team', kind: 'TEAM', path: t?.departmentId ? `${this.deptPath(state, t.departmentId)} → ${t.name}` : `${t?.name ?? 'Team'} (no department)` };
    }
    /** Whether `id` is `root` or below it. */
    private static within(state: State, id: string | null, root: string): boolean {
        let current = id ? state.departments.get(id) : undefined;
        for (let guard = 0; current && guard < 50; guard++) {
            if (current.id === root) return true;
            current = current.parentId ? state.departments.get(current.parentId) : undefined;
        }
        return false;
    }

    // ── Planning ───────────────────────────────────────────────────────────────

    private static planTransfer(state: State, input: TransferInput): Plan {
        if (input.kind === 'EMPLOYEE') return this.planEmployee(state, input);
        if (input.kind === 'TEAM') return this.planTeam(state, input);
        return this.planHead(state, input);
    }

    private static planEmployee(state: State, input: EmployeeTransferInput): Plan {
        const issues: TransferIssue[] = [];
        const ops: Op[] = [];
        const cms = [...new Set(input.companyMemberIds)];
        const srcTeam = input.source.teamId ? state.teams.get(input.source.teamId) : undefined;
        const dstTeam = input.destination.teamId ? state.teams.get(input.destination.teamId) : undefined;
        const position = (input.destination.position ?? 'TEAM_MEMBER') as TeamResultPosition;
        const srcDept = input.source.departmentId ?? srcTeam?.departmentId ?? null;
        const dstDept = input.destination.departmentId ?? dstTeam?.departmentId ?? null;
        const departmentChanges = Boolean(dstDept && dstDept !== srcDept && input.departmentMembership !== 'KEEP');

        if (input.source.teamId && !srcTeam) issues.push(blocking('SOURCE_TEAM_NOT_FOUND', 'The source team was not found.'));
        if (input.destination.teamId && !dstTeam) issues.push(blocking('DESTINATION_TEAM_NOT_FOUND', 'The destination team was not found.'));
        if (input.source.teamId && input.source.teamId === input.destination.teamId) issues.push(blocking('SAME_TEAM', 'The source and destination team are the same.'));
        if (!input.destination.teamId && !departmentChanges) issues.push(blocking('NO_CHANGE', 'Choose a destination team or a destination department.'));
        if (dstTeam && dstTeam.status !== 'ACTIVE') issues.push(blocking('DESTINATION_TEAM_NOT_ACTIVE', `${dstTeam.name} is not active.`));
        if (dstTeam && input.destination.departmentId && !this.within(state, dstTeam.departmentId, input.destination.departmentId)) {
            issues.push(blocking('TEAM_DEPARTMENT_MISMATCH', `${dstTeam.name} does not belong to ${this.deptName(state, input.destination.departmentId)}.`));
        }
        if (input.destination.departmentId) {
            const d = state.departments.get(input.destination.departmentId);
            if (!d) issues.push(blocking('DESTINATION_DEPARTMENT_NOT_FOUND', 'The destination department was not found.'));
            else if (d.status !== 'ACTIVE') issues.push(blocking('DESTINATION_DEPARTMENT_NOT_ACTIVE', `${d.name} is not active.`));
        }
        if (position === 'TEAM_LEAD' && cms.length > 1) issues.push(blocking('BULK_LEAD', 'Only one person can become the lead of a team.'));
        if (position === 'TEAM_LEAD' && dstTeam?.leadUserId && !input.destination.previousLeadPosition) {
            issues.push(blocking('DESTINATION_HAS_LEAD', `${dstTeam.name} already has a lead. Choose what the current lead continues as.`));
        }
        if (input.departmentMembership === 'MOVE' && departmentChanges && !srcDept) issues.push(blocking('SOURCE_DEPARTMENT_REQUIRED', 'Choose the department the people move out of, or add the new department without moving.'));

        for (const cm of cms) {
            const person = state.people.get(cm);
            const problem = eligibilityIssue(person, cm);
            if (problem) { issues.push(problem); continue; }
            const p = person!;
            const placement = this.placementOf(state, cm);
            if (srcTeam) {
                const from = placement.teams.get(srcTeam.id);
                if (!from) issues.push(blocking('NOT_IN_SOURCE_TEAM', `${p.name ?? 'This person'} is not in ${srcTeam.name}.`, cm));
                else {
                    ops.push({ t: 'TEAM_OUT', teamId: srcTeam.id, cm, action: 'MEMBER_TRANSFERRED_OUT' });
                    if (from === 'TEAM_LEAD') issues.push(warning('LEAD_VACANCY', `${srcTeam.name} will have no lead until one is assigned.`, cm));
                    if (from === 'TEAM_OPERATOR') {
                        const reports = [...srcTeam.reportsTo].filter(([, to]) => to === cm).length;
                        if (reports) issues.push(warning('REPORTS_RETURN_TO_LEAD', `${reports} member${reports === 1 ? '' : 's'} reporting to ${p.name ?? 'them'} will report to the team lead of ${srcTeam.name}.`, cm));
                    }
                }
            }
            if (dstTeam) {
                if (placement.teams.has(dstTeam.id)) issues.push(blocking('ALREADY_IN_DESTINATION_TEAM', `${p.name ?? 'This person'} is already in ${dstTeam.name}.`, cm));
                else ops.push({ t: 'TEAM_IN', teamId: dstTeam.id, cm, position, reportsTo: position === 'TEAM_MEMBER' ? input.destination.reportsToCompanyMemberId ?? null : null, previousLeadPosition: input.destination.previousLeadPosition ?? null, action: 'MEMBER_TRANSFERRED_IN' });
            }
            const others = [...placement.teams.keys()].filter((id) => id !== srcTeam?.id);
            if (others.length) issues.push(info('OTHER_TEAMS_KEPT', `${p.name ?? 'They'} stay${cms.length === 1 ? 's' : ''} in ${others.length} other team${others.length === 1 ? '' : 's'}.`, cm));
            if (departmentChanges && dstDept) {
                const inDst = placement.departments.get(dstDept);
                const inSrc = srcDept ? placement.departments.get(srcDept) : undefined;
                if (input.departmentMembership === 'MOVE' && srcDept) {
                    if (!inSrc) issues.push(warning('NOT_IN_SOURCE_DEPARTMENT', `${p.name ?? 'This person'} has no membership in ${this.deptName(state, srcDept)}; the new department is added.`, cm));
                    else if (inSrc.position === 'HEAD' || inSrc.position === 'ASSISTANT_HEAD') {
                        issues.push(blocking('LEADERSHIP_IN_SOURCE_DEPARTMENT', `${p.name ?? 'This person'} is the ${POSITION_TITLE[inSrc.position]} of ${this.deptName(state, srcDept)}. Use the department head transfer or change the leadership first.`, cm));
                    } else {
                        ops.push({ t: 'DEPT_END', departmentId: srcDept, cm, reason: 'Transferred to another department' });
                        if (inSrc.isPrimary) issues.push(warning('PRIMARY_DEPARTMENT_CHANGES', `${p.name ?? 'Their'} primary department becomes ${this.deptName(state, dstDept)}.`, cm));
                    }
                    if (!inDst) ops.push({ t: 'DEPT_JOIN', departmentId: dstDept, cm, position: 'MEMBER', primary: Boolean(inSrc?.isPrimary) && inSrc?.position === 'MEMBER' });
                } else if (input.departmentMembership === 'ADD' && !inDst) {
                    ops.push({ t: 'DEPT_JOIN', departmentId: dstDept, cm, position: 'MEMBER', primary: false });
                }
            } else if (dstDept && dstDept !== srcDept && input.departmentMembership === 'KEEP' && !placement.departments.has(dstDept)) {
                issues.push(info('DEPARTMENT_NOT_CHANGED', `${p.name ?? 'This person'} keeps their department memberships; they are not added to ${this.deptName(state, dstDept)}.`, cm));
            }
        }
        if (srcTeam?.projectIds.length && dstTeam?.id !== srcTeam.id) {
            issues.push(warning('PROJECT_ACCESS_THROUGH_TEAM', `${srcTeam.name} has ${srcTeam.projectIds.length} linked project${srcTeam.projectIds.length === 1 ? '' : 's'}. Access that came only through the team ends; project ownership and direct assignments stay.`));
        }
        const teamIds = [srcTeam?.id, dstTeam?.id].filter(Boolean) as string[];
        const departmentIds = [...new Set([srcDept, dstDept].filter(Boolean) as string[])];
        const names = cms.map((cm) => state.people.get(cm)?.name ?? 'Employee');
        const who = names.length === 1 ? names[0] : `${names.length} employees`;
        const toText = dstTeam ? `${dstTeam.name} as ${POSITION_TITLE[position]}` : this.deptName(state, dstDept) ?? 'the destination';
        return {
            operation: 'TRANSFER', kind: 'EMPLOYEE', mode: null,
            summary: `Transfer ${who}${srcTeam ? ` from ${srcTeam.name}` : srcDept ? ` from ${this.deptName(state, srcDept)}` : ''} to ${toText}`,
            source: srcTeam ? this.unitTeam(state, srcTeam.id) : srcDept ? this.unitDept(state, srcDept) : null,
            destination: dstTeam ? this.unitTeam(state, dstTeam.id) : dstDept ? this.unitDept(state, dstDept) : null,
            subjects: cms.map((cm) => ({ cm })), ops, issues, teamIds, departmentIds, leadershipDepartments: [], team: null,
        };
    }

    private static planTeam(state: State, input: TeamTransferInput): Plan {
        const issues: TransferIssue[] = [];
        const team = state.teams.get(input.teamId);
        const dst = state.departments.get(input.destination.departmentId);
        if (!team) issues.push(blocking('TEAM_NOT_FOUND', 'The team was not found.'));
        else if (team.status === 'ARCHIVED') issues.push(blocking('TEAM_ARCHIVED', 'Restore this team before moving it.'));
        else if (!team.departmentId) issues.push(blocking('USE_TEAM_MAPPING', 'This team has no department yet. Use Teams Without Department → Assign Department.'));
        else if (team.departmentId === input.destination.departmentId) issues.push(blocking('SAME_DEPARTMENT', 'The team is already in this department.'));
        if (!dst) issues.push(blocking('DESTINATION_DEPARTMENT_NOT_FOUND', 'The destination department was not found.'));
        else if (dst.status !== 'ACTIVE') issues.push(blocking('DESTINATION_DEPARTMENT_NOT_ACTIVE', `${dst.name} is not active.`));
        const everyone = team ? [...(team.leadUserId ? [team.leadUserId] : []), ...team.memberUserIds] : [];
        const cmByUser = new Map([...state.people.values()].map((p) => [p.userId, p.companyMemberId]));
        const cms = everyone.map((u) => cmByUser.get(u)).filter(Boolean) as string[];
        let notIn = 0;
        for (const cm of cms) if (!(state.memberships.get(cm) ?? []).some((m) => m.departmentId === input.destination.departmentId)) notIn++;
        if (notIn) {
            issues.push(input.memberResolution === 'ADD_SECONDARY_MEMBERSHIP'
                ? info('MEMBERSHIPS_ADDED', `${notIn} ${notIn === 1 ? 'person gets' : 'people get'} a secondary membership in ${dst?.name ?? 'the department'}; primary departments do not change.`)
                : warning('DEPARTMENT_MEMBERSHIP_CONFLICTS', `${notIn} ${notIn === 1 ? 'person is' : 'people are'} not members of ${dst?.name ?? 'the department'} and keep their own departments.`));
        }
        if (team?.projectIds.length) issues.push(info('PROJECTS_STAY', `${team.projectIds.length} linked project${team.projectIds.length === 1 ? '' : 's'} stay linked to the team.`));
        issues.push(info('TEAM_POLICIES_KEPT', 'The team keeps its id, people, projects and its own permission policies. Department policies of the new department apply instead of the old ones.'));
        const ops: Op[] = team && dst ? [{ t: 'TEAM_MOVE', teamId: team.id, departmentId: dst.id }] : [];
        if (team && dst && input.memberResolution === 'ADD_SECONDARY_MEMBERSHIP' && notIn) ops.push({ t: 'DEPT_ADD_SECONDARY', departmentId: dst.id, cms });
        return {
            operation: 'TRANSFER', kind: 'TEAM', mode: null,
            summary: `Move ${team?.name ?? 'team'} from ${this.deptName(state, team?.departmentId) ?? 'no department'} to ${dst?.name ?? 'department'}`,
            source: team?.departmentId ? this.unitDept(state, team.departmentId) : null,
            destination: dst ? this.unitDept(state, dst.id) : null,
            subjects: cms.map((cm) => ({ cm })), ops, issues,
            teamIds: team ? [team.id] : [], departmentIds: [team?.departmentId, dst?.id].filter(Boolean) as string[], leadershipDepartments: [],
            team: team ? { id: team.id, name: team.name, people: cms.length, projects: team.projectIds.length, policies: 0 } : null,
        };
    }

    private static planHead(state: State, input: HeadTransferInput): Plan {
        const issues: TransferIssue[] = [];
        const ops: Op[] = [];
        const cm = input.companyMemberId;
        const person = state.people.get(cm);
        const src = state.departments.get(input.source.departmentId);
        const dst = state.departments.get(input.destination.departmentId);
        const problem = eligibilityIssue(person, cm);
        if (problem) issues.push(problem);
        if (!src) issues.push(blocking('SOURCE_DEPARTMENT_NOT_FOUND', 'The source department was not found.'));
        if (!dst) issues.push(blocking('DESTINATION_DEPARTMENT_NOT_FOUND', 'The destination department was not found.'));
        else if (dst.status !== 'ACTIVE') issues.push(blocking('DESTINATION_DEPARTMENT_NOT_ACTIVE', `${dst.name} is not active.`));
        if (src && dst && src.id === dst.id) issues.push(blocking('SAME_DEPARTMENT', 'Choose another department.'));
        const placement = this.placementOf(state, cm);
        if (src && placement.departments.get(src.id)?.position !== 'HEAD') issues.push(blocking('NOT_HEAD_OF_SOURCE', `${person?.name ?? 'This person'} is not the head of ${src.name}.`, cm));
        if (dst?.headCompanyMemberId && dst.headCompanyMemberId !== cm) {
            if (!input.destination.previousHeadPosition) issues.push(blocking('DESTINATION_HAS_HEAD', `${dst.name} already has a head. Choose what the current head becomes.`));
            else if (input.destination.previousHeadPosition === 'ASSISTANT_HEAD' && dst.assistantCount + 1 - (placement.departments.get(dst.id)?.position === 'ASSISTANT_HEAD' ? 1 : 0) > MAX_ASSISTANT_HEADS) {
                issues.push(blocking('ASSISTANT_LIMIT', `${dst.name} cannot have more than ${MAX_ASSISTANT_HEADS} assistant heads.`));
            }
        }
        if (src) issues.push(warning('SOURCE_HEAD_VACANCY', `${src.name} will have no head until one is assigned.`, cm));
        if (!issues.some((i) => i.severity === 'BLOCKING') && src && dst) {
            const srcMembership = placement.departments.get(src.id)!;
            if (input.sourceMembership === 'END') ops.push({ t: 'DEPT_END', departmentId: src.id, cm, reason: 'Transferred as head to another department' });
            else ops.push({ t: 'DEPT_POSITION', departmentId: src.id, cm, position: 'MEMBER' });
            if (dst.headCompanyMemberId && dst.headCompanyMemberId !== cm) ops.push({ t: 'DEPT_DEMOTE_HEAD', departmentId: dst.id, to: input.destination.previousHeadPosition! });
            ops.push({ t: 'DEPT_JOIN', departmentId: dst.id, cm, position: 'HEAD', primary: input.sourceMembership === 'END' && srcMembership.isPrimary });
            if (input.sourceMembership === 'END' && srcMembership.isPrimary) issues.push(warning('PRIMARY_DEPARTMENT_CHANGES', `${person?.name ?? 'Their'} primary department becomes ${dst.name}.`, cm));
        }
        return {
            operation: 'TRANSFER', kind: 'DEPARTMENT_HEAD', mode: null,
            summary: `Transfer ${person?.name ?? 'the head'} from head of ${src?.name ?? 'department'} to head of ${dst?.name ?? 'department'}`,
            source: src ? this.unitDept(state, src.id) : null, destination: dst ? this.unitDept(state, dst.id) : null,
            subjects: [{ cm }], ops, issues, teamIds: [], departmentIds: [src?.id, dst?.id].filter(Boolean) as string[],
            leadershipDepartments: [src?.id, dst?.id].filter(Boolean) as string[], team: null,
        };
    }

    private static planSwap(state: State, input: SwapInput): Plan {
        const issues: TransferIssue[] = [];
        const ops: Op[] = [];
        const { a, b } = input;
        const pa = state.people.get(a.companyMemberId);
        const pb = state.people.get(b.companyMemberId);
        for (const [p, cm] of [[pa, a.companyMemberId], [pb, b.companyMemberId]] as const) { const problem = eligibilityIssue(p, cm); if (problem) issues.push(problem); }
        const leadership = input.mode === 'LEADERSHIP_ONLY';
        let summary = '';
        let source: UnitRef | null = null;
        let destination: UnitRef | null = null;
        const teamIds: string[] = [];
        const departmentIds: string[] = [];
        const leadershipDepartments: string[] = [];

        if (input.kind === 'DEPARTMENT_HEAD') {
            const da = state.departments.get(a.unitId);
            const db = state.departments.get(b.unitId);
            if (!da || !db) issues.push(blocking('DEPARTMENT_NOT_FOUND', 'A department was not found.'));
            for (const [d, cm, p] of [[da, a.companyMemberId, pa], [db, b.companyMemberId, pb]] as const) {
                if (!d) continue;
                if (d.status !== 'ACTIVE') issues.push(blocking('DEPARTMENT_NOT_ACTIVE', `${d.name} is not active.`));
                if (d.headCompanyMemberId !== cm) issues.push(blocking('NOT_HEAD', `${p?.name ?? 'This person'} is not the head of ${d.name}.`, cm));
            }
            if (leadership && input.previousPosition === 'ASSISTANT_HEAD') {
                for (const d of [da, db]) if (d && d.assistantCount + 1 > MAX_ASSISTANT_HEADS) issues.push(blocking('ASSISTANT_LIMIT', `${d.name} cannot have more than ${MAX_ASSISTANT_HEADS} assistant heads.`));
            }
            if (da && db && !issues.some((i) => i.severity === 'BLOCKING')) {
                const ma = this.placementOf(state, a.companyMemberId);
                const mb = this.placementOf(state, b.companyMemberId);
                if (leadership) {
                    ops.push({ t: 'DEPT_POSITION', departmentId: da.id, cm: a.companyMemberId, position: input.previousPosition! });
                    ops.push({ t: 'DEPT_POSITION', departmentId: db.id, cm: b.companyMemberId, position: input.previousPosition! });
                    ops.push({ t: 'DEPT_JOIN', departmentId: db.id, cm: a.companyMemberId, position: 'HEAD', primary: false });
                    ops.push({ t: 'DEPT_JOIN', departmentId: da.id, cm: b.companyMemberId, position: 'HEAD', primary: false });
                    issues.push(info('LEADERSHIP_ONLY', `Only the head positions change hands. Both stay members of their current department as ${POSITION_TITLE[input.previousPosition!]}.`));
                } else {
                    ops.push({ t: 'DEPT_END', departmentId: da.id, cm: a.companyMemberId, reason: 'Swapped with another department head' });
                    ops.push({ t: 'DEPT_END', departmentId: db.id, cm: b.companyMemberId, reason: 'Swapped with another department head' });
                    ops.push({ t: 'DEPT_JOIN', departmentId: db.id, cm: a.companyMemberId, position: 'HEAD', primary: Boolean(ma.departments.get(da.id)?.isPrimary) });
                    ops.push({ t: 'DEPT_JOIN', departmentId: da.id, cm: b.companyMemberId, position: 'HEAD', primary: Boolean(mb.departments.get(db.id)?.isPrimary) });
                    issues.push(info('WITH_MEMBERSHIP', 'Both people leave their current department and join the other one as its head. Their teams do not change.'));
                }
                summary = `Swap department heads: ${pa?.name ?? 'A'} (${da.name}) ↔ ${pb?.name ?? 'B'} (${db.name})`;
                source = this.unitDept(state, da.id); destination = this.unitDept(state, db.id);
                departmentIds.push(da.id, db.id); leadershipDepartments.push(da.id, db.id);
            }
        } else {
            const position: TeamResultPosition = input.kind;
            const ta = state.teams.get(a.unitId);
            const tb = state.teams.get(b.unitId);
            if (!ta || !tb) issues.push(blocking('TEAM_NOT_FOUND', 'A team was not found.'));
            const posOf = (t: TeamFacts | undefined, p: Person | undefined): TeamResultPosition | null => {
                if (!t || !p) return null;
                return t.leadUserId === p.userId ? 'TEAM_LEAD' : t.operatorUserIds.includes(p.userId) ? 'TEAM_OPERATOR' : t.memberUserIds.includes(p.userId) ? 'TEAM_MEMBER' : null;
            };
            for (const [t, p, cm] of [[ta, pa, a.companyMemberId], [tb, pb, b.companyMemberId]] as const) {
                if (!t || !p) continue;
                if (t.status !== 'ACTIVE') issues.push(blocking('TEAM_NOT_ACTIVE', `${t.name} is not active.`));
                if (posOf(t, p) !== position) issues.push(blocking('POSITION_MISMATCH', `${p.name ?? 'This person'} is not the ${POSITION_TITLE[position]} of ${t.name}.`, cm));
            }
            if (ta && tb && pa && pb) {
                const aInB = posOf(tb, pa);
                const bInA = posOf(ta, pb);
                if (!leadership && (aInB || bInA)) issues.push(blocking('INVALID_MEMBERSHIP', `${aInB ? pa.name : pb.name} is already in ${aInB ? tb.name : ta.name}. Swapping would create a duplicate membership.`));
                if (leadership && ((aInB && aInB !== 'TEAM_MEMBER' && aInB !== 'TEAM_OPERATOR') || (bInA && bInA !== 'TEAM_MEMBER' && bInA !== 'TEAM_OPERATOR'))) issues.push(blocking('INVALID_MEMBERSHIP', 'A person cannot lead two of these teams at once.'));
            }
            const crossDepartment = ta && tb && ta.departmentId !== tb.departmentId;
            if (crossDepartment && !leadership && input.departmentMembership === 'MOVE') {
                for (const [p, from, cm] of [[pa, ta!.departmentId, a.companyMemberId], [pb, tb!.departmentId, b.companyMemberId]] as const) {
                    const m = from ? this.placementOf(state, cm).departments.get(from) : undefined;
                    if (m && (m.position === 'HEAD' || m.position === 'ASSISTANT_HEAD')) issues.push(blocking('LEADERSHIP_IN_SOURCE_DEPARTMENT', `${p?.name ?? 'This person'} leads ${this.deptName(state, from)}. Keep department memberships or change the leadership first.`, cm));
                }
            } else if (crossDepartment && !leadership) {
                issues.push(info('DEPARTMENTS_KEPT', 'The teams are in different departments. Department memberships are kept as they are.'));
            }
            if (ta && tb && pa && pb && !issues.some((i) => i.severity === 'BLOCKING')) {
                const reportsA = position === 'TEAM_OPERATOR' ? [...ta.reportsTo].filter(([, to]) => to === a.companyMemberId).map(([cm]) => cm) : [];
                const reportsB = position === 'TEAM_OPERATOR' ? [...tb.reportsTo].filter(([, to]) => to === b.companyMemberId).map(([cm]) => cm) : [];
                if (leadership) {
                    const demote = input.previousPosition as 'TEAM_OPERATOR' | 'TEAM_MEMBER';
                    ops.push({ t: 'TEAM_OUT', teamId: ta.id, cm: a.companyMemberId, demoteTo: demote, action: 'MEMBER_SWAPPED', related: b.companyMemberId });
                    ops.push({ t: 'TEAM_OUT', teamId: tb.id, cm: b.companyMemberId, demoteTo: demote, action: 'MEMBER_SWAPPED', related: a.companyMemberId });
                    ops.push({ t: 'TEAM_IN', teamId: tb.id, cm: a.companyMemberId, position: 'TEAM_LEAD', allowPromotion: true, action: 'MEMBER_SWAPPED', related: b.companyMemberId });
                    ops.push({ t: 'TEAM_IN', teamId: ta.id, cm: b.companyMemberId, position: 'TEAM_LEAD', allowPromotion: true, action: 'MEMBER_SWAPPED', related: a.companyMemberId });
                    issues.push(info('LEADERSHIP_ONLY', `Only the lead positions change hands. Both stay in their current team as ${POSITION_TITLE[demote]} and also join the other team as its lead.`));
                } else {
                    ops.push({ t: 'TEAM_OUT', teamId: ta.id, cm: a.companyMemberId, action: 'MEMBER_SWAPPED', related: b.companyMemberId });
                    ops.push({ t: 'TEAM_OUT', teamId: tb.id, cm: b.companyMemberId, action: 'MEMBER_SWAPPED', related: a.companyMemberId });
                    ops.push({ t: 'TEAM_IN', teamId: tb.id, cm: a.companyMemberId, position, action: 'MEMBER_SWAPPED', related: b.companyMemberId });
                    ops.push({ t: 'TEAM_IN', teamId: ta.id, cm: b.companyMemberId, position, action: 'MEMBER_SWAPPED', related: a.companyMemberId });
                    if (reportsA.length) ops.push({ t: 'TEAM_CARRY_REPORTS', teamId: ta.id, members: reportsA, toCm: b.companyMemberId });
                    if (reportsB.length) ops.push({ t: 'TEAM_CARRY_REPORTS', teamId: tb.id, members: reportsB, toCm: a.companyMemberId });
                    if (reportsA.length || reportsB.length) issues.push(info('REPORTS_CARRIED', 'Members who reported to an operator now report to the operator who takes the place.'));
                    if (position === 'TEAM_MEMBER') issues.push(info('REPORTING_RESET', 'Both members report to the lead of their new team until a reporting operator is chosen.'));
                    if (crossDepartment && input.departmentMembership === 'MOVE') {
                        for (const [cm, from, to] of [[a.companyMemberId, ta.departmentId, tb.departmentId], [b.companyMemberId, tb.departmentId, ta.departmentId]] as const) {
                            const pl = this.placementOf(state, cm);
                            const m = from ? pl.departments.get(from) : undefined;
                            if (from && m) ops.push({ t: 'DEPT_END', departmentId: from, cm, reason: 'Swapped into a team of another department' });
                            if (to && !pl.departments.has(to)) ops.push({ t: 'DEPT_JOIN', departmentId: to, cm, position: 'MEMBER', primary: Boolean(m?.isPrimary) });
                        }
                    }
                }
                summary = `Swap ${POSITION_TITLE[position]}s: ${pa.name ?? 'A'} (${ta.name}) ↔ ${pb.name ?? 'B'} (${tb.name})`;
                source = this.unitTeam(state, ta.id); destination = this.unitTeam(state, tb.id);
                teamIds.push(ta.id, tb.id);
                departmentIds.push(...([ta.departmentId, tb.departmentId].filter(Boolean) as string[]));
            }
        }
        return {
            operation: 'SWAP', kind: input.kind, mode: input.mode, summary: summary || 'Swap', source, destination,
            subjects: [{ cm: a.companyMemberId, side: 'A' }, { cm: b.companyMemberId, side: 'B' }], ops, issues,
            teamIds, departmentIds: [...new Set(departmentIds)], leadershipDepartments, team: null,
        };
    }

    // ── Simulation and impact ──────────────────────────────────────────────────

    /** The placements after the plan (pure). */
    private static simulate(state: State, plan: Plan): { after: Map<string, Placement>; teamDept: Map<string, string | null> } {
        const after = new Map<string, Placement>();
        const of = (cm: string) => {
            if (!after.has(cm)) { const p = this.placementOf(state, cm); after.set(cm, { departments: new Map(p.departments), teams: new Map(p.teams) }); }
            return after.get(cm)!;
        };
        for (const s of plan.subjects) of(s.cm);
        const teamDept = new Map([...state.teams.values()].map((t) => [t.id, t.departmentId]));
        for (const op of plan.ops) {
            switch (op.t) {
                case 'TEAM_OUT': if (op.demoteTo) of(op.cm).teams.set(op.teamId, op.demoteTo); else of(op.cm).teams.delete(op.teamId); break;
                case 'TEAM_IN': of(op.cm).teams.set(op.teamId, op.position); break;
                case 'DEPT_END': of(op.cm).departments.delete(op.departmentId); break;
                case 'DEPT_POSITION': { const m = of(op.cm).departments.get(op.departmentId); if (m) m.position = op.position; break; }
                case 'DEPT_JOIN': { const pl = of(op.cm); const m = pl.departments.get(op.departmentId); pl.departments.set(op.departmentId, { position: op.position, isPrimary: m?.isPrimary || op.primary }); break; }
                case 'TEAM_MOVE': teamDept.set(op.teamId, op.departmentId); break;
                case 'DEPT_ADD_SECONDARY': for (const cm of op.cms) { if (after.has(cm) && !of(cm).departments.has(op.departmentId)) of(cm).departments.set(op.departmentId, { position: 'MEMBER', isPrimary: false }); } break;
                default: break;
            }
        }
        return { after, teamDept };
    }

    private static view(state: State, placement: Placement, teamDept: Map<string, string | null>): PersonPlacement {
        return {
            departments: [...placement.departments].map(([id, m]) => ({ id, name: this.deptName(state, id)!, position: m.position, isPrimary: m.isPrimary })),
            teams: [...placement.teams].map(([id, position]) => ({ id, name: this.teamName(state, id), position, department: this.deptName(state, teamDept.get(id) ?? null) })),
        };
    }

    private static pathsOf(state: State, userId: string, placement: Placement, teamDept: Map<string, string | null>, tree: Map<string, any>): OrgPath[] {
        return buildPaths({
            userId,
            departmentMemberships: [...placement.departments].map(([departmentId, m]) => ({ departmentId, position: m.position, isPrimary: m.isPrimary })),
            teams: [...placement.teams].map(([id, position]) => ({ id, leadId: position === 'TEAM_LEAD' ? userId : null, memberIds: position === 'TEAM_LEAD' ? [] : [userId], departmentId: teamDept.get(id) ?? null })),
            teamPositions: new Map([...placement.teams].map(([id, position]) => [id, position])),
            tree,
        });
    }

    private static async impact(state: State, plan: Plan): Promise<{ subjects: SubjectImpact[]; mode: string }> {
        const companyId = state.companyId;
        const mode = OrgPermissionEngine.mode(companyId);
        const [set, tree] = await Promise.all([OrgPermissionEngine.policySet(companyId), OrgPermissionEngine.departments(companyId)]);
        const { after, teamDept } = this.simulate(state, plan);
        const originalTeamDept = new Map([...state.teams.values()].map((t) => [t.id, t.departmentId]));
        // ORG 7A: every subject (no sample); the lookups below are batched per request, not per person.
        const subjects = plan.subjects;
        const people = subjects.map((s) => state.people.get(s.cm)).filter(Boolean) as Person[];
        const userOids = people.map((p) => toOid(p.userId));
        const company = toOid(companyId);
        const [members, inCharge, tasks] = userOids.length ? await Promise.all([
            ProjectTeamMember.aggregate([{ $match: { userId: { $in: userOids } } }, { $group: { _id: '$userId', n: { $sum: 1 }, projects: { $addToSet: '$projectId' } } }]),
            ProjectInCharge.aggregate([{ $match: { userId: { $in: userOids } } }, { $group: { _id: '$userId', n: { $sum: 1 }, projects: { $addToSet: '$projectId' } } }]),
            // Open tasks per person and status (exact counts; status names resolved once below).
            Task.aggregate([
                { $match: { companyId: company, assignedToId: { $in: userOids }, isArchived: { $ne: true }, completedDate: null } },
                { $group: { _id: { user: '$assignedToId', status: '$statusId' }, n: { $sum: 1 } } },
            ]),
        ]) : [[], [], []];
        const statusIds = [...new Set((tasks as any[]).map((t) => t._id?.status).filter(Boolean).map(String))];
        const closedStatuses = new Set<string>();
        if (statusIds.length) {
            // Task.statusId refers to the 'Status' model (registered by the tasks module).
            const StatusModel: any = Task.db.models.Status ?? null;
            if (StatusModel) {
                const rows: any[] = await StatusModel.find({ _id: { $in: statusIds.map(toOid) } }).select('name').lean();
                for (const r of rows) if (PENDING_TASK.test(String(r.name ?? ''))) closedStatuses.add(String(r._id));
            }
        }
        const openTasksOf = new Map<string, number>();
        for (const t of tasks as any[]) {
            if (t._id?.status && closedStatuses.has(String(t._id.status))) continue;
            const uid = String(t._id?.user);
            openTasksOf.set(uid, (openTasksOf.get(uid) ?? 0) + (t.n ?? 0));
        }
        const leftTeams = new Set(plan.ops.filter((o) => o.t === 'TEAM_OUT' && !o.demoteTo).map((o) => (o as any).teamId as string));
        const nameOfKey = (key: string): string => {
            if (key === 'COMPANY') return 'Company';
            const [kind, ...rest] = key.split(':');
            if (kind === 'DEPARTMENT') return this.deptName(state, rest[0]) ?? 'Department';
            if (kind === 'TEAM') return this.teamName(state, rest[0]);
            if (kind === 'POSITION') return `${POSITION_TITLE[rest[2]] ?? rest[2]} · ${rest[0] === 'COMPANY' ? 'company' : rest[0] === 'DEPARTMENT' ? this.deptName(state, rest[1]) : this.teamName(state, rest[1])}`;
            return key;
        };
        const policyKeys = (paths: OrgPath[]): string[] => {
            const keys = new Set<string>();
            if (set.byKey.has('COMPANY')) keys.add('COMPANY');
            for (const p of paths) {
                for (const d of p.departmentChain) { if (set.byKey.has(`DEPARTMENT:${d}`)) keys.add(`DEPARTMENT:${d}`); const k = `POSITION:DEPARTMENT:${d}:${p.position}`; if (set.byKey.has(k)) keys.add(k); }
                if (p.teamId && set.byKey.has(`TEAM:${p.teamId}`)) keys.add(`TEAM:${p.teamId}`);
                if (p.teamId && set.byKey.has(`POSITION:TEAM:${p.teamId}:${p.position}`)) keys.add(`POSITION:TEAM:${p.teamId}:${p.position}`);
                if (set.byKey.has(`POSITION:COMPANY:-:${p.position}`)) keys.add(`POSITION:COMPANY:-:${p.position}`);
            }
            return [...keys].map(nameOfKey);
        };
        const summary = (paths: OrgPath[], permission: string) => {
            const decision = resolveOrg(set, paths, permission, widestScope(permission), resolveOptionsFor(permission));
            const hold = holdGeneral(decision);
            const widest = decision.grants.reduce<string | null>((acc, g) => (!acc || scopeRank(g.scope) > scopeRank(acc as any) ? g.scope : acc), null);
            return { hold, widest };
        };
        const out: SubjectImpact[] = [];
        for (const s of subjects) {
            const p = state.people.get(s.cm);
            if (!p) continue;
            const before = this.placementOf(state, s.cm);
            const next = after.get(s.cm) ?? before;
            const pathsBefore = this.pathsOf(state, p.userId, before, originalTeamDept, tree);
            const pathsAfter = this.pathsOf(state, p.userId, next, teamDept, tree);
            const permissions: PermissionImpact = { gained: [], lost: [], scopeChanged: [], basis: mode === 'enforce' ? 'ENFORCED' : 'ESTIMATE', policiesBefore: policyKeys(pathsBefore), policiesAfter: policyKeys(pathsAfter) };
            for (const permission of ORG_EDITABLE_PERMISSIONS) {
                const b = summary(pathsBefore, permission);
                const a = summary(pathsAfter, permission);
                if (b.hold !== 'HELD' && a.hold === 'HELD') permissions.gained.push(permission);
                else if (b.hold === 'HELD' && a.hold !== 'HELD') permissions.lost.push(permission);
                else if (b.hold === 'NONE' && a.hold === 'NOT_HELD') permissions.lost.push(permission);
                else if (b.hold === 'HELD' && a.hold === 'HELD' && b.widest !== a.widest) permissions.scopeChanged.push(permission);
            }
            const m = (members as any[]).find((x) => String(x._id) === p.userId);
            const c = (inCharge as any[]).find((x) => String(x._id) === p.userId);
            const direct = new Set([...(m?.projects ?? []), ...(c?.projects ?? [])].map(String));
            const throughTeam = new Set<string>();
            for (const teamId of leftTeams) if (before.teams.has(teamId)) for (const pid of state.teams.get(teamId)?.projectIds ?? []) if (!direct.has(pid)) throughTeam.add(pid);
            const openTasks = openTasksOf.get(p.userId) ?? 0;
            // Reporting: in the source team (operators keep members), and the person's reporting person after.
            const sourceTeamId = plan.ops.find((o) => o.t === 'TEAM_OUT' && (o as any).cm === s.cm) as any;
            const destTeamOp = plan.ops.find((o) => o.t === 'TEAM_IN' && (o as any).cm === s.cm) as any;
            const st = sourceTeamId ? state.teams.get(sourceTeamId.teamId) : undefined;
            const dt = destTeamOp ? state.teams.get(destTeamOp.teamId) : undefined;
            const reportsToCm = st?.reportsTo.get(s.cm) ?? null;
            const nameOfCm = (cm: string | null) => (cm ? state.people.get(cm)?.name ?? 'Operator' : null);
            const leadName = (t?: TeamFacts) => (t?.leadUserId ? [...state.people.values()].find((x) => x.userId === t.leadUserId)?.name ?? 'Team lead' : null);
            const issues = plan.issues.filter((i) => i.companyMemberId === s.cm);
            if (openTasks) issues.push(info('OPEN_TASKS_STAY', `${openTasks} open task${openTasks === 1 ? '' : 's'} stay assigned to ${p.name ?? 'them'}.`, s.cm));
            if (throughTeam.size) issues.push(warning('TEAM_PROJECT_ACCESS_ENDS', `Access to ${throughTeam.size} project${throughTeam.size === 1 ? '' : 's'} came only through the team being left.`, s.cm));
            out.push({
                companyMemberId: s.cm, userId: p.userId, name: p.name, avatar: p.avatar, side: s.side,
                current: this.view(state, before, originalTeamDept), after: this.view(state, next, teamDept),
                leadership: [
                    ...[...before.departments].filter(([, x]) => x.position === 'HEAD' || x.position === 'ASSISTANT_HEAD').map(([id, x]) => ({ unit: this.deptName(state, id)!, position: x.position })),
                    ...[...before.teams].filter(([, pos]) => pos === 'TEAM_LEAD').map(([id, pos]) => ({ unit: this.teamName(state, id), position: pos })),
                ],
                reporting: {
                    reportsTo: st ? (reportsToCm ? nameOfCm(reportsToCm) : st.leadUserId === p.userId ? 'Department head' : leadName(st)) : null,
                    reportsFromCount: st ? [...st.reportsTo].filter(([, to]) => to === s.cm).length : 0,
                    after: dt ? (destTeamOp.position === 'TEAM_LEAD' ? 'Department head' : destTeamOp.reportsTo ? nameOfCm(destTeamOp.reportsTo) : destTeamOp.position === 'TEAM_OPERATOR' ? leadName(dt) : leadName(dt)) : null,
                },
                projects: { assigned: m?.n ?? 0, inCharge: c?.n ?? 0, throughSourceTeam: throughTeam.size },
                tasks: { open: openTasks },
                permissions,
                issues,
            });
        }
        return { subjects: out, mode };
    }

    private static basisOf(state: State, plan: Plan): TransferBasis {
        const teams: TransferBasis['teams'] = {};
        const departments: TransferBasis['departments'] = {};
        for (const id of plan.teamIds) { const t = state.teams.get(id); if (t) teams[id] = { version: t.version, leadershipVersion: t.leadershipVersion }; }
        for (const id of plan.departmentIds) { const d = state.departments.get(id); if (d) departments[id] = { version: d.version, leadershipVersion: d.leadershipVersion, membershipVersion: d.membershipVersion }; }
        return { teams, departments };
    }

    private static unitIdsOf(input: TransferInput | SwapInput, swap: boolean) {
        if (swap) {
            const s = input as SwapInput;
            const cms = [s.a.companyMemberId, s.b.companyMemberId];
            return s.kind === 'DEPARTMENT_HEAD' ? { cms, teamIds: [], departmentIds: [s.a.unitId, s.b.unitId] } : { cms, teamIds: [s.a.unitId, s.b.unitId], departmentIds: [] };
        }
        const t = input as TransferInput;
        if (t.kind === 'EMPLOYEE') return { cms: t.companyMemberIds, teamIds: [t.source.teamId, t.destination.teamId].filter(Boolean) as string[], departmentIds: [t.source.departmentId, t.destination.departmentId].filter(Boolean) as string[] };
        if (t.kind === 'TEAM') return { cms: [], teamIds: [t.teamId], departmentIds: [t.destination.departmentId] };
        return { cms: [t.companyMemberId], teamIds: [], departmentIds: [t.source.departmentId, t.destination.departmentId] };
    }

    /** Team transfers: the people of the team are the subjects (their ids are read from the team). */
    private static async withTeamPeople(companyId: string, input: TransferInput | SwapInput, swap: boolean, base: { cms: string[]; teamIds: string[]; departmentIds: string[] }, session?: ClientSession) {
        if (swap || (input as TransferInput).kind !== 'TEAM') return base;
        const q = Team.findOne({ _id: toOid((input as TeamTransferInput).teamId), companyId: toOid(companyId) }).select('leadId memberIds');
        if (session) q.session(session);
        const team: any = await q.lean();
        if (!team) return base;
        const userIds = [...(team.leadId ? [team.leadId] : []), ...(team.memberIds ?? [])];
        const q2 = (await import('../../companyadmin/invitations/company-member.model.js')).CompanyMember.find({ companyId: toOid(companyId), userId: { $in: userIds } }).select('_id');
        if (session) q2.session(session);
        const members: any[] = await q2.lean();
        return { ...base, cms: members.map((m) => String(m._id)) };
    }

    // ── Public API ─────────────────────────────────────────────────────────────

    /** Builds the plan from the current state (or the session's), with the state. */
    static async planFor(companyId: string, input: TransferInput | SwapInput, swap: boolean, session?: ClientSession): Promise<{ state: State; plan: Plan }> {
        const ids = await this.withTeamPeople(companyId, input, swap, this.unitIdsOf(input, swap), session);
        const state = await this.loadState(companyId, ids, session);
        const plan = swap ? this.planSwap(state, input as SwapInput) : this.planTransfer(state, input as TransferInput);
        return { state, plan };
    }

    static async preview(companyId: string, input: TransferInput | SwapInput, swap: boolean, page = 1): Promise<TransferPreview> {
        const { state, plan } = await this.planFor(companyId, input, swap);
        const { subjects, mode } = await this.impact(state, plan);
        let team = plan.team;
        if (team) {
            const { OrgPermissionPolicy } = await import('../permissions/org-permission.models.js');
            team = { ...team, policies: await OrgPermissionPolicy.countDocuments({ companyId: toOid(companyId), targetKey: { $in: [`TEAM:${team.id}`] }, status: 'PUBLISHED' }) };
        }
        return {
            operation: plan.operation, kind: plan.kind as any, mode: plan.mode as any, summary: plan.summary, source: plan.source, destination: plan.destination,
            subjects: pageOf(subjects, page), subjectTotals: totalsOf(subjects, page), team, issues: plan.issues.filter((i) => !i.companyMemberId),
            basis: this.basisOf(state, plan), canExecute: !plan.issues.some((i) => i.severity === 'BLOCKING'),
            rolloutMode: mode, enforced: mode === 'enforce',
            note: mode === 'enforce'
                ? 'Organization permission changes apply as soon as this is confirmed. Module Access, subscription and individual permissions still apply.'
                : 'Organization permission changes are an estimate: organization policies are not enforced for your company yet. Relationship-based access (teams, departments) changes now.',
        };
    }

    /**
     * Applies a transfer or swap in one transaction. `basis` must equal the preview's (409
     * STALE_PREVIEW otherwise); blocking issues refuse it (400/409 with the first issue's code).
     */
    static async execute(actor: { companyId: string; userId: string; authorizedAs: 'COMPANY_ADMIN' | 'DELEGATED' | 'APPROVAL'; approvalRequestId?: string | null }, input: TransferInput | SwapInput, swap: boolean, basis: TransferBasis, reason: string | null) {
        const companyId = actor.companyId;
        const revokedLeads: { userId: string; teamId: string }[] = [];
        const demotedMembers: string[] = [];
        let result: { id: string; plan: Plan; subjects: SubjectImpact[] } | null = null;
        try {
            result = await DepartmentManagementService.inCompanyTransaction(companyId, async (session) => {
                const { state, plan } = await this.planFor(companyId, input, swap, session);
                const current = this.basisOf(state, plan);
                if (JSON.stringify(sortBasis(current)) !== JSON.stringify(sortBasis(basis))) {
                    throw fail(409, 'Something changed since the preview. Review the new preview and confirm again.', 'STALE_PREVIEW', { basis: current });
                }
                const block = plan.issues.find((i) => i.severity === 'BLOCKING');
                if (block) throw fail(block.code.endsWith('NOT_FOUND') ? 404 : 409, block.message, block.code);
                const { subjects } = await this.impact(state, plan);
                // Claim the leadership versions of departments whose leaders change (concurrent leadership edits fail).
                for (const departmentId of plan.leadershipDepartments) {
                    const expected = basis.departments[departmentId]?.leadershipVersion ?? 0;
                    const match = expected === 0 ? { $or: [{ leadershipVersion: 0 }, { leadershipVersion: { $exists: false } }, { leadershipVersion: null }] } : { leadershipVersion: expected };
                    const claimed = await Department.updateOne({ _id: toOid(departmentId), companyId: toOid(companyId), ...match }, { $inc: { leadershipVersion: 1 } }, { session, timestamps: false });
                    if (claimed.matchedCount !== 1) throw fail(409, 'The department leadership changed since the preview. Review again.', 'STALE_PREVIEW');
                }
                for (const teamId of plan.teamIds) await TeamOrganizationService.loadForTransfer(companyId, teamId, session, actor.userId).then((r) => r.revokedLeads.forEach((u) => revokedLeads.push({ userId: u, teamId })));
                await this.apply(session, actor, state, plan, basis, reason, revokedLeads, demotedMembers);
                const [record] = await OrgTransfer.create([{
                    companyId: toOid(companyId), operation: plan.operation, kind: plan.kind, mode: plan.mode, summary: plan.summary.slice(0, 500),
                    actorId: toOid(actor.userId), authorizedAs: actor.authorizedAs, approvalRequestId: actor.approvalRequestId ? toOid(actor.approvalRequestId) : null, reason: reason?.trim() || null,
                    subjects: subjects.map((s) => ({ companyMemberId: toOid(s.companyMemberId), userId: toOid(s.userId), before: s.current, after: s.after, gained: s.permissions.gained, lost: s.permissions.lost })),
                    teamIds: plan.teamIds.map(toOid), departmentIds: plan.departmentIds.map(toOid), input, impactBasis: subjects[0]?.permissions.basis ?? 'ESTIMATE',
                }], { session });
                return { id: String(record._id), plan, subjects };
            });
        } catch (error: any) {
            if (error?.code === 11000) {
                const text = String(error?.message ?? '');
                if (/active_team_lead_unique|active_department_head_unique/.test(text)) throw fail(409, 'A leadership position changed at the same time. Review the preview again.', 'STALE_PREVIEW');
                if (/active_team_position_unique|active_member_department_unique/.test(text)) throw fail(409, 'A membership changed at the same time. Review the preview again.', 'STALE_PREVIEW');
                if (/active_primary_unique/.test(text)) throw fail(409, 'A primary department changed at the same time. Review the preview again.', 'STALE_PREVIEW');
            }
            throw error;
        }
        const { plan, subjects } = result!;
        const affectedUserIds = [...new Set(subjects.map((s) => s.userId))];
        // Team transfers: everyone in the team (beyond the preview sample) is affected.
        if (plan.kind === 'TEAM' && plan.teamIds[0]) {
            const team: any = await Team.findOne({ _id: toOid(plan.teamIds[0]) }).select('leadId memberIds').lean();
            for (const u of [...(team?.leadId ? [team.leadId] : []), ...(team?.memberIds ?? [])]) affectedUserIds.push(String(u));
        }
        // A head demoted by the transfer is affected as well.
        if (demotedMembers.length) {
            const { CompanyMember } = await import('../../companyadmin/invitations/company-member.model.js');
            const rows: any[] = await CompanyMember.find({ _id: { $in: demotedMembers.map(toOid) }, companyId: toOid(companyId) }).select('userId').lean();
            rows.forEach((r) => affectedUserIds.push(String(r.userId)));
        }
        await TeamOrganizationService.afterTransfer(companyId, plan.teamIds, affectedUserIds, revokedLeads);
        return { id: result!.id, plan, subjects, affectedUserIds: [...new Set([...affectedUserIds, ...revokedLeads.map((r) => r.userId)])] };
    }

    /** Applies the plan's operations in order (inside the caller's transaction). */
    private static async apply(session: ClientSession, actor: { companyId: string; userId: string }, state: State, plan: Plan, basis: TransferBasis, reason: string | null, revokedLeads: { userId: string; teamId: string }[], demotedMembers: string[]) {
        const companyId = actor.companyId;
        const company = toOid(companyId);
        const person = (cm: string) => { const p = state.people.get(cm); if (!p) throw fail(404, 'Employee not found', 'MEMBER_NOT_FOUND'); return p; };
        const now = new Date();
        const deptRecord = async (departmentId: string, action: DepartmentHistoryAction, entry: { cm: string; membershipId: unknown; from: string | null; to: string | null; created?: boolean; related?: string | null }) => {
            const dept: any = await Department.findOne({ _id: toOid(departmentId), companyId: company }).select('version leadershipVersion').session(session).lean();
            await DepartmentManagementService.record(session, {
                companyId, departmentId, actorId: actor.userId, action, reason: reason ?? 'Organization transfer', version: dept?.version ?? 0,
                changes: [{ field: 'organizationalPosition', from: entry.from, to: entry.to }],
                leadership: {
                    companyMemberId: toOid(entry.cm), membershipId: toOid(entry.membershipId), fromPosition: entry.from, toPosition: entry.to, heldSince: null,
                    membershipCreated: Boolean(entry.created), relatedCompanyMemberId: entry.related ? toOid(entry.related) : null, leadershipVersion: dept?.leadershipVersion ?? 0,
                },
            });
        };
        const isLeader = (position: string | null | undefined) => position === 'HEAD' || position === 'ASSISTANT_HEAD';
        // ORG 7A: every department whose memberships this plan changes gets a new membershipVersion.
        await bumpMembershipVersions(session, companyId, plan.ops.flatMap((op) => (op.t.startsWith('DEPT_') ? [(op as any).departmentId as string] : [])));
        const swapPartner = (cm: string) => (plan.operation === 'SWAP' ? plan.subjects.find((s) => s.cm !== cm)?.cm ?? null : null);
        for (const op of plan.ops) {
            switch (op.t) {
                case 'TEAM_OUT': {
                    const r = await TeamOrganizationService.removeInSession(session, companyId, op.teamId, person(op.cm), actor.userId, { reason, action: op.action, related: op.related ?? null, demoteTo: op.demoteTo ?? null });
                    r.revokedLeads.forEach((u) => revokedLeads.push({ userId: u, teamId: op.teamId }));
                    break;
                }
                case 'TEAM_IN': {
                    const r = await TeamOrganizationService.placeInSession(session, companyId, op.teamId, person(op.cm), op.position, actor.userId, {
                        reason, action: op.action, related: op.related ?? null, reportsTo: op.reportsTo ?? null, previousLeadPosition: op.previousLeadPosition ?? null, allowPromotion: op.allowPromotion,
                    });
                    r.revokedLeads.forEach((u) => revokedLeads.push({ userId: u, teamId: op.teamId }));
                    break;
                }
                case 'TEAM_CARRY_REPORTS':
                    await TeamMembership.updateMany(
                        { companyId: company, teamId: toOid(op.teamId), status: 'ACTIVE', position: 'TEAM_MEMBER', companyMemberId: { $in: op.members.map(toOid) } },
                        { $set: { reportsToCompanyMemberId: toOid(op.toCm) }, $inc: { version: 1 } }, { session },
                    );
                    break;
                case 'DEPT_END': {
                    const m: any = await DepartmentMembership.findOne({ companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(op.cm), status: 'ACTIVE' }).session(session).lean();
                    if (!m) break;
                    await DepartmentMembership.updateOne({ _id: m._id, status: 'ACTIVE' }, { $set: { status: 'ENDED', endDate: now, endedBy: toOid(actor.userId), endReason: op.reason.slice(0, 200), updatedBy: toOid(actor.userId) }, $inc: { version: 1 } }, { session });
                    if (isLeader(m.organizationalPosition)) await deptRecord(op.departmentId, 'LEADER_REMOVED', { cm: op.cm, membershipId: m._id, from: m.organizationalPosition, to: null, related: swapPartner(op.cm) });
                    break;
                }
                case 'DEPT_POSITION': {
                    const m: any = await DepartmentMembership.findOne({ companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(op.cm), status: 'ACTIVE' }).session(session).lean();
                    if (!m) throw fail(409, 'A department membership changed since the preview.', 'STALE_PREVIEW');
                    if (m.organizationalPosition === op.position) break;
                    await DepartmentMembership.updateOne({ _id: m._id, status: 'ACTIVE' }, { $set: { organizationalPosition: op.position, positionAssignedAt: now, positionAssignedBy: toOid(actor.userId), positionReason: reason, updatedBy: toOid(actor.userId) }, $inc: { version: 1 } }, { session, runValidators: true });
                    if (isLeader(m.organizationalPosition) || isLeader(op.position)) await deptRecord(op.departmentId, isLeader(op.position) ? 'LEADER_POSITION_CHANGED' : 'LEADER_REMOVED', { cm: op.cm, membershipId: m._id, from: m.organizationalPosition, to: op.position, related: swapPartner(op.cm) });
                    break;
                }
                case 'DEPT_DEMOTE_HEAD': {
                    const head: any = await DepartmentMembership.findOne({ companyId: company, departmentId: toOid(op.departmentId), status: 'ACTIVE', organizationalPosition: 'HEAD' }).session(session).lean();
                    if (!head) break;
                    if (op.to === 'ASSISTANT_HEAD') {
                        const count = await DepartmentMembership.countDocuments({ companyId: company, departmentId: toOid(op.departmentId), status: 'ACTIVE', organizationalPosition: 'ASSISTANT_HEAD' }).session(session);
                        if (count + 1 > MAX_ASSISTANT_HEADS) throw fail(409, `A department can have at most ${MAX_ASSISTANT_HEADS} assistant heads.`, 'ASSISTANT_LIMIT');
                    }
                    await DepartmentMembership.updateOne({ _id: head._id, status: 'ACTIVE' }, { $set: { organizationalPosition: op.to, positionAssignedAt: now, positionAssignedBy: toOid(actor.userId), positionReason: reason, updatedBy: toOid(actor.userId) }, $inc: { version: 1 } }, { session });
                    await deptRecord(op.departmentId, 'HEAD_REPLACED', { cm: String(head.companyMemberId), membershipId: head._id, from: 'HEAD', to: op.to });
                    demotedMembers.push(String(head.companyMemberId));
                    break;
                }
                case 'DEPT_JOIN': {
                    // ORG 7B: a suspended membership is reactivated explicitly (membership management), never replaced here.
                    if (await DepartmentMembership.exists({ companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(op.cm), status: 'SUSPENDED' }).session(session)) {
                        throw fail(409, `${person(op.cm).name ?? 'This person'} has a suspended membership in this department. Reactivate it in membership management first.`, 'MEMBERSHIP_SUSPENDED');
                    }
                    const existing: any = await DepartmentMembership.findOne({ companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(op.cm), status: 'ACTIVE' }).session(session).lean();
                    const hasPrimary = op.primary ? await DepartmentMembership.exists({ companyId: company, companyMemberId: toOid(op.cm), status: 'ACTIVE', isPrimary: true }).session(session) : true;
                    const makePrimary = op.primary && !hasPrimary;
                    if (existing) {
                        await DepartmentMembership.updateOne({ _id: existing._id, status: 'ACTIVE' }, {
                            $set: { organizationalPosition: op.position, positionAssignedAt: now, positionAssignedBy: toOid(actor.userId), positionReason: reason, updatedBy: toOid(actor.userId), ...(makePrimary ? { isPrimary: true } : {}) },
                            $inc: { version: 1 },
                        }, { session, runValidators: true });
                        if (isLeader(op.position) || isLeader(existing.organizationalPosition)) await deptRecord(op.departmentId, op.position === 'HEAD' ? (plan.operation === 'SWAP' ? 'HEAD_REPLACED' : 'LEADER_ASSIGNED') : 'LEADER_POSITION_CHANGED', { cm: op.cm, membershipId: existing._id, from: existing.organizationalPosition, to: op.position, related: swapPartner(op.cm) });
                    } else {
                        const [created] = await DepartmentMembership.create([{
                            companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(op.cm), organizationalPosition: op.position, isPrimary: makePrimary,
                            status: 'ACTIVE', assignmentKind: 'PERMANENT', startDate: now, assignedBy: toOid(actor.userId), updatedBy: toOid(actor.userId),
                            positionAssignedAt: now, positionAssignedBy: toOid(actor.userId), positionReason: reason,
                        }], { session });
                        if (isLeader(op.position)) await deptRecord(op.departmentId, plan.operation === 'SWAP' ? 'HEAD_REPLACED' : 'LEADER_ASSIGNED', { cm: op.cm, membershipId: created._id, from: null, to: op.position, created: true, related: swapPartner(op.cm) });
                    }
                    break;
                }
                case 'TEAM_MOVE':
                    await TeamOrganizationService.moveTeamInSession(session, companyId, op.teamId, op.departmentId, basis.teams[op.teamId]?.version ?? 0, actor.userId, reason);
                    break;
                case 'DEPT_ADD_SECONDARY': {
                    const existing = new Set((await DepartmentMembership.find({ companyId: company, departmentId: toOid(op.departmentId), status: { $in: ['ACTIVE', 'SUSPENDED'] }, companyMemberId: { $in: op.cms.map(toOid) } }).select('companyMemberId').session(session).lean() as any[]).map((m) => String(m.companyMemberId)));
                    const docs = op.cms.filter((cm) => !existing.has(cm) && state.people.get(cm) && !state.people.get(cm)!.issue).map((cm) => ({
                        companyId: company, departmentId: toOid(op.departmentId), companyMemberId: toOid(cm), organizationalPosition: 'MEMBER' as const, isPrimary: false, status: 'ACTIVE' as const,
                        assignmentKind: 'PERMANENT' as const, startDate: now, assignedBy: toOid(actor.userId), updatedBy: toOid(actor.userId), positionAssignedAt: now, positionAssignedBy: toOid(actor.userId),
                        positionReason: 'Added when the team moved to this department',
                    }));
                    if (docs.length) await DepartmentMembership.create(docs, { session, ordered: true });
                    break;
                }
            }
        }
    }

    // ── History ────────────────────────────────────────────────────────────────

    static async history(companyId: string, query: { page?: number; limit?: number; companyMemberId?: string; teamId?: string; departmentId?: string }): Promise<{ items: TransferRecordView[]; pagination: { page: number; limit: number; total: number; totalPages: number; hasNextPage: boolean } }> {
        const page = Math.max(1, query.page ?? 1);
        const limit = Math.min(100, Math.max(1, query.limit ?? 20));
        const filter: Record<string, unknown> = { companyId: toOid(companyId) };
        if (query.companyMemberId) filter['subjects.companyMemberId'] = toOid(query.companyMemberId);
        if (query.teamId) filter.teamIds = toOid(query.teamId);
        if (query.departmentId) filter.departmentIds = toOid(query.departmentId);
        const [rows, total] = await Promise.all([
            OrgTransfer.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            OrgTransfer.countDocuments(filter),
        ]);
        const people = await peopleOf(companyId, { memberIds: (rows as any[]).flatMap((r) => (r.subjects ?? []).slice(0, 20).map((s: any) => s.companyMemberId)) });
        const { User } = await import('../../users/user.model.js');
        const actors = new Map(((await User.find({ _id: { $in: (rows as any[]).map((r) => r.actorId).filter(Boolean) } }).select('name').lean()) as any[]).map((u) => [String(u._id), u.name ?? null]));
        const placeText = (p: any) => (p ? [...(p.teams ?? []).map((t: any) => `${t.name} (${POSITION_TITLE[t.position] ?? t.position})`), ...(p.departments ?? []).filter((d: any) => d.position !== 'MEMBER').map((d: any) => `${d.name} (${POSITION_TITLE[d.position] ?? d.position})`)].join(', ') || null : null);
        const items = (rows as any[]).map((r): TransferRecordView => ({
            id: String(r._id), operation: r.operation, kind: r.kind, mode: r.mode ?? null, summary: r.summary,
            actor: { id: r.actorId ? String(r.actorId) : null, name: r.actorId ? actors.get(String(r.actorId)) ?? null : null },
            reason: r.reason ?? null, createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
            subjects: (r.subjects ?? []).slice(0, 20).map((s: any) => ({ companyMemberId: String(s.companyMemberId), name: people.byMember.get(String(s.companyMemberId))?.name ?? null, from: placeText(s.before), to: placeText(s.after) })),
            teamIds: (r.teamIds ?? []).map(String), departmentIds: (r.departmentIds ?? []).map(String),
            impact: { gained: (r.subjects ?? []).reduce((n: number, s: any) => n + (s.gained?.length ?? 0), 0), lost: (r.subjects ?? []).reduce((n: number, s: any) => n + (s.lost?.length ?? 0), 0), basis: r.impactBasis ?? 'ESTIMATE' },
        }));
        const totalPages = Math.max(1, Math.ceil(total / limit));
        return { items, pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages } };
    }

    /** For delegated authorization: the plan's units (source and destination) and positions involved. */
    static async unitsFor(companyId: string, input: TransferInput | SwapInput, swap: boolean) {
        const { state, plan } = await this.planFor(companyId, input, swap);
        const unitOf = (teamId: string | null, departmentId: string | null) => ({ teamId, departmentId: teamId ? state.teams.get(teamId)?.departmentId ?? null : departmentId });
        return { state, plan, unitOf };
    }
}

/** Basis with sorted keys (stable comparison). */
function sortBasis(b: TransferBasis): TransferBasis {
    const sort = <T>(r: Record<string, T>) => Object.fromEntries(Object.keys(r ?? {}).sort().map((k) => [k, r[k]]));
    return { teams: sort(b.teams), departments: sort(b.departments) };
}

/** ORG 7A: one page of subjects (newest plan order). */
function pageOf(subjects: SubjectImpact[], page: number): SubjectImpact[] {
    const p = Math.max(1, Math.floor(page) || 1);
    return subjects.slice((p - 1) * SUBJECT_PAGE_SIZE, p * SUBJECT_PAGE_SIZE);
}

/** ORG 7A: exact totals over every subject, whatever the page. */
function totalsOf(subjects: SubjectImpact[], page: number) {
    const total = subjects.length;
    const totalPages = Math.max(1, Math.ceil(total / SUBJECT_PAGE_SIZE));
    return {
        total,
        gaining: subjects.filter((s) => s.permissions.gained.length > 0).length,
        losing: subjects.filter((s) => s.permissions.lost.length > 0).length,
        scopeChanged: subjects.filter((s) => s.permissions.scopeChanged.length > 0).length,
        blocked: subjects.filter((s) => s.issues.some((i) => i.severity === 'BLOCKING')).length,
        withLeadership: subjects.filter((s) => s.leadership.length > 0).length,
        openTasks: subjects.reduce((n, s) => n + s.tasks.open, 0),
        projectsThroughSourceTeam: subjects.reduce((n, s) => n + s.projects.throughSourceTeam, 0),
        pagination: { page: Math.min(Math.max(1, Math.floor(page) || 1), totalPages), limit: SUBJECT_PAGE_SIZE, total, totalPages, hasNextPage: page < totalPages },
    };
}

export default OrgTransferService;
