/**
 * Team organization reads (ORG 4): people, positions and summaries, always in batches (a page of
 * teams costs a fixed number of queries, never one per row).
 *
 * The structure of a team is derived from the team document plus the position records:
 *   lead       Team.leadId (with its TEAM_LEAD record when there is one)
 *   operators  ACTIVE TEAM_OPERATOR records whose person is in Team.memberIds (and is not the lead)
 *   members    everyone else in Team.memberIds (records optional: legacy members have none)
 * Records whose person is no longer in the team are ignored here and ended by reconcile.
 */
import { Types } from 'mongoose';
import { User } from '../../users/user.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { Designation } from '../../companyadmin/invitations/designation/designation.model';
import { Department } from '../../organization/department.model';
import { leadershipIssueOf, LEADERSHIP_ISSUE_MESSAGES } from '../../organization/department-leadership.queries';
import type { LeadershipIssue } from '../../organization/department.types';
import { TeamMembership, type TeamPosition } from './team-membership.model';
import type { TeamActions, TeamOrgSummary, TeamPersonRef, TeamPositionView, TeamStatus } from './team-organization.types';

export const toOid = (id: unknown) => new Types.ObjectId(String(id));
export const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);

export interface Person {
    companyMemberId: string;
    userId: string;
    status: string;
    memberType: string;
    designationId: string | null;
    name: string | null;
    avatar: string | null;
    issue: LeadershipIssue | null;
}

export const statusOfTeam = (team: { isArchived?: boolean; isActive?: boolean }): TeamStatus =>
    team.isArchived ? 'ARCHIVED' : team.isActive === false ? 'INACTIVE' : 'ACTIVE';

/** What an admin may do with a team in a given status (pure). */
export function teamActions(status: TeamStatus, canManage: boolean): TeamActions {
    const live = status !== 'ARCHIVED';
    return {
        canEdit: canManage && live,
        canActivate: canManage && status === 'INACTIVE',
        canDeactivate: canManage && status === 'ACTIVE',
        canArchive: canManage && live,
        canRestore: canManage && status === 'ARCHIVED',
        canLinkDepartment: canManage && live,
        canManagePositions: canManage && status === 'ACTIVE',
        canAddMembers: canManage && status === 'ACTIVE',
        canViewHistory: canManage,
    };
}

/** People of a company by user id or company member id: member, account and issue (2 queries). */
export async function peopleOf(companyId: string, by: { userIds?: unknown[]; memberIds?: unknown[] }): Promise<{ byUser: Map<string, Person>; byMember: Map<string, Person> }> {
    const userIds = [...new Set((by.userIds ?? []).filter(Boolean).map(String))];
    const memberIds = [...new Set((by.memberIds ?? []).filter(Boolean).map(String))];
    const byUser = new Map<string, Person>();
    const byMember = new Map<string, Person>();
    if (!userIds.length && !memberIds.length) return { byUser, byMember };
    const or: Record<string, unknown>[] = [];
    if (userIds.length) or.push({ userId: { $in: userIds.map(toOid) } });
    if (memberIds.length) or.push({ _id: { $in: memberIds.map(toOid) } });
    const members: any[] = await CompanyMember.find({ companyId: toOid(companyId), $or: or }).select('userId status memberType designationId').lean();
    const users: any[] = members.length
        ? await User.find({ _id: { $in: members.map((m) => m.userId).filter(Boolean) } }).select('name avatar isActive status accountStatus').lean()
        : [];
    const userById = new Map(users.map((u) => [String(u._id), u]));
    for (const m of members) {
        const user = m.userId ? userById.get(String(m.userId)) ?? null : null;
        const person: Person = {
            companyMemberId: String(m._id), userId: String(m.userId), status: String(m.status ?? 'ACTIVE'), memberType: String(m.memberType ?? ''),
            designationId: m.designationId ? String(m.designationId) : null, name: user?.name ?? null, avatar: user?.avatar ?? null,
            issue: leadershipIssueOf(m, user),
        };
        byMember.set(person.companyMemberId, person);
        // A user may have an old (removed) and a current membership: the ACTIVE one wins.
        const existing = byUser.get(person.userId);
        if (!existing || (existing.status !== 'ACTIVE' && person.status === 'ACTIVE')) byUser.set(person.userId, person);
    }
    return { byUser, byMember };
}

