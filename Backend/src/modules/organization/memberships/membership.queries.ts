/**
 * Reads of multiple department memberships (ORG 7B / 7C / 7F / 7H). Company-scoped, batched (a
 * fixed number of queries per request, never one per row), and never including another company's
 * records. Field disclosure: admin reads include designations and statuses; the self view
 * (myOrganization) includes the person's own data and, for others, names only (heads, leads,
 * reporting persons) — no emails, no other people's memberships.
 */
import { Types } from 'mongoose';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { User } from '../../users/user.model';
import { Team } from '../../teams/team.model';
import { TeamMembership } from '../../teams/organization/team-membership.model';
import { designationNames, peopleOf, Person, statusOfTeam, structureOf, userNames } from '../../teams/organization/team-organization.queries';
import { buildSearchRegex } from '../../../utils/regex';
import { Department } from '../department.model';
import { DepartmentMembership } from '../department-membership.model';
import { isObjectId } from '../department-validation.service';
import { leadershipIssueOf } from '../department-leadership.queries';
import { MembershipEvent } from './membership-event.model';
import type {
    DepartmentMemberFilter, DepartmentMemberRow, EligiblePersonView, EmployeeOrganization, MembershipHistoryEntry, MembershipStatus, MembershipView, PersonRef, TeamLinkPosition, TeamLinkView,
} from './membership.types';

export const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);
const pageOf = (page?: number, limit?: number, max = 100) => {
    const l = Math.min(Math.max(Math.trunc(limit || 20), 1), max);
    const p = Math.max(Math.trunc(page || 1), 1);
    return { page: p, limit: l, skip: (p - 1) * l };
};
const pagination = (page: number, limit: number, total: number) => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { page, limit, total, totalPages, hasNextPage: page < totalPages };
};

export interface DeptNode { id: string; name: string; status: string; parentId: string | null; membershipVersion: number; leadershipVersion: number }

/** Every department of the company (small; read once per request). */
export async function departmentTree(companyId: string, session?: any): Promise<Map<string, DeptNode>> {
    const q = Department.find({ companyId: toOid(companyId) }).select('name status parentDepartmentId membershipVersion leadershipVersion');
    if (session) q.session(session);
    const rows: any[] = await q.lean();
    return new Map(rows.map((d) => [String(d._id), {
        id: String(d._id), name: d.name, status: d.status, parentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null,
        membershipVersion: d.membershipVersion ?? 0, leadershipVersion: d.leadershipVersion ?? 0,
    }]));
}

export function pathOf(tree: Map<string, DeptNode>, id: string): string[] {
    const names: string[] = [];
    let current = tree.get(id);
    for (let guard = 0; current && guard < 50; guard++) { names.unshift(current.name); current = current.parentId ? tree.get(current.parentId) : undefined; }
    return names;
}

export const personRefOf = (p: Person, designation: string | null): PersonRef => ({
    companyMemberId: p.companyMemberId, userId: p.userId, name: p.name, avatar: p.avatar, designation, status: p.status, memberType: p.memberType,
});

