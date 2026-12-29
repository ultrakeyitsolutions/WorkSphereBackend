/**
 * Who is who in chat: the organization's active people, the units a person belongs to or leads, and
 * the people behind a channel. Always read from the existing project, department and team records, so
 * joining, moving or leaving counts from the next request on.
 *
 * members    the people of the unit: they get unread counts and notifications
 * overseers  may open the channel without belonging to it: Company Admins, the heads and assistant
 *            heads of the department and of the departments above it, and people acting for them
 * Clients are never part of these chats; they keep the project chats they had.
 */
import { Types } from 'mongoose';
import { memoizeInRequest } from '../access-control/access-context';
import { CompanyActorService } from '../access-control/actor.service';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import { Designation } from '../companyadmin/invitations/designation/designation.model';
import { Project, ProjectInCharge, ProjectSettings, ProjectTeamMember } from '../companyadmin/projects/project.model';
import { assignedProjectIds } from '../dashboard/utils/member-projects';
import { DeletionLogService } from '../deletion-log/deletion-log.service';
import { OrgDelegation } from '../organization/delegations/delegation.model';
import { IN_FORCE_STATUSES } from '../organization/delegations/delegation.types';
import { DepartmentMembership } from '../organization/department-membership.model';
import { Department } from '../organization/department.model';
import { isOrganizationFoundationEnabled } from '../organization/organization-rollout';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { Role } from '../roles/role.model';
import { TeamMembership } from '../teams/organization/team-membership.model';
import { Team } from '../teams/team.model';
import { User } from '../users/user.model';
import type { UnitType } from './chat.types';

export interface ChatActor { userId: string; companyId: string }
export interface ChatPerson { userId: string; name: string; avatar: string | null; designation: string | null }

const oid = (id: unknown) => new Types.ObjectId(String(id));
const oids = (ids: Iterable<unknown>) => [...ids].map(oid);
const strings = (ids: unknown[]) => ids.filter(Boolean).map(String);
const LIVE_TEAM = { isArchived: { $ne: true }, isActive: { $ne: false } };
const HEADS = ['HEAD', 'ASSISTANT_HEAD'];
const ACTING_HEADS = ['ACTING_DEPARTMENT_HEAD', 'ACTING_ASSISTANT_HEAD'];
/** Accounts that can sign in (as checked when a socket connects). */
const ACTIVE_ACCOUNT = {
    isActive: true, isDeleted: { $ne: true }, status: { $nin: ['SUSPENDED', 'DEACTIVATED', 'INACTIVE'] }, accountStatus: { $ne: 'SUSPENDED' },
};
const inForce = () => ({ status: { $in: IN_FORCE_STATUSES as any }, startAt: { $lte: new Date() }, endAt: { $gt: new Date() } });

/** Of `userIds` (default: everyone), the filter for the active members of the company who are not clients. */
async function peopleFilter(companyId: string, userIds?: Iterable<unknown>): Promise<any> {
    const only = userIds ? oids(new Set(strings([...userIds]))) : null;
    const rows: any[] = await CompanyMember.find({ companyId: oid(companyId), ...(only ? { userId: { $in: only } } : {}) }).select('userId status memberType').lean();
    const listed = rows.filter((r) => (r.status ?? 'ACTIVE') === 'ACTIVE' && r.memberType !== 'CLIENT').map((r) => r.userId);
    // An account of this company without a membership record is a member too (as at sign-in).
    const home = { companyId: oid(companyId), _id: only ? { $in: only, $nin: rows.map((r) => r.userId) } : { $nin: rows.map((r) => r.userId) } };
    return { ...ACTIVE_ACCOUNT, $or: [{ _id: { $in: listed } }, home] };
}

async function withDesignations(companyId: string, users: any[]): Promise<ChatPerson[]> {
    const rows: any[] = await CompanyMember.find({ companyId: oid(companyId), userId: { $in: users.map((u) => u._id) } }).select('userId designationId').lean();
    const titles: any[] = await Designation.find({ _id: { $in: rows.map((r) => r.designationId).filter(Boolean) } }).select('name').lean();
    const title = new Map(titles.map((t) => [String(t._id), t.name as string]));
    const of = new Map(rows.map((r) => [String(r.userId), title.get(String(r.designationId)) ?? null]));
    return users.map((u) => ({ userId: String(u._id), name: u.name || 'Member', avatar: u.avatar || null, designation: of.get(String(u._id)) ?? null }));
}

