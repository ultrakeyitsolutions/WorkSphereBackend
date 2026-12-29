/**
 * Teams Without Department (ORG 6D): assigning an organization department to teams created before
 * the organization architecture (single or bulk), with an impact preview and an explicit
 * resolution of department membership conflicts.
 *
 * Rules
 *   - Only Team.organizationDepartmentId is written. The legacy Team.departmentId (a Designation)
 *     and departmentName are never read as a department and never overwritten.
 *   - No department is ever inferred from a designation or a team name: the admin chooses it.
 *   - Team id, code, lead, operators, members, linked projects, manager assignments, history and
 *     the team's own policies (keyed by team id) are kept as they are.
 *   - People whose department differs are never transferred. The admin chooses per mapping:
 *       KEEP_CURRENT              nothing changes for them (they stay in their own departments)
 *       ADD_SECONDARY_MEMBERSHIP  a non-primary MEMBER membership in the team's new department is
 *                                 added for those who have none (primary departments never change)
 *   - All teams of one request are mapped in one transaction (all or none), each conditional on
 *     the version the admin previewed.
 */
import { bumpMembershipVersions } from '../../organization/memberships/membership-version';
import { ClientSession } from 'mongoose';
import { Team } from '../team.model';
import { Department } from '../../organization/department.model';
import { DepartmentMembership } from '../../organization/department-membership.model';
import { DepartmentManagementService, fail } from '../../organization/department-management.service';
import { isObjectId } from '../../organization/department-validation.service';
import { OrgPermissionEngine } from '../../organization/permissions/org-permission-engine';
import { OrgPermissionPolicy } from '../../organization/permissions/org-permission.models';
import { TeamHistory } from './team-history.model';
import { TeamMembership } from './team-membership.model';
import { peopleOf, positionOfUser, statusOfTeam, structureOf, toOid } from './team-organization.queries';

export const MAX_MAPPING_TEAMS = 50;
const SAMPLE = 20;
export type ConflictResolution = 'KEEP_CURRENT' | 'ADD_SECONDARY_MEMBERSHIP';

export interface MappingTeamPreview {
    team: { id: string; name: string; code: string | null; status: string; version: number; legacyDepartmentName: string | null };
    alreadyMapped: boolean;
    lead: { companyMemberId: string; name: string | null } | null;
    operatorCount: number;
    memberCount: number;
    projectCount: number;
    managerCount: number;
    managerAssignments: number;
    /** The team's own organization policies (published / draft), kept with the team id. */
    policies: { published: boolean; draft: boolean; ruleCount: number };
    conflicts: {
        notInDepartment: number;
        primaryElsewhere: number;
        samples: { companyMemberId: string; name: string | null; position: string; primaryDepartment: string | null; inDepartment: boolean }[];
    };
}

export interface MappingPreview {
    department: { id: string; name: string; path: { id: string; name: string }[] };
    teams: MappingTeamPreview[];
    /** Rules the department chain already publishes: what the teams would start inheriting (organization policy estimate). */
    inherited: { permission: string; state: string; scope: string | null; from: string }[];
    totals: { teams: number; people: number; conflicts: number; projects: number };
    rolloutMode: string;
    enforced: boolean;
}

export class TeamMappingService {
    private static async departmentWithPath(companyId: string, departmentId: string) {
        if (!isObjectId(departmentId)) throw fail(400, 'Department is invalid', 'DEPARTMENT_NOT_FOUND');
        const all: any[] = await Department.find({ companyId: toOid(companyId) }).select('name status parentDepartmentId').lean();
        const byId = new Map(all.map((d) => [String(d._id), d]));
        const department = byId.get(departmentId);
        if (!department) throw fail(400, 'Department was not found', 'DEPARTMENT_NOT_FOUND');
        if (department.status !== 'ACTIVE') throw fail(400, 'Teams can only be placed in an active department.', 'DEPARTMENT_NOT_ACTIVE');
        const path: { id: string; name: string }[] = [];
        let current: any = department;
        for (let guard = 0; current && guard < 50; guard++) {
            path.unshift({ id: String(current._id), name: current.name });
            current = current.parentDepartmentId ? byId.get(String(current.parentDepartmentId)) : undefined;
        }
        return { id: departmentId, name: department.name as string, path };
    }