/** The live teams of one person, with their position, reporting and start date. */
export async function teamLinksOf(companyId: string, person: Person, tree: Map<string, DeptNode>, session?: any): Promise<{ links: TeamLinkView[]; raw: any[] }> {
    const q = Team.find({ companyId: toOid(companyId), isArchived: { $ne: true }, $or: [{ leadId: toOid(person.userId) }, { memberIds: toOid(person.userId) }] })
        .select('name leadId memberIds organizationDepartmentId isActive isArchived projectIds leadershipVersion version');
    if (session) q.session(session);
    const teams: any[] = await q.lean();
    if (!teams.length) return { links: [], raw: [] };
    const rq = TeamMembership.find({ companyId: toOid(companyId), teamId: { $in: teams.map((t) => t._id) }, status: 'ACTIVE' })
        .select('teamId companyMemberId userId position reportsToCompanyMemberId startDate status');
    if (session) rq.session(session);
    const records: any[] = await rq.lean();
    const reportTargets = [...new Set(records.filter((r) => String(r.companyMemberId) === person.companyMemberId && r.reportsToCompanyMemberId).map((r) => String(r.reportsToCompanyMemberId)))];
    const leadUsers = teams.map((t) => (t.leadId ? String(t.leadId) : null)).filter(Boolean) as string[];
    const [reportPeople, leadPeople] = await Promise.all([
        reportTargets.length ? peopleOf(companyId, { memberIds: reportTargets }) : Promise.resolve({ byMember: new Map<string, Person>(), byUser: new Map<string, Person>() }),
        leadUsers.length ? peopleOf(companyId, { userIds: leadUsers }) : Promise.resolve({ byMember: new Map<string, Person>(), byUser: new Map<string, Person>() }),
    ]);
    const links = teams.map((t): TeamLinkView => {
        const own = records.filter((r) => String(r.teamId) === String(t._id));
        const s = structureOf(t, own);
        const position: TeamLinkPosition = s.leadUserId === person.userId ? 'TEAM_LEAD' : s.operatorUserIds.includes(person.userId) ? 'TEAM_OPERATOR' : 'TEAM_MEMBER';
        const record = s.recordByUser.get(person.userId);
        const departmentId = t.organizationDepartmentId ? String(t.organizationDepartmentId) : null;
        const lead = s.leadUserId ? leadPeople.byUser.get(s.leadUserId) : undefined;
        const reportsTo = position === 'TEAM_LEAD' ? null
            : record?.reportsToCompanyMemberId ? { companyMemberId: String(record.reportsToCompanyMemberId), name: reportPeople.byMember.get(String(record.reportsToCompanyMemberId))?.name ?? null }
                : lead ? { companyMemberId: lead.companyMemberId, name: lead.name } : null;
        return {
            teamId: String(t._id), teamName: t.name, teamStatus: statusOfTeam(t), departmentId, departmentName: departmentId ? tree.get(departmentId)?.name ?? null : null,
            position, reportsTo,
            reportsFromCount: own.filter((r) => String(r.reportsToCompanyMemberId ?? '') === person.companyMemberId).length + (position === 'TEAM_LEAD' ? s.operatorUserIds.length : 0),
            since: iso(record?.startDate),
        };
    });
    return { links, raw: teams };
}

export class MembershipQueries {
    /** ORG 7F: one employee's organization (admin view), or null when not in this company. */
    static async employee(companyId: string, companyMemberId: string, extras: { canManage: boolean; rolloutMode: string }): Promise<EmployeeOrganization | null> {
        if (!isObjectId(companyMemberId)) return null;
        const people = await peopleOf(companyId, { memberIds: [companyMemberId] });
        const person = people.byMember.get(companyMemberId);
        if (!person) return null;
        return this.organizationOf(companyId, person, extras, true);
    }

    /** ORG 7F: the same, by the person's user id (employee details screens are keyed by user). */
    static async employeeByUser(companyId: string, userId: string, extras: { canManage: boolean; rolloutMode: string }): Promise<EmployeeOrganization | null> {
        if (!isObjectId(userId)) return null;
        const people = await peopleOf(companyId, { userIds: [userId] });
        const person = people.byUser.get(userId);
        if (!person) return null;
        return this.organizationOf(companyId, person, extras, true);
    }

    /** ORG 7H: the caller's own organization (no other person's memberships, no emails). */
    static async mine(companyId: string, userId: string, rolloutMode: string): Promise<EmployeeOrganization | null> {
        const people = await peopleOf(companyId, { userIds: [userId] });
        const person = people.byUser.get(userId);
        if (!person) return null;
        return this.organizationOf(companyId, person, { canManage: false, rolloutMode }, false);
    }