/** Department id → the department above it. Live departments only. */
async function departmentParents(companyId: string): Promise<Map<string, string | null>> {
    const rows: any[] = await Department.find({ companyId: oid(companyId), status: { $ne: 'ARCHIVED' } }).select('parentDepartmentId').lean();
    return new Map(rows.map((d) => [String(d._id), d.parentDepartmentId ? String(d.parentDepartmentId) : null]));
}
function chainOf(parents: Map<string, string | null>, id: string): string[] {
    const chain: string[] = [];
    for (let at: string | null | undefined = id; at && !chain.includes(at); at = parents.get(at)) chain.push(at);
    return chain;
}

export interface ChatUnits {
    /** An active member of the company who is not a client. */
    eligible: boolean;
    isAdmin: boolean;
    isLeader: boolean;
    memberOf: Record<UnitType, Set<string>>;
    /** Units the person leads: may open them and manage their channel. */
    leads: Record<UnitType, Set<string>>;
    /** Teams where the person is an operator (they manage the channel when the chat settings say so). */
    operates: Set<string>;
}
const NOTHING = (): ChatUnits => ({
    eligible: false, isAdmin: false, isLeader: false, operates: new Set(),
    memberOf: { PROJECT: new Set(), DEPARTMENT: new Set(), TEAM: new Set() }, leads: { PROJECT: new Set(), DEPARTMENT: new Set(), TEAM: new Set() },
});

export class ChatPeople {
    /** The active people among `userIds`. */
    static async active(companyId: string, userIds: Iterable<unknown>): Promise<Set<string>> {
        const ids = [...userIds];
        if (!ids.length) return new Set();
        return new Set(strings(await User.find(await peopleFilter(companyId, ids)).distinct('_id')));
    }

    static async describe(companyId: string, userIds: Iterable<unknown>): Promise<Map<string, ChatPerson>> {
        const users = await User.find({ _id: { $in: oids(new Set(strings([...userIds]))) } }).select('name avatar').lean();
        return new Map((await withDesignations(companyId, users)).map((p) => [p.userId, p]));
    }

