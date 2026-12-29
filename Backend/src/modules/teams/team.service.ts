import { buildSearchRegex } from '../../utils/regex';
import { Types } from 'mongoose';
import { Team } from './team.model';
import { CreateTeamDto, UpdateTeamDto, ITeamDocument } from './team.types';
import { AppError } from '../../utils/AppError';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Project } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { ProjectAccessService } from '../access-control/project-access.service';
import { Task, COMPLETED_STATUS_NAME, CANCELLED_STATUS_NAME } from '../tasks/task.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { FeatureRevocationService } from '../companyadmin/settings/feature-revocation.service';
import { ManagerAssignmentAudit } from '../manager/models/manager-audit.model';
import { ManagerAuditAction } from '../manager/constants/manager.constants';
import { Department } from '../organization/department.model';

/** ORG 6B: a department and every department below it (company scoped, cycle safe). */
async function departmentAndDescendants(companyId: Types.ObjectId, departmentId: string): Promise<Types.ObjectId[]> {
    const rows: any[] = await Department.find({ companyId }).select('_id parentDepartmentId').lean();
    const children = new Map<string, string[]>();
    for (const d of rows) {
        const parent = d.parentDepartmentId ? String(d.parentDepartmentId) : null;
        if (parent) children.set(parent, [...(children.get(parent) ?? []), String(d._id)]);
    }
    const out = new Set<string>([departmentId]);
    const queue = [departmentId];
    while (queue.length && out.size <= rows.length) {
        for (const c of children.get(queue.shift()!) ?? []) if (!out.has(c)) { out.add(c); queue.push(c); }
    }
    return [...out].map((id) => new Types.ObjectId(id));
}

/** Who is calling. Every team operation is authorised against it. */
export interface TeamActor {
    userId: string;
    role?: string;
}

const ADMIN_ROLES = ['COMPANY_ADMIN', 'SUPER_ADMIN', 'ADMIN'];
const IN_PROGRESS_STATUS = /^(IN_PROGRESS|WORKING|ACTIVE)$/;

const toOid = (id: unknown) => new Types.ObjectId(String(id));

/**
 * ORG 7A: field disclosure for the legacy team responses. Email addresses are returned only to
 * Company Admins, managers (MANAGER role), the team's lead and managers, and for the person
 * themselves; everyone else gets `email: null` (the rest of the shape is unchanged).
 */
function emailDisclosure(actor: TeamActor | undefined, team: any): (person: any) => string | null {
    if (!actor) return (person: any) => person?.email ?? null;
    const role = String(actor.role ?? '').toUpperCase();
    const id = (v: any) => String(v?._id ?? v ?? '');
    const privileged = ADMIN_ROLES.includes(role) || role === 'MANAGER'
        || id(team?.leadId) === actor.userId || (team?.managerIds ?? []).some((m: any) => id(m) === actor.userId);
    return (person: any) => (privileged || id(person) === actor.userId ? person?.email ?? null : null);
}

/**
 * ORG 4: keeps organization positions in step after a change through these (legacy) endpoints.
 * Loaded lazily (no import cycle); a no-op while the organization foundation is off; never throws.
 */
async function syncPositions(companyId: string, teamIds: unknown[], actorId: string | null): Promise<void> {
    try {
        const { TeamOrganizationService } = await import('./organization/team-organization.service.js');
        await TeamOrganizationService.syncAfterLegacyChange(companyId, teamIds, actorId);
    } catch {
        // positions are corrected on the next organization change of the team
    }
}

/** ORG 4: additive fields on legacy team responses (organization department, operators, positions). */
async function organizationExtras(companyId: string, teams: any[]) {
    try {
        const { TeamOrganizationService } = await import('./organization/team-organization.service.js');
        return await TeamOrganizationService.legacyExtras(companyId, teams);
    } catch {
        return new Map();
    }
}
const uniqueOids = (ids: Types.ObjectId[]) => Array.from(new Set(ids.map(String))).map(toOid);

export class TeamService {
    // ═══════════════════════════════════════════════════════════════════════
    // Authorisation helpers
    // ═══════════════════════════════════════════════════════════════════════

    static isAdmin(actor?: TeamActor): boolean {
        return !!actor && ADMIN_ROLES.includes((actor.role || '').toUpperCase());
    }

    /** Lead or manager of this team. */
    private static isTeamManager(team: any, userId: string): boolean {
        if (team.leadId && String(team.leadId._id || team.leadId) === userId) return true;
        return (team.managerIds || []).some((m: any) => String(m._id || m) === userId);
    }