export async function designationNames(companyId: string, ids: (string | null)[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
    if (!unique.length) return new Map();
    const rows: any[] = await Designation.find({ _id: { $in: unique.map(toOid) }, companyId: toOid(companyId) }).select('name').lean();
    return new Map(rows.map((d) => [String(d._id), d.name]));
}

export async function userNames(ids: (string | null | undefined)[]): Promise<Map<string, string | null>> {
    const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
    if (!unique.length) return new Map();
    const rows: any[] = await User.find({ _id: { $in: unique.map(toOid) } }).select('name').lean();
    return new Map(rows.map((u) => [String(u._id), u.name ?? null]));
}

/** The derived structure of one team (pure; see the file comment). */
export function structureOf(team: { leadId?: unknown; memberIds?: unknown[] }, records: any[]) {
    const leadUserId = team.leadId ? String(team.leadId) : null;
    const memberUserIds = [...new Set((team.memberIds ?? []).map(String))].filter((id) => id !== leadUserId);
    const inTeam = new Set(memberUserIds);
    const recordByUser = new Map<string, any>();
    for (const r of records) {
        if (r.status !== 'ACTIVE') continue;
        const uid = String(r.userId);
        if (uid === leadUserId || inTeam.has(uid)) recordByUser.set(uid, r);
    }
    const operatorUserIds = memberUserIds.filter((id) => recordByUser.get(id)?.position === 'TEAM_OPERATOR');
    const plainMemberUserIds = memberUserIds.filter((id) => recordByUser.get(id)?.position !== 'TEAM_OPERATOR');
    return { leadUserId, memberUserIds, operatorUserIds, plainMemberUserIds, recordByUser };
}

export const positionOfUser = (structure: ReturnType<typeof structureOf>, userId: string): TeamPosition | null =>
    structure.leadUserId === userId ? 'TEAM_LEAD'
        : structure.operatorUserIds.includes(userId) ? 'TEAM_OPERATOR'
            : structure.memberUserIds.includes(userId) ? 'TEAM_MEMBER' : null;

/** A position for display. */
export function positionView(
    person: Person | undefined, userId: string, position: TeamPosition, record: any | undefined,
    names: { designation: Map<string, string>; user: Map<string, string | null>; member: Map<string, Person> },
    reportsCount = 0,
): TeamPositionView {
    const issue = person ? person.issue : 'MEMBER_NOT_FOUND';
    const reportsTo = record?.reportsToCompanyMemberId ? names.member.get(String(record.reportsToCompanyMemberId)) : undefined;
    return {
        companyMemberId: person?.companyMemberId ?? '',
        // ORG 6C: Company Admin views only (effective access opened from a team's people).
        userId: userId || null,
        name: person?.name ?? null,
        avatar: person?.avatar ?? null,
        designation: person?.designationId ? names.designation.get(person.designationId) ?? null : null,
        position,
        recorded: Boolean(record),
        assignedAt: iso(record?.assignedAt),
        assignedBy: record?.assignedBy ? { companyMemberId: '', name: names.user.get(String(record.assignedBy)) ?? null } : null,
        startDate: iso(record?.startDate),
        reportsTo: position === 'TEAM_MEMBER' && record?.reportsToCompanyMemberId
            ? { companyMemberId: String(record.reportsToCompanyMemberId), name: reportsTo?.name ?? null } : null,
        reportsCount,
        status: issue ? 'INVALID' : 'ACTIVE',
        issue,
        issueMessage: issue ? LEADERSHIP_ISSUE_MESSAGES[issue] : null,
    } as TeamPositionView & { userId?: string };
}

/**
 * Summaries for a page of teams: department, lead (with effectiveness), operator/member counts.
 * 4 queries for the whole page.
 */
export async function summarize(companyId: string, teams: any[], canManage: boolean): Promise<TeamOrgSummary[]> {
    if (!teams.length) return [];
    const teamIds = teams.map((t) => t._id);
    const departmentIds = [...new Set(teams.map((t) => t.organizationDepartmentId && String(t.organizationDepartmentId)).filter(Boolean))] as string[];
    const [departments, records, people] = await Promise.all([
        departmentIds.length ? Department.find({ _id: { $in: departmentIds.map(toOid) }, companyId: toOid(companyId) }).select('name status').lean() : Promise.resolve([]),
        TeamMembership.find({ companyId: toOid(companyId), teamId: { $in: teamIds }, status: 'ACTIVE', position: 'TEAM_OPERATOR' }).select('teamId userId position status').lean(),
        peopleOf(companyId, { userIds: teams.map((t) => t.leadId).filter(Boolean) }),
    ]);
    const departmentById = new Map((departments as any[]).map((d) => [String(d._id), d]));
    const recordsByTeam = new Map<string, any[]>();
    for (const r of records as any[]) (recordsByTeam.get(String(r.teamId)) ?? recordsByTeam.set(String(r.teamId), []).get(String(r.teamId))!).push(r);
    return teams.map((t) => {
        const status = statusOfTeam(t);
        const structure = structureOf(t, recordsByTeam.get(String(t._id)) ?? []);
        const leadPerson = structure.leadUserId ? people.byUser.get(structure.leadUserId) : undefined;
        const lead = structure.leadUserId
            ? { companyMemberId: leadPerson?.companyMemberId ?? null, name: leadPerson?.name ?? null, avatar: leadPerson?.avatar ?? null, effective: Boolean(leadPerson) && !leadPerson!.issue }
            : null;
        const department = t.organizationDepartmentId ? departmentById.get(String(t.organizationDepartmentId)) : null;
        return {
            id: String(t._id),
            name: t.name,
            code: t.code ?? null,
            description: t.description ?? null,
            color: t.color ?? null,
            icon: t.icon ?? null,
            sortOrder: t.sortOrder ?? 0,
            status,
            version: t.version ?? 0,
            leadershipVersion: t.leadershipVersion ?? 0,
            department: department ? { id: String(department._id), name: department.name, status: department.status } : null,
            legacyDepartmentName: t.departmentName ?? (t.departmentId && typeof t.departmentId === 'object' && 'name' in t.departmentId ? (t.departmentId as any).name : null) ?? null,
            lead,
            leadVacant: !lead || !lead.effective,
            operatorCount: structure.operatorUserIds.length,
            memberCount: structure.plainMemberUserIds.length,
            peopleCount: structure.memberUserIds.length + (structure.leadUserId ? 1 : 0),
            projectCount: (t.projectIds ?? []).length,
            createdAt: iso(t.createdAt),
            updatedAt: iso(t.updatedAt),
            ...(canManage ? { actions: teamActions(status, true) } : {}),
        };
    });
}

/** Reference to a person by company member id, with name. */
export const personRef = (p: Person | undefined, companyMemberId: string): TeamPersonRef => ({ companyMemberId, name: p?.name ?? null });