    /** Published rules of the department chain (and position policies in it). An estimate: positions vary per person. */
    private static async inheritedRules(companyId: string, chain: string[], names: Map<string, string>) {
        const set = await OrgPermissionEngine.policySet(companyId);
        const out: MappingPreview['inherited'] = [];
        for (const policy of set.byKey.values()) {
            const ref = policy.ref;
            const inChain = ref.targetId && chain.includes(ref.targetId);
            const relevant = ref.targetType === 'COMPANY'
                || ((ref.targetType === 'DEPARTMENT' || ref.targetType === 'SUB_DEPARTMENT') && inChain)
                || (ref.targetType === 'ORGANIZATION_POSITION' && ref.contextType === 'DEPARTMENT' && inChain);
            if (!relevant) continue;
            const from = ref.targetType === 'COMPANY' ? 'Company'
                : ref.targetType === 'ORGANIZATION_POSITION' ? `${ref.position} · ${names.get(ref.targetId!) ?? 'Department'}`
                    : names.get(ref.targetId!) ?? 'Department';
            for (const rule of policy.rules.values()) out.push({ permission: rule.permission, state: rule.state, scope: rule.scope ?? null, from });
        }
        return out.slice(0, 200);
    }

    /** Impact of placing these teams in a department (no writes). */
    static async preview(companyId: string, teamIds: string[], departmentId: string): Promise<MappingPreview> {
        const ids = [...new Set(teamIds.filter(isObjectId))].slice(0, MAX_MAPPING_TEAMS);
        if (!ids.length) throw fail(400, 'Choose at least one team.', 'NO_TEAMS');
        const department = await this.departmentWithPath(companyId, departmentId);
        const company = toOid(companyId);
        const teams: any[] = await Team.find({ _id: { $in: ids.map(toOid) }, companyId: company }).lean();
        if (teams.length !== ids.length) throw fail(404, 'One or more teams were not found. Reload the list.', 'TEAM_NOT_FOUND');
        const [records, policies, assignments] = await Promise.all([
            TeamMembership.find({ companyId: company, teamId: { $in: teams.map((t) => t._id) }, status: 'ACTIVE' }).lean(),
            OrgPermissionPolicy.find({ companyId: company, targetKey: { $in: teams.map((t) => `TEAM:${t._id}`) }, status: { $in: ['PUBLISHED', 'DRAFT'] } }).select('targetKey status rules').lean(),
            import('../../manager/models/manager-assignment.model.js')
                .then(({ ManagerAssignment }) => ManagerAssignment.aggregate([{ $match: { companyId: company, teamId: { $in: teams.map((t) => t._id) }, isActive: true } }, { $group: { _id: '$teamId', n: { $sum: 1 } } }]))
                .catch(() => [] as any[]),
        ]);
        const userIds = teams.flatMap((t) => [...(t.leadId ? [t.leadId] : []), ...(t.memberIds ?? [])]).map(String);
        const people = await peopleOf(companyId, { userIds });
        const allPeople = [...people.byUser.values()];
        const memberships: any[] = allPeople.length
            ? await DepartmentMembership.find({ companyId: company, companyMemberId: { $in: allPeople.map((p) => toOid(p.companyMemberId)) }, status: 'ACTIVE' }).select('companyMemberId departmentId isPrimary').lean()
            : [];
        const primaryIds = [...new Set(memberships.filter((m) => m.isPrimary).map((m) => String(m.departmentId)))];
        const deptNames = new Map((await Department.find({ companyId: company, _id: { $in: [...primaryIds, ...department.path.map((p) => p.id)].map(toOid) } }).select('name').lean() as any[]).map((d) => [String(d._id), d.name as string]));
        const assignmentCount = new Map((assignments as any[]).map((a) => [String(a._id), a.n as number]));
        let conflictTotal = 0;
        let peopleTotal = 0;
        const projects = new Set<string>();
        const out = teams.sort((a, b) => String(a.name).localeCompare(String(b.name))).map((t): MappingTeamPreview => {
            const structure = structureOf(t, (records as any[]).filter((r) => String(r.teamId) === String(t._id)));
            const everyone = [...(structure.leadUserId ? [structure.leadUserId] : []), ...structure.memberUserIds];
            peopleTotal += everyone.length;
            (t.projectIds ?? []).forEach((p: any) => projects.add(String(p)));
            let notIn = 0;
            let elsewhere = 0;
            const samples: MappingTeamPreview['conflicts']['samples'] = [];
            for (const uid of everyone) {
                const p = people.byUser.get(uid);
                if (!p) continue;
                const own = memberships.filter((m) => String(m.companyMemberId) === p.companyMemberId);
                const inDepartment = own.some((m) => String(m.departmentId) === departmentId);
                const primary = own.find((m) => m.isPrimary);
                const primaryElsewhere = Boolean(primary) && String(primary.departmentId) !== departmentId;
                if (!inDepartment) notIn++;
                if (primaryElsewhere) elsewhere++;
                if ((!inDepartment || primaryElsewhere) && samples.length < SAMPLE) {
                    samples.push({ companyMemberId: p.companyMemberId, name: p.name, position: positionOfUser(structure, uid) ?? 'TEAM_MEMBER', primaryDepartment: primary ? deptNames.get(String(primary.departmentId)) ?? null : null, inDepartment });
                }
            }
            conflictTotal += notIn;
            const own = (policies as any[]).filter((p) => p.targetKey === `TEAM:${t._id}`);
            const lead = structure.leadUserId ? people.byUser.get(structure.leadUserId) : undefined;
            return {
                team: { id: String(t._id), name: t.name, code: t.code ?? null, status: statusOfTeam(t), version: t.version ?? 0, legacyDepartmentName: t.departmentName ?? null },
                alreadyMapped: Boolean(t.organizationDepartmentId),
                lead: lead ? { companyMemberId: lead.companyMemberId, name: lead.name } : null,
                operatorCount: structure.operatorUserIds.length,
                memberCount: structure.plainMemberUserIds.length,
                projectCount: (t.projectIds ?? []).length,
                managerCount: (t.managerIds ?? []).length,
                managerAssignments: assignmentCount.get(String(t._id)) ?? 0,
                policies: { published: own.some((p) => p.status === 'PUBLISHED'), draft: own.some((p) => p.status === 'DRAFT'), ruleCount: own.find((p) => p.status === 'PUBLISHED')?.rules?.length ?? 0 },
                conflicts: { notInDepartment: notIn, primaryElsewhere: elsewhere, samples },
            };
        });
        const chain = department.path.map((p) => p.id);
        const mode = OrgPermissionEngine.mode(companyId);
        return {
            department,
            teams: out,
            inherited: await this.inheritedRules(companyId, chain, deptNames),
            totals: { teams: out.length, people: peopleTotal, conflicts: conflictTotal, projects: projects.size },
            rolloutMode: mode,
            enforced: mode === 'enforce',
        };
    }