    /** Admins, or the team's own lead / managers. */
    private static assertCanManageTeam(team: any, actor: TeamActor) {
        if (this.isAdmin(actor) || this.isTeamManager(team, actor.userId)) return;
        throw AppError.forbidden('You can only manage teams you lead or manage.');
    }

    /** A company member with Manager access (memberType MANAGER). */
    private static async isCompanyManager(companyId: string, userId: string): Promise<boolean> {
        return !!(await CompanyMember.exists({
            companyId: toOid(companyId),
            userId: toOid(userId),
            status: 'ACTIVE',
            memberType: 'MANAGER',
        }));
    }

    /** Keeps only ids of active members of this company (no cross-company ids). */
    private static async filterCompanyUsers(companyId: string, ids: unknown[] | undefined): Promise<Types.ObjectId[]> {
        const valid = uniqueOids((ids || []).filter((id) => Types.ObjectId.isValid(String(id))).map(toOid));
        if (valid.length === 0) return [];
        const members = await CompanyMember.find({ companyId: toOid(companyId), userId: { $in: valid }, status: 'ACTIVE' })
            .select('userId')
            .lean();
        return uniqueOids(members.map((m: any) => m.userId as Types.ObjectId));
    }

    /**
     * Keeps only this company's projects; non-admins may only link projects they can access.
     * `alreadyLinked`: projects the team already has. Keeping a link someone else made needs no
     * permission, so saving the team does not silently drop it (PR 5C).
     */
    private static async filterCompanyProjects(
        companyId: string, ids: unknown[] | undefined, actor: TeamActor, alreadyLinked: Set<string> = new Set()
    ): Promise<Types.ObjectId[]> {
        const valid = uniqueOids((ids || []).filter((id) => Types.ObjectId.isValid(String(id))).map(toOid));
        if (valid.length === 0) return [];
        const projects = await Project.find({ companyId: toOid(companyId), _id: { $in: valid }, deletedAt: null }).select('_id createdById').lean();
        let allowed = projects.map((p) => p._id as Types.ObjectId);
        if (!this.isAdmin(actor)) {
            const kept = allowed.filter((id) => alreadyLinked.has(String(id)));
            allowed = allowed.filter((id) => !alreadyLinked.has(String(id)));
            const checks = await Promise.all(allowed.map((pId) => ProjectService.canAccessProject(companyId, actor.userId, pId)));
            allowed = allowed.filter((_, i) => checks[i]);
            // A link gives the team's members the project: it needs the right to manage its people (rule: project-write).
            const manageable = await ProjectAccessService.filterManageable(
                { userId: actor.userId, companyId, role: actor.role },
                projects.filter((p) => allowed.some((id) => id.equals(p._id as Types.ObjectId))) as any[],
                new Set(allowed.map(String))
            );
            allowed = [...kept, ...allowed.filter((id) => manageable.has(String(id)))];
        }
        return allowed;
    }

    /**
     * Of the linked projects `removeIds`, those this person may unlink. Unlinking takes the
     * project away from the team's members, so it needs the same Manage right as linking
     * (rule: project-write; off and shadow: all, as before). Admins, and links to projects that
     * no longer exist, are always removable.
     */
    private static async filterUnlinkable(companyId: string, removeIds: string[], actor: TeamActor): Promise<Set<string>> {
        const all = new Set(removeIds.map(String));
        if (all.size === 0 || this.isAdmin(actor)) return all;
        const live = await Project.find({ companyId: toOid(companyId), _id: { $in: [...all].map(toOid) }, deletedAt: null }).select('_id createdById companyId').lean();
        const liveIds = new Set(live.map((p) => String(p._id)));
        const manageable = await ProjectAccessService.filterManageable(
            { userId: actor.userId, companyId, role: actor.role }, live as any[], liveIds, 'TEAM_UNLINK_NOT_AUTHORIZED'
        );
        return new Set([...all].filter((id) => !liveIds.has(id) || manageable.has(id)));
    }

    /**
     * How many newly requested projects were left out: a count only, so nothing about them is revealed.
     * Links the team already had are not counted (a deleted project's link is dropped quietly, as before).
     */
    private static notLinkedCount(requested: unknown[] | undefined, linked: Types.ObjectId[], alreadyLinked: Set<string> = new Set()): number {
        const asked = new Set((requested || []).map(String));
        const got = new Set(linked.map(String));
        return [...asked].filter((id) => !got.has(id) && !alreadyLinked.has(id)).length;
    }