    private static async organizationOf(companyId: string, person: Person, extras: { canManage: boolean; rolloutMode: string }, admin: boolean): Promise<EmployeeOrganization> {
        const company = toOid(companyId);
        const [tree, memberships, designations] = await Promise.all([
            departmentTree(companyId),
            DepartmentMembership.find({ companyId: company, companyMemberId: toOid(person.companyMemberId) }).sort({ isPrimary: -1, startDate: 1 }).lean(),
            designationNames(companyId, [person.designationId]),
        ]);
        const { links } = await teamLinksOf(companyId, person, tree);
        const live = (memberships as any[]).filter((m) => m.status !== 'ENDED');
        const deptIds = [...new Set(live.map((m) => String(m.departmentId)))];
        const [heads, actors] = await Promise.all([
            deptIds.length ? DepartmentMembership.find({ companyId: company, departmentId: { $in: deptIds.map(toOid) }, status: 'ACTIVE', organizationalPosition: 'HEAD' }).select('departmentId companyMemberId').lean() : Promise.resolve([]),
            admin ? userNames(live.map((m) => (m.assignedBy ? String(m.assignedBy) : null))) : Promise.resolve(new Map<string, string | null>()),
        ]);
        const headPeople = await peopleOf(companyId, { memberIds: (heads as any[]).map((h) => h.companyMemberId) });
        const view = (m: any): MembershipView => {
            const departmentId = String(m.departmentId);
            const head = (heads as any[]).find((h) => String(h.departmentId) === departmentId);
            return {
                id: String(m._id), departmentId, departmentName: tree.get(departmentId)?.name ?? 'Department', departmentPath: pathOf(tree, departmentId),
                departmentStatus: tree.get(departmentId)?.status ?? 'ARCHIVED', isPrimary: Boolean(m.isPrimary), position: String(m.organizationalPosition ?? 'MEMBER'),
                status: m.status as MembershipStatus, startDate: iso(m.startDate), endDate: iso(m.endDate), suspendedAt: iso(m.suspendedAt), positionSince: iso(m.positionAssignedAt ?? m.startDate),
                assignedBy: admin ? { id: m.assignedBy ? String(m.assignedBy) : null, name: m.assignedBy ? actors.get(String(m.assignedBy)) ?? null : null } : { id: null, name: null },
                changeReason: admin ? m.changeReason ?? null : null,
                head: head ? { companyMemberId: String(head.companyMemberId), name: headPeople.byMember.get(String(head.companyMemberId))?.name ?? null } : null,
                teams: links.filter((l) => l.departmentId === departmentId),
                version: m.version ?? 0,
            };
        };
        const active = live.filter((m) => m.status === 'ACTIVE');
        const primary = active.find((m) => m.isPrimary);
        const inMemberDepartments = new Set(active.map((m) => String(m.departmentId)));
        const positions: EmployeeOrganization['positions'] = [
            ...active.map((m) => ({ unitKind: 'DEPARTMENT' as const, unitId: String(m.departmentId), unitName: tree.get(String(m.departmentId))?.name ?? 'Department', position: String(m.organizationalPosition ?? 'MEMBER') })),
            ...links.map((l) => ({ unitKind: 'TEAM' as const, unitId: l.teamId, unitName: l.teamName, position: l.position })),
        ];
        return {
            person: personRefOf(person, person.designationId ? designations.get(person.designationId) ?? null : null),
            primary: primary ? view(primary) : null,
            secondary: active.filter((m) => !m.isPrimary).map(view),
            suspended: live.filter((m) => m.status === 'SUSPENDED').map(view),
            otherTeams: links.filter((l) => !l.departmentId || !inMemberDepartments.has(l.departmentId)),
            positions,
            counts: { active: active.length, suspended: live.length - active.length, ended: (memberships as any[]).length - live.length, teams: links.length },
            canManage: extras.canManage,
            rolloutMode: extras.rolloutMode,
        };
    }

    /** ORG 7C: membership history of one person (newest first). */
    static async history(companyId: string, companyMemberId: string, query: { page?: number; limit?: number; departmentId?: string }) {
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter: Record<string, unknown> = { companyId: toOid(companyId), companyMemberId: toOid(companyMemberId) };
        if (query.departmentId && isObjectId(query.departmentId)) filter.departmentId = toOid(query.departmentId);
        const [rows, total, tree] = await Promise.all([
            MembershipEvent.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
            MembershipEvent.countDocuments(filter),
            departmentTree(companyId),
        ]);
        const actors = await userNames((rows as any[]).map((r) => (r.actorId ? String(r.actorId) : null)));
        const items = (rows as any[]).map((r): MembershipHistoryEntry => ({
            id: String(r._id), action: r.action, departmentId: String(r.departmentId), departmentName: tree.get(String(r.departmentId))?.name ?? 'Department',
            before: r.before ?? null, after: r.after ?? null,
            actor: { id: r.actorId ? String(r.actorId) : null, name: r.actorId ? actors.get(String(r.actorId)) ?? null : null },
            reason: r.reason ?? null, createdAt: iso(r.createdAt), permissionImpact: r.permissionImpact ?? null,
        }));
        return { items, pagination: pagination(page, limit, total) };
    }

