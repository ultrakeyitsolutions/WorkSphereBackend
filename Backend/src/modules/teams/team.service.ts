import { buildSearchRegex } from '../../utils/regex';
import { Types } from 'mongoose';
import { Team } from './team.model';
import { CreateTeamDto, UpdateTeamDto, ITeamDocument } from './team.types';
import { AppError } from '../../utils/AppError';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Project } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { Task, COMPLETED_STATUS_NAME, CANCELLED_STATUS_NAME } from '../tasks/task.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { FeatureRevocationService } from '../companyadmin/settings/feature-revocation.service';
import { ManagerAssignmentAudit } from '../manager/models/manager-audit.model';
import { ManagerAuditAction } from '../manager/constants/manager.constants';

/** Who is calling. Every team operation is authorised against it. */
export interface TeamActor {
    userId: string;
    role?: string;
}

const ADMIN_ROLES = ['COMPANY_ADMIN', 'SUPER_ADMIN', 'ADMIN'];
const IN_PROGRESS_STATUS = /^(IN_PROGRESS|WORKING|ACTIVE)$/;

const toOid = (id: unknown) => new Types.ObjectId(String(id));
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

    /** Keeps only this company's projects; non-admins may only link projects they can access. */
    private static async filterCompanyProjects(companyId: string, ids: unknown[] | undefined, actor: TeamActor): Promise<Types.ObjectId[]> {
        const valid = uniqueOids((ids || []).filter((id) => Types.ObjectId.isValid(String(id))).map(toOid));
        if (valid.length === 0) return [];
        const projects = await Project.find({ companyId: toOid(companyId), _id: { $in: valid }, deletedAt: null }).select('_id').lean();
        let allowed = projects.map((p) => p._id as Types.ObjectId);
        if (!this.isAdmin(actor)) {
            const checks = await Promise.all(allowed.map((pId) => ProjectService.canAccessProject(companyId, actor.userId, pId)));
            allowed = allowed.filter((_, i) => checks[i]);
        }
        return allowed;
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
    private static async invalidateTeamScopes(companyId: string, teams: any[], extraUserIds: string[] = []) {
        const ids = new Set<string>(extraUserIds.filter(Boolean));
        for (const t of teams) {
            if (!t) continue;
            if (t.leadId) ids.add(String(t.leadId));
            (t.managerIds || []).forEach((m: any) => ids.add(String(m)));
        }
        await Promise.all([...ids].map((id) => TeamAccessService.invalidateScopeCache(companyId, id).catch(() => {})));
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

        return {
            teams: teams.map((t: any) => ({
                id: t._id,
                name: t.name,
                code: t.code,
                description: t.description,
                department: t.departmentId ? { id: t.departmentId._id, name: t.departmentId.name } : null,
                departmentName: t.departmentName,
                lead: t.leadId ? { id: t.leadId._id, name: t.leadId.name, email: t.leadId.email, avatar: t.leadId.avatar } : null,
                managers: (t.managerIds && t.managerIds.length > 0 ? t.managerIds : (t.leadId ? [t.leadId] : [])).map((m: any) => ({
                    id: m._id,
                    name: m.name,
                    email: m.email,
                    avatar: m.avatar,
                    status: m.status,
                })),
                membersCount: (t.memberIds || []).length,
                members: (t.memberIds || []).map((m: any) => ({
                    id: m._id,
                    name: m.name,
                    email: m.email,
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
            })),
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

        return {
            id: team._id,
            name: team.name,
            code: team.code,
            description: team.description,
            department: team.departmentId ? { id: (team.departmentId as any)._id, name: (team.departmentId as any).name } : null,
            departmentName: team.departmentName,
            lead: team.leadId ? {
                id: (team.leadId as any)._id,
                name: (team.leadId as any).name,
                email: (team.leadId as any).email,
                avatar: (team.leadId as any).avatar,
                status: (team.leadId as any).status,
            } : null,
            managers: ((team.managerIds && team.managerIds.length > 0 ? team.managerIds : (team.leadId ? [team.leadId] : [])) as any[]).map((m: any) => ({
                id: m._id,
                name: m.name,
                email: m.email,
                avatar: m.avatar,
                status: m.status,
            })),
            members: (team.memberIds || []).map((m: any) => ({
                id: m._id,
                name: m.name,
                email: m.email,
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

        if (Array.isArray(data.projectIds)) {
            team.projectIds = await this.filterCompanyProjects(companyIdStr, data.projectIds, actor);
        }

        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team], [...oldManagerIds, ...(oldLeadId ? [oldLeadId] : [])]);

        return this.getTeamById(companyIdStr, teamIdStr);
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

        const validOids = await this.filterCompanyProjects(companyIdStr, projectIdsToLink, actor);
        team.projectIds = uniqueOids([...(team.projectIds || []), ...validOids]);
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        return this.getTeamById(companyIdStr, teamIdStr);
    }

    /**
     * Unlink projects from team
     */
    public static async unlinkProjects(companyIdStr: string, teamIdStr: string, projectIdsToUnlink: string[], actor: TeamActor) {
        if (!Types.ObjectId.isValid(teamIdStr)) throw AppError.badRequest('Invalid teamId');

        const team = await Team.findOne({ _id: teamIdStr, companyId: companyIdStr });
        if (!team) throw AppError.notFound('Team not found');
        this.assertCanManageTeam(team, actor);

        const removeSet = new Set((projectIdsToUnlink || []).map(String));
        team.projectIds = (team.projectIds || []).filter((id) => !removeSet.has(id.toString()));
        await team.save();

        await this.invalidateTeamScopes(companyIdStr, [team]);
        return this.getTeamById(companyIdStr, teamIdStr);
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