    /** Teams a non-admin may see: ones they lead, manage or belong to, plus manager-assignment teams. */
    private static async visibleTeamFilter(companyId: string, actor: TeamActor): Promise<Record<string, unknown> | null> {
        if (this.isAdmin(actor)) return null;
        const uId = toOid(actor.userId);
        let assignedTeamIds: Types.ObjectId[] = [];
        try {
            const scope = await TeamAccessService.resolveScope(companyId, actor.userId, actor.role);
            assignedTeamIds = scope.allTeamIds;
        } catch {
            assignedTeamIds = [];
        }
        return { $or: [{ leadId: uId }, { managerIds: uId }, { memberIds: uId }, { _id: { $in: assignedTeamIds } }] };
    }

    /** Clears the cached manager-dashboard scope of everyone who manages these teams. */
    /** Public since ORG 4 (organization team changes clear the same scopes). */
    static async invalidateTeamScopes(companyId: string, teams: any[], extraUserIds: string[] = []) {
        const ids = new Set<string>(extraUserIds.filter(Boolean));
        for (const t of teams) {
            if (!t) continue;
            if (t.leadId) ids.add(String(t.leadId));
            (t.managerIds || []).forEach((m: any) => ids.add(String(m)));
        }
        // Managers who reach these teams through an assignment see them too (PR 6G).
        const teamIds = teams.filter(Boolean).map((t: any) => t._id).filter(Boolean);
        if (teamIds.length > 0) {
            try {
                const { ManagerAssignment } = await import('../manager/models/manager-assignment.model.js');
                const assigned = await ManagerAssignment.distinct('managerId', { companyId: toOid(companyId), teamId: { $in: teamIds }, isActive: true });
                assigned.forEach((m: any) => ids.add(String(m)));
            } catch {
                // the assigned managers' scopes expire on their own (5 minutes)
            }
        }
        await Promise.all([...ids].map((id) => TeamAccessService.invalidateScopeCache(companyId, id).catch(() => {})));
    }