    /**
     * Places the teams in the department, all in one transaction. `teams` carry the version the
     * admin previewed; an already mapped team or a changed version refuses the whole request.
     */
    static async map(actor: { companyId: string; userId: string }, body: { teams: { teamId: string; version: number }[]; departmentId: string; conflictResolution: ConflictResolution; reason?: string | null }) {
        const department = await this.departmentWithPath(actor.companyId, body.departmentId);
        const company = toOid(actor.companyId);
        const affectedUserIds = new Set<string>();
        const membershipsAdded: string[] = [];
        const mapped: { id: string; name: string }[] = [];
        await DepartmentManagementService.inCompanyTransaction(actor.companyId, async (session: ClientSession) => {
            const dept: any = await Department.findOne({ _id: toOid(body.departmentId), companyId: company }).select('status').session(session).lean();
            if (!dept || dept.status !== 'ACTIVE') throw fail(400, 'Teams can only be placed in an active department.', 'DEPARTMENT_NOT_ACTIVE');
            for (const entry of body.teams) {
                const team: any = await Team.findOne({ _id: toOid(entry.teamId), companyId: company }).session(session).lean();
                if (!team) throw fail(404, 'One or more teams were not found. Reload the list.', 'TEAM_NOT_FOUND');
                if (team.isArchived) throw fail(400, `${team.name} is archived. Restore it before assigning a department.`, 'INVALID_STATUS');
                if (team.organizationDepartmentId) throw fail(409, `${team.name} already belongs to a department. Reload the list.`, 'TEAM_ALREADY_MAPPED');
                const current = team.version ?? 0;
                if (current !== entry.version) throw fail(409, `${team.name} was changed by someone else. Preview again.`, 'VERSION_CONFLICT', { teamId: entry.teamId, currentVersion: current });
                const versionMatch = current === 0 ? { $or: [{ version: 0 }, { version: { $exists: false } }, { version: null }] } : { version: current };
                const result = await Team.updateOne(
                    { _id: team._id, companyId: company, ...versionMatch, organizationDepartmentId: { $in: [null] } },
                    // Only the organization department: the legacy departmentId / departmentName stay as they are.
                    { $set: { organizationDepartmentId: toOid(body.departmentId), version: current + 1, updatedBy: toOid(actor.userId) } },
                    { session },
                );
                if (result.matchedCount !== 1) throw fail(409, `${team.name} was changed by someone else. Preview again.`, 'VERSION_CONFLICT', { teamId: entry.teamId });
                const userIds = [...(team.leadId ? [String(team.leadId)] : []), ...(team.memberIds ?? []).map(String)];
                userIds.forEach((u) => affectedUserIds.add(u));
                let added = 0;
                if (body.conflictResolution === 'ADD_SECONDARY_MEMBERSHIP' && userIds.length) {
                    const people = await peopleOf(actor.companyId, { userIds });
                    const eligible = [...people.byUser.values()].filter((p) => !p.issue && p.memberType !== 'CLIENT');
                    // ORG 7B: a suspended membership holds its place (no duplicate is added beside it).
                    const existing = new Set((await DepartmentMembership.find({ companyId: company, departmentId: toOid(body.departmentId), status: { $in: ['ACTIVE', 'SUSPENDED'] }, companyMemberId: { $in: eligible.map((p) => toOid(p.companyMemberId)) } }).select('companyMemberId').session(session).lean() as any[]).map((m) => String(m.companyMemberId)));
                    const now = new Date();
                    const docs = eligible.filter((p) => !existing.has(p.companyMemberId)).map((p) => ({
                        companyId: company, departmentId: toOid(body.departmentId), companyMemberId: toOid(p.companyMemberId),
                        organizationalPosition: 'MEMBER' as const, isPrimary: false, status: 'ACTIVE' as const, assignmentKind: 'PERMANENT' as const,
                        startDate: now, assignedBy: toOid(actor.userId), updatedBy: toOid(actor.userId), positionAssignedAt: now, positionAssignedBy: toOid(actor.userId),
                        positionReason: 'Added when the team was assigned to this department',
                    }));
                    if (docs.length) {
                        await DepartmentMembership.create(docs, { session, ordered: true });
                        await bumpMembershipVersions(session, actor.companyId, [body.departmentId]);
                    }
                    added = docs.length;
                    membershipsAdded.push(...docs.map((d) => String(d.companyMemberId)));
                }
                await TeamHistory.create([{
                    companyId: company, teamId: team._id, departmentId: toOid(body.departmentId), actorId: toOid(actor.userId), action: 'DEPARTMENT_LINKED',
                    changes: [
                        { field: 'department', from: null, to: body.departmentId },
                        { field: 'mapping', from: 'TEAMS_WITHOUT_DEPARTMENT', to: body.conflictResolution },
                        ...(added ? [{ field: 'departmentMembershipsAdded', from: null, to: added }] : []),
                    ],
                    reason: body.reason?.trim() || 'Assigned from Teams Without Department',
                    version: current + 1, leadershipVersion: team.leadershipVersion ?? 0, subject: null, relatedCompanyMemberId: null, bulk: null,
                }], { session });
                mapped.push({ id: String(team._id), name: team.name });
            }
        });
        return { department: { id: department.id, name: department.name }, mapped, membershipsAdded: membershipsAdded.length, affectedUserIds: [...affectedUserIds], membershipsAddedFor: membershipsAdded };
    }
}

export default TeamMappingService;