    /** A page of active people by name. `among`: only these; null: everyone. */
    static async page(companyId: string, among: Iterable<string> | null, q: { search?: RegExp | null; page: number; limit: number; except?: string[] }) {
        const filter: any = { $and: [await peopleFilter(companyId, among ?? undefined), ...(q.search ? [{ name: q.search }] : []), ...(q.except?.length ? [{ _id: { $nin: oids(q.except) } }] : [])] };
        const [users, total] = await Promise.all([
            User.find(filter).select('name avatar').sort({ name: 1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
            User.countDocuments(filter),
        ]);
        return { items: await withDesignations(companyId, users), pagination: { total, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(total / q.limit)) } };
    }

    /** The Company Admins of this very company. */
    static admins(companyId: string): Promise<string[]> {
        return memoizeInRequest(`chat-admins:${companyId}`, async () => {
            const roles = await Role.find({ name: { $in: ['COMPANY_ADMIN', 'Admin', 'ADMIN'] } }).distinct('_id');
            const [known, home] = await Promise.all([
                DeletionLogService.companyAdminIds(companyId),
                User.find({ companyId: oid(companyId), role: { $in: roles }, isActive: true }).distinct('_id'),
            ]);
            const ids = [...new Set([...known, ...strings(home)])];
            const actors = await Promise.all(ids.map((id) => CompanyActorService.resolveById(id, companyId)));
            return ids.filter((_, i) => actors[i]?.hasAccess && isAdminRoleName(actors[i]!.role));
        });
    }

    static units({ userId, companyId }: ChatActor): Promise<ChatUnits> {
        return memoizeInRequest(`chat-units:${companyId}:${userId}`, () => this.readUnits(userId, companyId));
    }

    private static async readUnits(userId: string, companyId: string): Promise<ChatUnits> {
        const units = NOTHING();
        if (!Types.ObjectId.isValid(userId) || !Types.ObjectId.isValid(companyId)) return units;
        const [actor, active] = await Promise.all([CompanyActorService.resolveById(userId, companyId), this.active(companyId, [userId])]);
        if (!actor?.hasAccess || !active.has(userId)) return units;
        units.eligible = true;
        units.isAdmin = isAdminRoleName(actor.role);

        const [cid, me] = [oid(companyId), oid(userId)];
        const departments = isOrganizationFoundationEnabled(companyId);
        const seats: any[] = departments
            ? await CompanyMember.findOne({ companyId: cid, userId: me }).select('_id').lean().then((m: any) =>
                m ? DepartmentMembership.find({ companyId: cid, companyMemberId: m._id, status: 'ACTIVE' }).select('departmentId organizationalPosition').lean() : [])
            : [];
        const [acting, operating, assigned, own, inCharge] = await Promise.all([
            departments ? OrgDelegation.find({ companyId: cid, delegateUserId: me, ...inForce() }).select('type departmentId teamId').lean() : [],
            TeamMembership.find({ companyId: cid, userId: me, status: 'ACTIVE', position: 'TEAM_OPERATOR' }).distinct('teamId'),
            assignedProjectIds(cid, me),
            Project.find({ companyId: cid, createdById: me }).distinct('_id'),
            ProjectInCharge.find({ userId: me }).distinct('projectId'),
        ]);

        const led = strings([
            ...seats.filter((s) => HEADS.includes(s.organizationalPosition)).map((s) => s.departmentId),
            ...(acting as any[]).filter((d) => ACTING_HEADS.includes(d.type)).map((d) => d.departmentId),
        ]);
        if (led.length) {
            const parents = await departmentParents(companyId);
            for (const id of parents.keys()) if (chainOf(parents, id).some((up) => led.includes(up))) units.leads.DEPARTMENT.add(id);
        }
        const actingIn = (type: string) => strings((acting as any[]).filter((d) => d.type === type).map((d) => d.teamId));
        const teams: any[] = await Team.find({
            companyId: cid, ...LIVE_TEAM,
            $or: [
                { leadId: me }, { memberIds: me }, { managerIds: me }, { _id: { $in: oids([...actingIn('ACTING_TEAM_LEAD'), ...actingIn('ACTING_TEAM_OPERATOR')]) } },
                { organizationDepartmentId: { $in: oids(units.leads.DEPARTMENT) } },
            ],
        }).select('leadId memberIds managerIds organizationDepartmentId').lean();

        for (const s of seats) units.memberOf.DEPARTMENT.add(String(s.departmentId));
        for (const t of teams) {
            const id = String(t._id);
            const department = departments && t.organizationDepartmentId ? String(t.organizationDepartmentId) : null;
            const leader = [t.leadId, ...(t.managerIds ?? [])].some((x) => String(x) === userId);
            const belongs = leader || (t.memberIds ?? []).some((x: unknown) => String(x) === userId);
            if (belongs) units.memberOf.TEAM.add(id);
            if (belongs && department) units.memberOf.DEPARTMENT.add(department);
            if (leader || actingIn('ACTING_TEAM_LEAD').includes(id) || (department && units.leads.DEPARTMENT.has(department))) units.leads.TEAM.add(id);
            if ((belongs && strings(operating).includes(id)) || actingIn('ACTING_TEAM_OPERATOR').includes(id)) units.operates.add(id);
        }
        for (const id of strings([...assigned, ...own])) units.memberOf.PROJECT.add(id);
        for (const id of strings([...own, ...inCharge])) if (units.memberOf.PROJECT.has(id)) units.leads.PROJECT.add(id);
        units.isLeader = units.isAdmin || actor.memberType === 'MANAGER' || units.operates.size > 0 || units.leads.DEPARTMENT.size > 0 || units.leads.TEAM.size > 0;
        return units;
    }

    /** Unverified user ids of the people in units (they may include people who left: see `active`). */
    private static async idsIn(companyId: string, of: { projects?: Iterable<string>; departments?: Iterable<string>; teams?: Iterable<string> }): Promise<string[]> {
        const cid = oid(companyId);
        const [projects, departments, teams] = [oids(of.projects ?? []), oids(of.departments ?? []), oids(of.teams ?? [])];
        const open = projects.length ? await ProjectSettings.find({ projectId: { $in: projects }, isConfidential: true }).distinct('projectId').then((c) => projects.filter((p) => !strings(c).includes(String(p)))) : [];
        const [seats, inTeams, creators, inCharge, onProject] = await Promise.all([
            departments.length ? DepartmentMembership.find({ companyId: cid, departmentId: { $in: departments }, status: 'ACTIVE' }).distinct('companyMemberId') : [],
            departments.length || teams.length || open.length ? Team.find({
                companyId: cid, ...LIVE_TEAM, $or: [{ _id: { $in: teams } }, { organizationDepartmentId: { $in: departments } }, { projectIds: { $in: open } }],
            }).select('leadId memberIds managerIds').lean() : [],
            projects.length ? Project.find({ _id: { $in: projects }, companyId: cid }).distinct('createdById') : [],
            projects.length ? ProjectInCharge.find({ projectId: { $in: projects } }).distinct('userId') : [],
            projects.length ? ProjectTeamMember.find({ projectId: { $in: projects } }).distinct('userId') : [],
        ]);
        const seated = seats.length ? await CompanyMember.find({ _id: { $in: seats }, companyId: cid }).distinct('userId') : [];
        return [...new Set(strings([...seated, ...creators, ...inCharge, ...onProject, ...(inTeams as any[]).flatMap((t) => [t.leadId, ...(t.memberIds ?? []), ...(t.managerIds ?? [])])]))];
    }

    static async membersOf(companyId: string, type: UnitType, id: string): Promise<Set<string>> {
        return this.active(companyId, await this.idsIn(companyId, { projects: type === 'PROJECT' ? [id] : [], departments: type === 'DEPARTMENT' ? [id] : [], teams: type === 'TEAM' ? [id] : [] }));
    }

    static async overseersOf(companyId: string, type: UnitType, id: string): Promise<Set<string>> {
        const admins = await this.admins(companyId);
        if (type === 'PROJECT') return this.active(companyId, admins);
        const cid = oid(companyId);
        const foundation = isOrganizationFoundationEnabled(companyId);
        const team: any = type === 'TEAM' ? await Team.findOne({ _id: oid(id), companyId: cid }).select('organizationDepartmentId').lean() : null;
        const department = type === 'DEPARTMENT' ? id : team?.organizationDepartmentId ? String(team.organizationDepartmentId) : null;
        const chain = foundation && department ? oids(chainOf(await departmentParents(companyId), department)) : [];
        const [seats, acting] = await Promise.all([
            chain.length ? DepartmentMembership.find({ companyId: cid, departmentId: { $in: chain }, status: 'ACTIVE', organizationalPosition: { $in: HEADS } }).distinct('companyMemberId') : [],
            foundation ? OrgDelegation.find({
                companyId: cid, ...inForce(),
                $or: [{ departmentId: { $in: chain }, type: { $in: ACTING_HEADS as any } }, ...(type === 'TEAM' ? [{ teamId: oid(id), type: { $in: ['ACTING_TEAM_LEAD', 'ACTING_TEAM_OPERATOR'] as any } }] : [])],
            }).distinct('delegateUserId') : [],
        ]);
        const heads = seats.length ? await CompanyMember.find({ _id: { $in: seats }, companyId: cid }).distinct('userId') : [];
        return this.active(companyId, [...admins, ...strings(heads), ...strings(acting)]);
    }

    /** Everyone who shares a project, department or team with this person, and the Company Admins. */
    static async sharingUnits(actor: ChatActor): Promise<Set<string>> {
        const u = await this.units(actor);
        const both = (type: UnitType) => new Set([...u.memberOf[type], ...u.leads[type]]);
        const [ids, admins] = await Promise.all([
            this.idsIn(actor.companyId, { projects: both('PROJECT'), departments: both('DEPARTMENT'), teams: both('TEAM') }), this.admins(actor.companyId),
        ]);
        const people = await this.active(actor.companyId, [...ids, ...admins]);
        people.delete(actor.userId);
        return people;
    }
}