    /**
     * ORG 4, additive and only while the organization foundation is on for the company: the
     * organization department, the operator count and each person's team position (user id →
     * TEAM_LEAD / TEAM_OPERATOR / TEAM_MEMBER). Existing fields are never changed.
     */
    private static extraFields(extra: any, team: any): Record<string, unknown> {
        if (!extra) return {};
        return {
            organizationDepartment: extra.organizationDepartment,
            unmapped: !team.organizationDepartmentId,
            operatorsCount: extra.operatorsCount,
            positions: extra.positions,
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CRUD
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Create a new team within the company.
     * Admins can set any lead/managers. A manager (memberType MANAGER) can create a team
     * that they lead themselves.
     */
    public static async createTeam(companyIdStr: string, actor: TeamActor, data: CreateTeamDto): Promise<ITeamDocument> {
        const companyId = toOid(companyIdStr);
        const creatorId = toOid(actor.userId);
        const isAdmin = this.isAdmin(actor);

        if (!data?.name || !data.name.trim()) throw AppError.badRequest('Team name is required');

        if (!isAdmin) {
            if (!(await this.isCompanyManager(companyIdStr, actor.userId))) {
                throw AppError.forbidden('Only administrators and managers can create teams.');
            }
            const otherManagers = (data.managerIds || []).filter((id) => String(id) !== actor.userId);
            if ((data.leadId && String(data.leadId) !== actor.userId) || otherManagers.length > 0) {
                throw AppError.forbidden('Only an administrator can choose another team lead or managers.');
            }
        }

        // Check duplicate name
        const existing = await Team.findOne({ companyId, name: data.name.trim() }).lean();
        if (existing) {
            throw AppError.badRequest('A team with this name already exists in your company');
        }

        let leadId: Types.ObjectId | null = null;
        if (data.leadId) {
            if (!Types.ObjectId.isValid(data.leadId)) throw AppError.badRequest('Invalid leadId');
            leadId = toOid(data.leadId);
            const member = await CompanyMember.findOne({ companyId, userId: leadId, status: 'ACTIVE' }).lean();
            if (!member) {
                throw AppError.badRequest('Assigned team lead is not an active member of this organization');
            }
        } else if (!isAdmin) {
            leadId = creatorId;
        }

        const managerIds = await this.filterCompanyUsers(companyIdStr, isAdmin ? data.managerIds : [actor.userId]);
        if (leadId && !managerIds.some((m) => m.equals(leadId!))) {
            managerIds.push(leadId);
        } else if (!leadId && managerIds.length > 0) {
            leadId = managerIds[0];
        }

        const [memberIds, projectIds] = await Promise.all([
            this.filterCompanyUsers(companyIdStr, data.memberIds),
            this.filterCompanyProjects(companyIdStr, data.projectIds, actor),
        ]);

        const departmentId = data.departmentId && Types.ObjectId.isValid(data.departmentId)
            ? toOid(data.departmentId)
            : null;

        const team = await Team.create({
            companyId,
            name: data.name.trim(),
            code: data.code ? data.code.trim().toUpperCase() : undefined,
            description: data.description ? data.description.trim() : undefined,
            departmentId,
            departmentName: data.departmentName ? data.departmentName.trim() : undefined,
            leadId,
            managerIds: uniqueOids(managerIds),
            memberIds,
            projectIds,
            createdBy: creatorId,
            isActive: true,
            isArchived: false,
        });

        await this.invalidateTeamScopes(companyIdStr, [team]);
        team.$locals.notLinkedCount = this.notLinkedCount(data.projectIds, projectIds);
        return team;
    }

    /**
     * Get teams with pagination and filtering.
     * Admins see every team; everyone else sees only teams they lead, manage, belong to,
     * or are assigned to as a manager.
     */
    public static async getTeams(
        companyIdStr: string,
        query: {
            page?: number;
            limit?: number;
            search?: string;
            departmentId?: string;
            leadId?: string;
            isActive?: boolean;
            isArchived?: boolean;
            teamIds?: Types.ObjectId[];
            /** ORG 4: teams of an organization department, or (unmapped) teams without one. */
            organizationDepartmentId?: string;
            unmapped?: boolean;
            /** ORG 6B: with organizationDepartmentId, include its sub-departments' teams. */
            includeSubdepartments?: boolean;
        },
        actor?: TeamActor
    ) {
        const companyId = toOid(companyIdStr);
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
        const skip = (page - 1) * limit;

        const filter: any = { companyId };
        const and: any[] = [];

        filter.isArchived = query.isArchived !== undefined ? query.isArchived : false;
        if (query.isActive !== undefined) filter.isActive = query.isActive;

        if (query.departmentId && Types.ObjectId.isValid(query.departmentId)) {
            filter.departmentId = toOid(query.departmentId);
        }
        if (query.leadId && Types.ObjectId.isValid(query.leadId)) {
            filter.leadId = toOid(query.leadId);
        }
        if (query.organizationDepartmentId && Types.ObjectId.isValid(query.organizationDepartmentId)) {
            filter.organizationDepartmentId = query.includeSubdepartments
                ? { $in: await departmentAndDescendants(companyId, query.organizationDepartmentId) }
                : toOid(query.organizationDepartmentId);
        } else if (query.unmapped) {
            filter.organizationDepartmentId = { $in: [null] };
        }
        if (query.teamIds && query.teamIds.length > 0) {
            filter._id = { $in: query.teamIds };
        }
        if (query.search && query.search.trim()) {
            const regex = buildSearchRegex(query.search);
            and.push({ $or: [{ name: regex }, { code: regex }, { description: regex }] });
        }

        // Callers without an actor (internal use) keep full company access.
        if (actor) {
            const visible = await this.visibleTeamFilter(companyIdStr, actor);
            if (visible) and.push(visible);
        }
        if (and.length) filter.$and = and;

        const [teams, total] = await Promise.all([
            Team.find(filter)
                .populate('leadId', 'name email avatar status')
                .populate('managerIds', 'name email avatar status')
                .populate('departmentId', 'name')
                .populate('projectIds', 'name status priority startDate endDate')
                .populate('memberIds', 'name email avatar status')
                .sort({ name: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Team.countDocuments(filter),
        ]);

        const extras = await organizationExtras(companyIdStr, teams);
        return {
            teams: teams.map((t: any) => { const email = emailDisclosure(actor, t); return {
                ...this.extraFields(extras.get(String(t._id)), t),
                id: t._id,
                name: t.name,
                code: t.code,
                description: t.description,
                department: t.departmentId ? { id: t.departmentId._id, name: t.departmentId.name } : null,
                departmentName: t.departmentName,
                lead: t.leadId ? { id: t.leadId._id, name: t.leadId.name, email: email(t.leadId), avatar: t.leadId.avatar } : null,
                managers: (t.managerIds && t.managerIds.length > 0 ? t.managerIds : (t.leadId ? [t.leadId] : [])).map((m: any) => ({
                    id: m._id,
                    name: m.name,
                    email: email(m),
                    avatar: m.avatar,
                    status: m.status,
                })),
                membersCount: (t.memberIds || []).length,
                members: (t.memberIds || []).map((m: any) => ({
                    id: m._id,
                    name: m.name,
                    email: email(m),
                    avatar: m.avatar,
                    status: m.status,
                })),
                projectsCount: (t.projectIds || []).length,
                projects: (t.projectIds || []).map((p: any) => ({
                    id: p._id,
                    name: p.name,
                    status: p.status,
                    priority: p.priority,
                })),
                isActive: t.isActive,
                isArchived: t.isArchived,
                createdAt: t.createdAt,
            }; }),
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        };
    }

    /**
     * Get a single team by ID. Non-admins get 404 for teams they cannot see.
     */
    public static async getTeamById(companyIdStr: string, teamIdStr: string, actor?: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const filter: any = { _id: teamIdStr, companyId: companyIdStr };
        if (actor) {
            const visible = await this.visibleTeamFilter(companyIdStr, actor);
            if (visible) filter.$and = [visible];
        }

        const team = await Team.findOne(filter)
            .populate('leadId', 'name email avatar status')
            .populate('managerIds', 'name email avatar status')
            .populate('departmentId', 'name')
            .populate('projectIds', 'name status priority startDate endDate actualEndDate')
            .populate('memberIds', 'name email avatar status lastLoginAt')
            .populate('createdBy', 'name email')
            .lean();

        if (!team) {
            throw AppError.notFound('Team not found');
        }

        const extras = await organizationExtras(companyIdStr, [team]);
        const email = emailDisclosure(actor, team);
        return {
            ...this.extraFields(extras.get(String(team._id)), team),
            id: team._id,
            name: team.name,
            code: team.code,
            description: team.description,
            department: team.departmentId ? { id: (team.departmentId as any)._id, name: (team.departmentId as any).name } : null,
            departmentName: team.departmentName,
            lead: team.leadId ? {
                id: (team.leadId as any)._id,
                name: (team.leadId as any).name,
                email: email(team.leadId),
                avatar: (team.leadId as any).avatar,
                status: (team.leadId as any).status,
            } : null,
            managers: ((team.managerIds && team.managerIds.length > 0 ? team.managerIds : (team.leadId ? [team.leadId] : [])) as any[]).map((m: any) => ({
                id: m._id,
                name: m.name,
                email: email(m),
                avatar: m.avatar,
                status: m.status,
            })),
            members: (team.memberIds || []).map((m: any) => ({
                id: m._id,
                name: m.name,
                email: email(m),
                avatar: m.avatar,
                status: m.status,
                lastLoginAt: m.lastLoginAt,
            })),
            membersCount: (team.memberIds || []).length,
            projects: (team.projectIds || []).map((p: any) => ({
                id: p._id,
                name: p.name,
                status: p.status,
                priority: p.priority,
                startDate: p.startDate,
                endDate: p.endDate,
            })),
            projectsCount: (team.projectIds || []).length,
            isActive: team.isActive,
            isArchived: team.isArchived,
            createdAt: team.createdAt,
            updatedAt: team.updatedAt,
            // PR 12: whether the caller may change this team (members, projects, details): the
            // same rule as assertCanManageTeam, so screens offer exactly what will be accepted.
            ...(actor ? { canManage: this.isAdmin(actor) || this.isTeamManager(team, actor.userId) } : {}),
        };
    }

    /**
     * Update team details. Team leads/managers can edit their own team's details, members
     * and projects; only admins can change the lead, managers, department or archive state.
     */
    public static async updateTeam(companyIdStr: string, teamIdStr: string, actor: TeamActor, data: UpdateTeamDto) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) {
            throw AppError.notFound('Team not found');
        }
        this.assertCanManageTeam(team, actor);

        if (!this.isAdmin(actor)) {
            const sameId = (a: unknown, b: unknown) => String(a || '') === String(b || '');
            const sameSet = (a: unknown[] = [], b: unknown[] = []) => {
                const sa = new Set(a.map(String));
                const sb = new Set(b.map(String));
                return sa.size === sb.size && [...sa].every((x) => sb.has(x));
            };
            const changesAdminFields =
                (data.leadId !== undefined && !sameId(data.leadId, team.leadId)) ||
                (Array.isArray(data.managerIds) && !sameSet(
                    [...data.managerIds, ...(team.leadId ? [String(team.leadId)] : [])],
                    team.managerIds || []
                )) ||
                (data.departmentId !== undefined && !sameId(data.departmentId, team.departmentId)) ||
                (data.isArchived !== undefined && data.isArchived !== team.isArchived) ||
                (data.isActive !== undefined && data.isActive !== team.isActive);
            if (changesAdminFields) {
                throw AppError.forbidden('Only an administrator can change the team lead, managers, department or status.');
            }
        }

        const oldLeadId = team.leadId ? team.leadId.toString() : null;
        const oldManagerIds = (team.managerIds || []).map((m: any) => m.toString());

        if (data.name && data.name.trim() !== team.name) {
            const duplicate = await Team.findOne({
                companyId: companyIdStr,
                name: data.name.trim(),
                _id: { $ne: team._id },
            }).lean();
            if (duplicate) throw AppError.badRequest('A team with this name already exists');
            team.name = data.name.trim();
        }

        if (data.code !== undefined) team.code = data.code ? data.code.trim().toUpperCase() : undefined;
        if (data.description !== undefined) team.description = data.description ? data.description.trim() : undefined;
        if (data.departmentId !== undefined) {
            team.departmentId = data.departmentId && Types.ObjectId.isValid(data.departmentId)
                ? toOid(data.departmentId)
                : null;
        }
        if (data.departmentName !== undefined) team.departmentName = data.departmentName;
        if (data.isActive !== undefined) team.isActive = data.isActive;
        if (data.isArchived !== undefined) team.isArchived = data.isArchived;

        if (data.leadId !== undefined) {
            if (data.leadId && Types.ObjectId.isValid(data.leadId)) {
                const [lead] = await this.filterCompanyUsers(companyIdStr, [data.leadId]);
                if (!lead) throw AppError.badRequest('Assigned team lead is not an active member of this organization');
                team.leadId = lead;
            } else {
                team.leadId = null;
            }
        }

        if (Array.isArray(data.managerIds)) {
            const parsed = await this.filterCompanyUsers(companyIdStr, data.managerIds);
            if (team.leadId && !parsed.some((m) => m.equals(team.leadId!))) {
                parsed.push(team.leadId);
            }
            team.managerIds = uniqueOids(parsed);
        } else if (team.leadId && (!team.managerIds || team.managerIds.length === 0)) {
            team.managerIds = [team.leadId];
        }

        if (Array.isArray(data.memberIds)) {
            team.memberIds = await this.filterCompanyUsers(companyIdStr, data.memberIds);
        }

        let notLinkedCount = 0;
        let notUnlinkedCount = 0;
        if (Array.isArray(data.projectIds)) {
            const alreadyLinked = new Set((team.projectIds || []).map(String));
            const kept = await this.filterCompanyProjects(companyIdStr, data.projectIds, actor, alreadyLinked);
            notLinkedCount = this.notLinkedCount(data.projectIds, kept, alreadyLinked);
            // Links left out of the request are removed only where the person may unlink them.
            const requested = new Set(kept.map(String));
            const removing = [...alreadyLinked].filter((id) => !requested.has(id));
            const unlinkable = await this.filterUnlinkable(companyIdStr, removing, actor);
            const stays = removing.filter((id) => !unlinkable.has(id));
            notUnlinkedCount = stays.length;
            team.projectIds = uniqueOids([...kept, ...stays.map(toOid)]);
        }

        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team], [...oldManagerIds, ...(oldLeadId ? [oldLeadId] : [])]);
        await syncPositions(companyIdStr, [team._id], actor.userId);

        return { ...(await this.getTeamById(companyIdStr, teamIdStr)), notLinkedCount, notUnlinkedCount };
    }