    /**
     * ORG 7F: members of one department with filters, server-side search and pagination.
     * Team filters (TEAM_LEAD / TEAM_OPERATOR) use the person's teams in this department.
     */
    static async departmentMembers(companyId: string, departmentId: string, query: { filter?: DepartmentMemberFilter; search?: string; page?: number; limit?: number }): Promise<{ items: DepartmentMemberRow[]; pagination: ReturnType<typeof pagination>; counts: Record<string, number> } | null> {
        if (!isObjectId(departmentId)) return null;
        const company = toOid(companyId);
        const department: any = await Department.findOne({ _id: toOid(departmentId), companyId: company }).select('_id').lean();
        if (!department) return null;
        const { page, limit, skip } = pageOf(query.page, query.limit);
        const filter = query.filter ?? 'ALL';
        const match: Record<string, unknown> = { companyId: company, departmentId: toOid(departmentId), status: filter === 'SUSPENDED' ? 'SUSPENDED' : { $in: ['ACTIVE', 'SUSPENDED'] } };
        if (filter === 'PRIMARY') { match.isPrimary = true; match.status = 'ACTIVE'; }
        if (filter === 'SECONDARY') { match.isPrimary = false; match.status = 'ACTIVE'; }
        if (filter === 'HEAD' || filter === 'ASSISTANT_HEAD') { match.organizationalPosition = filter; match.status = 'ACTIVE'; }
        if (filter === 'MEMBER') { match.organizationalPosition = 'MEMBER'; match.status = 'ACTIVE'; }
        if (filter === 'TEAM_LEAD' || filter === 'TEAM_OPERATOR') {
            // People holding that team position in a live team of this department.
            const teams: any[] = await Team.find({ companyId: company, organizationDepartmentId: toOid(departmentId), isArchived: { $ne: true } }).select('_id leadId').lean();
            let memberIds: Types.ObjectId[] = [];
            if (filter === 'TEAM_OPERATOR') {
                memberIds = (await TeamMembership.distinct('companyMemberId', { companyId: company, teamId: { $in: teams.map((t) => t._id) }, status: 'ACTIVE', position: 'TEAM_OPERATOR' })) as Types.ObjectId[];
            } else {
                const leads = teams.map((t) => t.leadId).filter(Boolean);
                memberIds = leads.length ? ((await CompanyMember.find({ companyId: company, userId: { $in: leads } }).select('_id').lean()) as any[]).map((m) => m._id) : [];
            }
            match.companyMemberId = { $in: memberIds };
            match.status = 'ACTIVE';
        }
        const search = (query.search ?? '').trim();
        const pipeline: any[] = [
            { $match: match },
            { $lookup: { from: CompanyMember.collection.collectionName, localField: 'companyMemberId', foreignField: '_id', as: 'member' } },
            { $unwind: '$member' },
            { $match: { 'member.companyId': company } },
            { $lookup: { from: User.collection.collectionName, localField: 'member.userId', foreignField: '_id', as: 'user', pipeline: [{ $project: { name: 1 } }] } },
            { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
            ...(search ? [{ $match: { 'user.name': buildSearchRegex(search) } }] : []),
            { $sort: { isPrimary: -1, 'user.name': 1, _id: 1 } },
            { $facet: { items: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'n' }] } },
        ];
        const [result] = await DepartmentMembership.aggregate(pipeline).collation({ locale: 'en', strength: 2 });
        const rows: any[] = result?.items ?? [];
        const total = result?.total?.[0]?.n ?? 0;
        const people = await peopleOf(companyId, { memberIds: rows.map((r) => r.companyMemberId) });
        const designations = await designationNames(companyId, [...people.byMember.values()].map((p) => p.designationId));
        const userIds = [...people.byMember.values()].map((p) => toOid(p.userId));
        const teams: any[] = userIds.length
            ? await Team.find({ companyId: company, organizationDepartmentId: toOid(departmentId), isArchived: { $ne: true }, $or: [{ leadId: { $in: userIds } }, { memberIds: { $in: userIds } }] }).select('name leadId memberIds').lean()
            : [];
        const records: any[] = teams.length ? await TeamMembership.find({ companyId: company, teamId: { $in: teams.map((t) => t._id) }, status: 'ACTIVE' }).select('teamId userId companyMemberId position reportsToCompanyMemberId').lean() : [];
        const reportIds = [...new Set(records.filter((r) => r.reportsToCompanyMemberId).map((r) => String(r.reportsToCompanyMemberId)))];
        const reportPeople = reportIds.length ? await peopleOf(companyId, { memberIds: reportIds }) : { byMember: new Map<string, Person>() };
        const counts = await this.departmentCounts(companyId, departmentId);
        const items = rows.map((r): DepartmentMemberRow => {
            const p = people.byMember.get(String(r.companyMemberId));
            const own = teams.map((t) => {
                const s = structureOf(t, records.filter((x) => String(x.teamId) === String(t._id)));
                const pos = p ? (s.leadUserId === p.userId ? 'TEAM_LEAD' : s.operatorUserIds.includes(p.userId) ? 'TEAM_OPERATOR' : s.memberUserIds.includes(p.userId) ? 'TEAM_MEMBER' : null) : null;
                return pos ? { teamId: String(t._id), teamName: t.name, position: pos as TeamLinkPosition } : null;
            }).filter(Boolean) as DepartmentMemberRow['teams'];
            const reportRecord = records.find((x) => String(x.companyMemberId) === String(r.companyMemberId) && x.reportsToCompanyMemberId);
            return {
                membershipId: String(r._id),
                person: p ? personRefOf(p, p.designationId ? designations.get(p.designationId) ?? null : null) : { companyMemberId: String(r.companyMemberId), userId: String(r.member?.userId ?? ''), name: r.user?.name ?? null, avatar: null, designation: null, status: 'UNKNOWN', memberType: '' },
                isPrimary: Boolean(r.isPrimary), position: String(r.organizationalPosition ?? 'MEMBER'), status: r.status, startDate: iso(r.startDate), suspendedAt: iso(r.suspendedAt),
                teams: own, reportsTo: reportRecord ? reportPeople.byMember.get(String(reportRecord.reportsToCompanyMemberId))?.name ?? null : null,
                version: r.version ?? 0,
            };
        });
        return { items, pagination: pagination(page, limit, total), counts };
    }

    /** Counts per filter for one department (one aggregation). */
    static async departmentCounts(companyId: string, departmentId: string): Promise<Record<string, number>> {
        const [row] = await DepartmentMembership.aggregate([
            { $match: { companyId: toOid(companyId), departmentId: toOid(departmentId), status: { $in: ['ACTIVE', 'SUSPENDED'] } } },
            {
                $group: {
                    _id: null,
                    all: { $sum: 1 },
                    primary: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $eq: ['$isPrimary', true] }] }, 1, 0] } },
                    secondary: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $ne: ['$isPrimary', true] }] }, 1, 0] } },
                    heads: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $eq: ['$organizationalPosition', 'HEAD'] }] }, 1, 0] } },
                    assistants: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $eq: ['$organizationalPosition', 'ASSISTANT_HEAD'] }] }, 1, 0] } },
                    suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
                },
            },
        ]);
        return { ALL: row?.all ?? 0, PRIMARY: row?.primary ?? 0, SECONDARY: row?.secondary ?? 0, HEAD: row?.heads ?? 0, ASSISTANT_HEAD: row?.assistants ?? 0, SUSPENDED: row?.suspended ?? 0 };
    }

    /**
     * ORG 7A: company-wide employee search for pickers (works before a department is chosen); with
     * `departmentId`, only people of that department (ACTIVE or SUSPENDED membership), or with
     * `notInDepartmentId`, people without a membership there. Clients are never listed.
     */
    static async people(companyId: string, query: { search?: string; departmentId?: string; notInDepartmentId?: string; page?: number; limit?: number; includeInactive?: boolean }): Promise<{ items: EligiblePersonView[]; pagination: ReturnType<typeof pagination> }> {
        const company = toOid(companyId);
        const { page, limit, skip } = pageOf(query.page, query.limit, 50);
        const memberMatch: Record<string, unknown> = { companyId: company, memberType: { $ne: 'CLIENT' }, status: query.includeInactive ? { $in: ['ACTIVE', 'SUSPENDED'] } : 'ACTIVE' };
        const scopeDept = query.departmentId && isObjectId(query.departmentId) ? query.departmentId : null;
        const excludeDept = query.notInDepartmentId && isObjectId(query.notInDepartmentId) ? query.notInDepartmentId : null;
        if (scopeDept) {
            memberMatch._id = { $in: await DepartmentMembership.distinct('companyMemberId', { companyId: company, departmentId: toOid(scopeDept), status: { $in: ['ACTIVE', 'SUSPENDED'] } }) };
        } else if (excludeDept) {
            memberMatch._id = { $nin: await DepartmentMembership.distinct('companyMemberId', { companyId: company, departmentId: toOid(excludeDept), status: { $in: ['ACTIVE', 'SUSPENDED'] } }) };
        }
        const search = (query.search ?? '').trim();
        const userMatch: Record<string, unknown> = { accountStatus: { $ne: 'DELETED' } };
        if (search) userMatch.name = buildSearchRegex(search);
        const [result] = await CompanyMember.aggregate([
            { $match: memberMatch },
            { $lookup: { from: User.collection.collectionName, let: { uid: '$userId' }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$uid'] } } }, { $match: userMatch }, { $project: { name: 1, avatar: 1, isActive: 1, status: 1, accountStatus: 1 } }], as: 'user' } },
            { $unwind: '$user' },
            { $sort: { 'user.name': 1, _id: 1 } },
            { $facet: { items: [{ $skip: skip }, { $limit: limit }, { $project: { status: 1, memberType: 1, designationId: 1, userId: 1, user: 1 } }], total: [{ $count: 'n' }] } },
        ]).collation({ locale: 'en', strength: 2 });
        const members: any[] = result?.items ?? [];
        const total: number = result?.total?.[0]?.n ?? 0;
        const [designations, memberships, tree] = await Promise.all([
            designationNames(companyId, members.map((m) => (m.designationId ? String(m.designationId) : null))),
            members.length ? DepartmentMembership.find({ companyId: company, companyMemberId: { $in: members.map((m) => m._id) }, status: { $in: ['ACTIVE', 'SUSPENDED'] } }).select('departmentId companyMemberId isPrimary status organizationalPosition').lean() : Promise.resolve([]),
            departmentTree(companyId),
        ]);
        const items = members.map((m): EligiblePersonView => {
            const own = (memberships as any[]).filter((x) => String(x.companyMemberId) === String(m._id));
            const primary = own.find((x) => x.isPrimary && x.status === 'ACTIVE');
            const here = scopeDept ? own.find((x) => String(x.departmentId) === scopeDept) : null;
            const issue = leadershipIssueOf(m, m.user);
            return {
                companyMemberId: String(m._id), userId: String(m.userId), name: m.user?.name ?? null, avatar: m.user?.avatar ?? null,
                designation: m.designationId ? designations.get(String(m.designationId)) ?? null : null, status: String(m.status ?? 'ACTIVE'), memberType: String(m.memberType ?? ''),
                primaryDepartment: primary ? { id: String(primary.departmentId), name: tree.get(String(primary.departmentId))?.name ?? 'Department' } : null,
                departmentCount: own.filter((x) => x.status === 'ACTIVE').length,
                inDepartment: here ? { membershipId: String(here._id), status: here.status, isPrimary: Boolean(here.isPrimary), position: String(here.organizationalPosition ?? 'MEMBER') } : null,
                eligible: !issue,
                reason: issue === 'MEMBER_SUSPENDED' ? 'Suspended employee' : issue ? 'Account not active' : null,
            };
        });
        return { items, pagination: pagination(page, limit, total) };
    }
}

export default MembershipQueries;