    /**
     * Delete / Archive a team (admins only — enforced by the route).
     */
    public static async deleteTeam(companyIdStr: string, teamIdStr: string, _deleterIdStr: string) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) {
            throw AppError.notFound('Team not found');
        }

        const leadId = team.leadId ? team.leadId.toString() : null;

        team.isArchived = true;
        team.isActive = false;
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        await syncPositions(companyIdStr, [team._id], _deleterIdStr);
        if (leadId) {
            await FeatureRevocationService.revokeManagerAccess(
                companyIdStr,
                leadId,
                'REVOKE_TEAM',
                teamIdStr,
                undefined,
                'Team was archived'
            );
        }

        return { success: true, message: 'Team archived successfully' };
    }

    /**
     * Add members to team
     */
    public static async addMembers(companyIdStr: string, teamIdStr: string, memberIdsToAdd: string[], actor: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');
        this.assertCanManageTeam(team, actor);

        const validOids = await this.filterCompanyUsers(companyIdStr, memberIdsToAdd);
        team.memberIds = uniqueOids([...(team.memberIds || []), ...validOids]);
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        await syncPositions(companyIdStr, [team._id], actor.userId);
        return this.getTeamById(companyIdStr, teamIdStr);
    }

    /**
     * Remove members from team
     */
    public static async removeMembers(companyIdStr: string, teamIdStr: string, memberIdsToRemove: string[], actor: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');
        this.assertCanManageTeam(team, actor);

        const removeSet = new Set((memberIdsToRemove || []).map(String));
        team.memberIds = (team.memberIds || []).filter((id) => !removeSet.has(id.toString()));
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        await syncPositions(companyIdStr, [team._id], actor.userId);
        return this.getTeamById(companyIdStr, teamIdStr);
    }

    /**
     * Link projects to team
     */
    public static async linkProjects(companyIdStr: string, teamIdStr: string, projectIdsToLink: string[], actor: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');
        this.assertCanManageTeam(team, actor);

        const alreadyLinked = new Set((team.projectIds || []).map(String));
        const validOids = await this.filterCompanyProjects(companyIdStr, projectIdsToLink, actor, alreadyLinked);
        team.projectIds = uniqueOids([...(team.projectIds || []), ...validOids]);
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        // How many of the requested projects were left out (not found, or not yours to link): a count only,
        // so the caller can say so without learning which projects exist (PR 5C).
        const notLinkedCount = this.notLinkedCount(projectIdsToLink, validOids, alreadyLinked);
        return { ...(await this.getTeamById(companyIdStr, teamIdStr)), notLinkedCount };
    }

    /**
     * Unlink projects from team
     */
    public static async unlinkProjects(companyIdStr: string, teamIdStr: string, projectIdsToUnlink: string[], actor: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');
        this.assertCanManageTeam(team, actor);

        const linked = new Set((team.projectIds || []).map(String));
        const asked = [...new Set((projectIdsToUnlink || []).map(String))].filter((id) => linked.has(id));
        const removeSet = await this.filterUnlinkable(companyIdStr, asked, actor);
        team.projectIds = (team.projectIds || []).filter((id) => !removeSet.has(id.toString()));
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        // A count only, like notLinkedCount: which projects stayed is not revealed.
        return { ...(await this.getTeamById(companyIdStr, teamIdStr)), notUnlinkedCount: asked.length - removeSet.size };
    }

    /**
     * Transfer team leadership / ownership (admins only — enforced by the route).
     */
    public static async transferTeamLead(companyIdStr: string, teamIdStr: string, newLeadIdStr: string, actorIdStr: string) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');
        if (!Types.ObjectId.isValid(newLeadIdStr)) throw AppError.badRequest('Invalid newLeadId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');

        const newLead = await CompanyMember.findOne({ companyId: companyIdStr, userId: newLeadIdStr, status: 'ACTIVE' });
        if (!newLead) throw AppError.badRequest('New lead is not an active member of this organization');

        const oldLeadId = team.leadId ? team.leadId.toString() : null;
        team.leadId = toOid(newLeadIdStr);
        await team.save();

        await ManagerAssignmentAudit.create({
            companyId: toOid(companyIdStr),
            managerId: toOid(newLeadIdStr),
            action: ManagerAuditAction.TEAM_TRANSFERRED,
            previousState: { teamId: teamIdStr, leadId: oldLeadId },
            newState: { teamId: teamIdStr, leadId: newLeadIdStr },
            actorId: toOid(actorIdStr),
            reason: 'Team lead transferred by administrator',
            affectedResources: { teamIds: [teamIdStr] },
        });

        await this.invalidateTeamScopes(companyIdStr, [team], oldLeadId ? [oldLeadId] : []);
        await syncPositions(companyIdStr, [team._id], actorIdStr);
        if (oldLeadId) {
            await FeatureRevocationService.revokeManagerAccess(
                companyIdStr,
                oldLeadId,
                'REVOKE_TEAM',
                teamIdStr,
                undefined,
                'Team leadership transferred'
            );
        }

        return this.getTeamById(companyIdStr, teamIdStr);
    }

    /**
     * Transfer members from one team to another. Non-admins must manage both teams.
     */
    public static async transferMembers(
        companyIdStr: string,
        fromTeamIdStr: string,
        toTeamIdStr: string,
        memberIdsToTransfer: string[],
        actor: TeamActor
    ) {
        if (!Types.ObjectId.isValid(fromTeamIdStr) || !Types.ObjectId.isValid(toTeamIdStr)) {
            throw AppError.badRequest('Invalid team IDs');
        }
        if (fromTeamIdStr === toTeamIdStr) {
            throw AppError.badRequest('Source and destination teams must be different');
        }
        if (!Array.isArray(memberIdsToTransfer) || memberIdsToTransfer.length === 0) {
            throw AppError.badRequest('No members specified for transfer');
        }

        const [fromTeam, toTeam] = await Promise.all([
            Team.findOne({ _id: fromTeamIdStr, companyId: companyIdStr }),
            Team.findOne({ _id: toTeamIdStr, companyId: companyIdStr }),
        ]);

        if (!fromTeam) throw AppError.notFound('Source team not found');
        if (!toTeam) throw AppError.notFound('Destination team not found');
        this.assertCanManageTeam(fromTeam, actor);
        this.assertCanManageTeam(toTeam, actor);

        // Only people who are actually in the source team can be moved.
        const inSource = new Set((fromTeam.memberIds || []).map(String));
        const transferOids = uniqueOids(
            memberIdsToTransfer.filter((id) => Types.ObjectId.isValid(id) && inSource.has(String(id))).map(toOid)
        );
        const transferSet = new Set(transferOids.map(String));

        fromTeam.memberIds = (fromTeam.memberIds || []).filter((id) => !transferSet.has(id.toString()));
        await fromTeam.save();

        toTeam.memberIds = uniqueOids([...(toTeam.memberIds || []), ...transferOids]);
        await toTeam.save();

        await this.invalidateTeamScopes(companyIdStr, [fromTeam, toTeam]);
        await syncPositions(companyIdStr, [fromTeam._id, toTeam._id], actor.userId);

        return {
            sourceTeam: await this.getTeamById(companyIdStr, fromTeamIdStr),
            destinationTeam: await this.getTeamById(companyIdStr, toTeamIdStr),
            transferredCount: transferOids.length,
        };
    }

    /**
     * Team performance: task totals for the team's members and linked projects.
     * Uses the same definitions as the rest of the app:
     *  - completed : completion date set, or a "done"-type status (Completed, Done, Closed, Resolved, …)
     *  - overdue   : open task whose due date (dueDate, else deliveryDate) has passed
     */
    public static async getTeamPerformance(companyIdStr: string, teamIdStr: string, actor?: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr })
            .select('name leadId managerIds memberIds projectIds')
            .lean();

        if (!team) throw AppError.notFound('Team not found');
        if (actor) this.assertCanManageTeam(team, actor);

        const memberOids = (team.memberIds || []) as Types.ObjectId[];
        const projectOids = (team.projectIds || []) as Types.ObjectId[];

        const tasks = await Task.find({
            companyId: toOid(companyIdStr),
            isArchived: { $ne: true },
            $or: [
                { assignedToId: { $in: memberOids } },
                { projectId: { $in: projectOids } },
            ],
        })
            .populate('statusId', 'name')
            .select('statusId dueDate deliveryDate completedDate')
            .lean();

        const totalTasks = tasks.length;
        const now = new Date();
        let completedTasks = 0;
        let pendingTasks = 0;
        let inProgressTasks = 0;
        let overdueTasks = 0;

        for (const task of tasks as any[]) {
            const statusDoc = task.statusId;
            const statusName = String((statusDoc && typeof statusDoc === 'object' ? statusDoc.name : statusDoc) || '');
            const statusNorm = statusName.toUpperCase().replace(/[\s_]+/g, '_');
            const isCancelled = CANCELLED_STATUS_NAME.test(statusName);
            const isCompleted = !isCancelled && (!!task.completedDate || COMPLETED_STATUS_NAME.test(statusName));
            const dueRaw = task.dueDate || task.deliveryDate;
            const due = dueRaw ? new Date(dueRaw) : null;

            if (isCompleted) {
                completedTasks++;
                continue;
            }
            if (IN_PROGRESS_STATUS.test(statusNorm)) {
                inProgressTasks++;
            } else {
                pendingTasks++;
            }
            if (!isCancelled && due && due < now) {
                overdueTasks++;
            }
        }

        const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

        return {
            teamId: team._id,
            teamName: team.name,
            membersCount: memberOids.length,
            projectsCount: projectOids.length,
            metrics: {
                totalTasks,
                completedTasks,
                pendingTasks,
                inProgressTasks,
                overdueTasks,
                completionRate,
            },
        };
    }
}
export default TeamService;
