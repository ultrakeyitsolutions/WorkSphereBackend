import { buildSearchRegex } from '../../../utils/regex';
import mongoose, { Types } from 'mongoose';
import { Project, ProjectSettings, ProjectInCharge, ProjectTeamMember, ProjectClient } from './project.model';
import { ProjectStatus } from './project.types';
import { User } from '../../users/user.model';
import { Company } from '../../super-admin/companies/company.model';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { CompanyActorService } from '../../access-control/actor.service';
import { applyRule, getRuleMode } from '../../access-control/access-rules';
import { UserService } from '../../users/user.service';
import { TeamAccessService } from '../../manager/services/team-access.service';
import { ProjectAccessService } from '../../access-control/project-access.service';
import { NotificationEventBus } from '../../notifications/notification.event-bus';
import { CreateProjectBody } from './project.validator';
import { AppError } from '../../../utils/AppError';
import { Task } from '../../tasks/task.model';
import { DeletionLogService, isCompanyAdminRole, requireDeleteReason } from '../../deletion-log/deletion-log.service';
import { SubscriptionQuotaService } from '../../../services/subscription-quota.service';

// ─── Types ────────────────────────────────────────────────────────────────────

interface UserSummary {
    id: string;
    name: string;
}

interface ExtendedUserSummary extends UserSummary {
    email?: string;
    role?: string;
    status?: string;
}

export interface MemberDetailSummary {
    id: string;
    name: string;
    email?: string;
    role?: string;
    status?: string;
    addedBy: UserSummary | null;
    addedAt: Date;
    canCreateTasks?: boolean;
}

interface ProjectSettingsOutput {
    allowTeamMembersToCreateTasks: boolean;
    showTaskItemNumber: boolean;
    allowExplanation: boolean;
    deliveryDateMandatory: boolean;
    isConfidential: boolean;
    isVisibleToAll: boolean;
    enableTemplateHierarchy: boolean;
}

export interface CreateProjectResponse {
    id: string;
    name: string;
    description: string | null;
    type: string;
    priority: string;
    status: string;
    isPinned: boolean;
    startDate: string;
    endDate: string;
    createdBy: UserSummary;
    projectManager: MemberDetailSummary | null;
    teamMembers: MemberDetailSummary[];
    clients: MemberDetailSummary[];
    settings: ProjectSettingsOutput;
    stats: {
        teamMembers: number;
        clients: number;
        tasks: number;
        modules: number;
        documents: number;
    };
    canEdit: boolean;
    isEdit: boolean;
    /** Same rule the DELETE endpoint applies. */
    canDelete: boolean;
    /** May change settings, people and team links (rule project-write; equals canEdit otherwise). */
    canManage: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export interface ListProjectItem {
    id: string;
    name: string;
    status: string;
    priority: string;
    isPinned: boolean;
    startDate: string;
    endDate: string;
    projectManager: UserSummary | null;
    stats: {
        teamMembers: number;
        tasks: number;
    };
    canEdit: boolean;
    isEdit: boolean;
    /** Creator or company admin — same rule the DELETE endpoint enforces. */
    canDelete: boolean;
    /** May change settings, people and team links (rule project-write; equals canEdit otherwise). */
    canManage: boolean;
    createdById: string | null;
    createdAt: Date;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * De-duplicate an array of string IDs.
 */
function deduplicateIds(ids: string[]): string[] {
    return [...new Set(ids)];
}

/**
 * Validate a batch of user IDs against a company, ensuring:
 *  - All IDs exist
 *  - All belong to the given company
 *  - All are active and not deactivated
 *
 * Returns a Map of id → {id, name} for easy lookup.
 * Throws a descriptive error if any ID fails validation.
 */
async function validateCompanyUsers(
    userIds: string[],
    companyId: string,
    label: string
): Promise<Map<string, ExtendedUserSummary>> {
    if (userIds.length === 0) return new Map();

    const objectIds = userIds.map((id) => {
        if (!Types.ObjectId.isValid(id)) {
            throw AppError.unprocessable(`Invalid ${label} ID: ${id}`);
        }
        return new Types.ObjectId(id);
    });

    const users = await User.find({
        _id: { $in: objectIds },
        companyId: new Types.ObjectId(companyId),
        isActive: true,
        status: { $ne: 'DEACTIVATED' },
    })
    .select('_id name companyId isActive status email role')
    .populate<{ role: { name: string } }>('role', 'name')
    .lean();

    // Check all IDs were found — produce targeted error messages
    const foundIds = new Set(users.map((u) => String(u._id)));
    for (const id of userIds) {
        if (!foundIds.has(id)) {
            const rawUser = await User.findById(id).lean();
            if (!rawUser) {
                throw AppError.notFound(`${label} not found: ${id}`);
            }
            if (String(rawUser.companyId) !== companyId) {
                throw AppError.unprocessable(`${label} ${id} does not belong to your company`);
            }
            if (!rawUser.isActive || (rawUser as any).status === 'DEACTIVATED') {
                throw AppError.unprocessable(`${label} ${id} is not active`);
            }
            throw AppError.unprocessable(`${label} ${id} is not eligible`);
        }
    }

    const map = new Map<string, ExtendedUserSummary>();
    for (const u of users) {
        map.set(String(u._id), { 
            id: String(u._id), 
            name: u.name,
            email: u.email,
            status: u.status,
            role: (u.role as any)?.name
        });
    }
    return map;
}

// ─── ProjectService ───────────────────────────────────────────────────────────

export class ProjectService {
    // ─── Access Control Helpers ───────────────────────────────────────────────────

    /**
     * Determines which project IDs a user can access.
     * Returns `null` for company admins (they see every project).
     * Everyone else sees only the projects they were added to: as creator, project
     * manager, team member or client, or through a team linked to the project.
     * The PROJECT_READ permission only opens the Projects module; it never widens
     * which projects a member can see.
     */
    static async getAccessibleProjectIds(companyId: string, userId: string): Promise<Types.ObjectId[] | null> {
        if (await this.isCompanyAdminUser(userId, companyId)) return null;

        const uId = new Types.ObjectId(userId);
        const companyOid = new Types.ObjectId(companyId);

        const { Team } = await import('../../teams/team.model.js');
        const [direct, confidential, visibleToAll, userTeams] = await Promise.all([
            this.getDirectProjectIds(companyId, uId),
            this.getConfidentialProjectIds(companyId),
            this.getVisibleToAllProjectIds(companyId),
            Team.find({
                companyId: companyOid,
                $or: [{ memberIds: uId }, { leadId: uId }, { managerIds: uId }],
                isArchived: false,
            }).select('projectIds').lean(),
        ]);

        // A team link or "visible to all" never opens a confidential project; only direct membership does.
        const projectIds = new Set<string>(direct);
        visibleToAll.forEach((id) => {
            if (!confidential.has(id)) projectIds.add(id);
        });
        userTeams.forEach((t: any) => {
            (t.projectIds || []).forEach((pId: any) => {
                const id = String(pId);
                if (!confidential.has(id)) projectIds.add(id);
            });
        });

        return Array.from(projectIds).map(id => new Types.ObjectId(id));
    }

    /**
     * Reusable helper to check if a user can access a specific project.
     * Checks only this one project (cheaper than building the full accessible list).
     */
    static async canAccessProject(companyId: string, userId: string, projectId: string | Types.ObjectId): Promise<boolean> {
        if (!Types.ObjectId.isValid(String(projectId)) || !Types.ObjectId.isValid(userId)) return false;
        if (await this.isCompanyAdminUser(userId, companyId)) {
            // Admins skip the membership checks, not the company boundary (rule: company-role).
            const mode = getRuleMode('company-role');
            // Super Admins are not bound to one company.
            if (mode === 'off' || !Types.ObjectId.isValid(companyId)) return true;
            let inCompany: boolean;
            try {
                inCompany = !!(await Project.findOne({ _id: projectId, companyId }).select('_id').lean())
                    || (await UserService.findById(userId) as any)?.role?.name === 'SUPER_ADMIN';
            } catch (error) {
                if (mode === 'enforce') throw error;
                return true; // shadow: a failed lookup never affects the request
            }
            return applyRule('company-role', inCompany, {
                reason: 'PROJECT_IN_OTHER_COMPANY', userId, companyId, resourceType: 'PROJECT', resourceId: projectId,
            });
        }

        const pId = new Types.ObjectId(String(projectId));
        const uId = new Types.ObjectId(userId);
        const companyOid = new Types.ObjectId(companyId);

        const project = await Project.findOne({ _id: pId, companyId: companyOid }).select('_id createdById').lean();
        if (!project) return false;

        // Direct members always have access (confidential or not).
        if (String(project.createdById) === userId) return true;
        const [inCharge, member, client] = await Promise.all([
            ProjectInCharge.exists({ projectId: pId, userId: uId }),
            ProjectTeamMember.exists({ projectId: pId, userId: uId }),
            ProjectClient.exists({ projectId: pId, userId: uId }),
        ]);
        if (inCharge || member || client) return true;

        // Confidential projects are closed to everyone else.
        const settings = await ProjectSettings.findOne({ projectId: pId }).select('isConfidential isVisibleToAll').lean();
        if (settings?.isConfidential) return false;

        // "Visible to all": every member of the company can open it.
        if (settings?.isVisibleToAll) return true;

        const { Team } = await import('../../teams/team.model.js');
        return !!(await Team.exists({
            companyId: companyOid,
            projectIds: pId,
            isArchived: false,
            $or: [{ memberIds: uId }, { leadId: uId }, { managerIds: uId }],
        }));
    }

    /** True for COMPANY_ADMIN / ADMIN / SUPER_ADMIN users, in the given company. */
    static async isCompanyAdminUser(userId: string, companyId?: string): Promise<boolean> {
        const account: any = await UserService.findById(userId);
        if (!account) return false;
        const user: any = await CompanyActorService.permissionSubject(account, companyId);
        if (!user) return false;
        const role = user.role as any;
        return this.isAdminRole(typeof role === 'string' ? role : role?.name);
    }

    /** Projects the user created, manages, works on, or is a client of. */
    private static async getDirectProjectIds(companyId: string, uId: Types.ObjectId): Promise<Set<string>> {
        const [created, managed, team, clients] = await Promise.all([
            Project.find({ companyId, createdById: uId }).select('_id').lean(),
            ProjectInCharge.find({ userId: uId }).select('projectId').lean(),
            ProjectTeamMember.find({ userId: uId }).select('projectId').lean(),
            ProjectClient.find({ userId: uId }).select('projectId').lean(),
        ]);
        const ids = new Set<string>();
        created.forEach(p => ids.add(String(p._id)));
        managed.forEach(p => ids.add(String(p.projectId)));
        team.forEach(p => ids.add(String(p.projectId)));
        clients.forEach(p => ids.add(String(p.projectId)));
        return ids;
    }

    /** Ids of this company's projects marked "Visible to all". */
    private static async getVisibleToAllProjectIds(companyId: string): Promise<Set<string>> {
        const flagged = await ProjectSettings.find({ isVisibleToAll: true }).select('projectId').lean();
        if (flagged.length === 0) return new Set();
        const inCompany = await Project.find({
            companyId: new Types.ObjectId(companyId),
            _id: { $in: flagged.map((s: any) => s.projectId) },
        }).select('_id').lean();
        return new Set(inCompany.map((p) => String(p._id)));
    }

    /** Ids of this company's projects marked "Confidential". */
    private static async getConfidentialProjectIds(companyId: string): Promise<Set<string>> {
        const flagged = await ProjectSettings.find({ isConfidential: true }).select('projectId').lean();
        if (flagged.length === 0) return new Set();
        const inCompany = await Project.find({
            companyId: new Types.ObjectId(companyId),
            _id: { $in: flagged.map((s: any) => s.projectId) },
        }).select('_id').lean();
        return new Set(inCompany.map((p) => String(p._id)));
    }

    /**
     * Check if a role string represents an administrative user.
     */
    static isAdminRole(role?: string): boolean {
        const r = (role || '').toUpperCase();
        return r === 'COMPANY_ADMIN' || r === 'SUPER_ADMIN' || r === 'ADMIN';
    }

    /**
     * Determines if a user has permission to edit project details.
     * Currently restricted to Company Admin / Super Admin (and users with PROJECT_UPDATE).
     * Designed to be easily extended for Project Managers or other delegated roles in the future.
     */
    static async canUserEditProject(
        companyId: string,
        userId: string,
        projectId: string | Types.ObjectId,
        userRole?: string
    ): Promise<boolean> {
        // 1. Company Admin, Super Admin, and Admin can always edit
        if (this.isAdminRole(userRole)) {
            return true;
        }

        // 2. Explicit permission check (e.g. PROJECT_UPDATE granted to user or custom role)
        const hasUpdatePerm = await UserService.hasPermission(userId, 'PROJECT_UPDATE', companyId);
        if (hasUpdatePerm) {
            return true;
        }

        // 3. Future extension: If allowed in company policy, Project Manager or Creator can edit:
        // const isManager = await ProjectInCharge.exists({
        //     projectId: new Types.ObjectId(projectId),
        //     userId: new Types.ObjectId(userId)
        // });
        // if (isManager) return true;

        return false;
    }
    /**
     * Create a new project atomically inside a transaction.
     * All sub-operations (settings, in-charge, team members, clients)
     * are rolled back if any step fails.
     */
    static async createProject(
        input: CreateProjectBody,
        currentUserId: string,
        companyId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<CreateProjectResponse> {

        // ── 1. Validate company ───────────────────────────────────────────────
        const company = await Company.findById(companyId).lean();
        if (!company) throw AppError.notFound('Company not found');
        if (!company.isActive || company.status !== 'ACTIVE') {
            throw AppError.unprocessable('Your company account is not active');
        }

        // Clients create projects only when granted explicitly (rule: project-write).
        await ProjectAccessService.check(
            { userId: currentUserId, companyId, role: actorRole }, null, 'CREATE', true, 'You do not have permission to create projects'
        );

        // ── 1b. Enforce Subscription Project Quota ────────────────────────────
        const quotaReservation = await SubscriptionQuotaService.reserveQuota(companyId, 'projects', 1);

        try {
            // ── 2. Check name uniqueness within company ───────────────────────────
            const existingProject = await Project.findOne({
                companyId: new Types.ObjectId(companyId),
                name: { $regex: `^${input.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
                isActive: true,
            });
            if (existingProject) {
                throw AppError.conflict(`A project named "${input.name.trim()}" already exists in your company`);
            }

        // ── 3. De-duplicate input arrays ──────────────────────────────────────
        const uniqueTeamMemberIds = deduplicateIds(input.teamMemberIds ?? []);
        const uniqueClientIds = deduplicateIds(input.clientIds ?? []);

        // ── 4. Validate project manager ───────────────────────────────────────
        const managerMap = await validateCompanyUsers(
            [input.projectManagerId],
            companyId,
            'Project manager'
        );
        const projectManager = managerMap.get(input.projectManagerId)!;

        // ── 5. Validate team members (batch) ──────────────────────────────────
        // Remove manager from team members to avoid duplicate relationship
        const filteredTeamMemberIds = uniqueTeamMemberIds.filter(
            (id) => id !== input.projectManagerId
        );
        const teamMemberMap = await validateCompanyUsers(
            filteredTeamMemberIds,
            companyId,
            'Team member'
        );

        // ── 6. Validate clients (batch) ───────────────────────────────────────
        const clientMap = await validateCompanyUsers(
            uniqueClientIds,
            companyId,
            'Client'
        );

        // ── 7. Validate creator ───────────────────────────────────────────────
        const creatorDoc = await User.findOne({
            _id: new Types.ObjectId(currentUserId),
            isActive: true,
        }).select('_id name').lean();
        if (!creatorDoc) throw AppError.unauthorized('Authenticated user not found or inactive');

        // ── 8. Normalise settings input ───────────────────────────────────────
        const settingsInput: Record<string, boolean | undefined> = input.settings ?? {};

        // ── 9. Transaction ────────────────────────────────────────────────────
        const session = await mongoose.startSession();
        session.startTransaction();

        let projectId: Types.ObjectId;
        let projectName: string;
        let projectDescription: string | null;
        let projectType: string;
        let projectPriority: string;
        let projectStatus: string;
        let projectStartDate: Date;
        let projectEndDate: Date;
        let projectCreatedAt: Date;
        let projectUpdatedAt: Date;
        let projectIsPinned: boolean = false;

        try {
            const now = new Date();

            // Insert Project document using session
            const projectDoc = new Project({
                companyId: new Types.ObjectId(companyId),
                name: input.name.trim(),
                description: input.description?.trim() ?? null,
                type: input.type,
                priority: input.priority,
                isPinned: false,
                status: ProjectStatus.ACTIVE,
                startDate: new Date(input.startDate),
                endDate: new Date(input.endDate),
                createdById: new Types.ObjectId(currentUserId),
                isActive: true,
                isArchived: false,
            });
            await projectDoc.save({ session });

            projectId = projectDoc._id as Types.ObjectId;
            projectName = projectDoc.name;
            projectDescription = (projectDoc as any).description ?? null;
            projectType = projectDoc.type;
            projectPriority = projectDoc.priority;
            projectStatus = projectDoc.status;
            projectIsPinned = (projectDoc as any).isPinned ?? false;
            projectStartDate = projectDoc.startDate;
            projectEndDate = projectDoc.endDate;
            projectCreatedAt = (projectDoc as any).createdAt ?? now;
            projectUpdatedAt = (projectDoc as any).updatedAt ?? now;

            // Create Project Settings
            const settingsDoc = new ProjectSettings({
                projectId,
                allowTeamMembersToCreateTasks: settingsInput['allowTeamMembersToCreateTasks'] ?? true,
                showTaskItemNumber: settingsInput['showTaskItemNumber'] ?? true,
                allowExplanation: settingsInput['allowExplanation'] ?? true,
                deliveryDateMandatory: settingsInput['deliveryDateMandatory'] ?? false,
                isConfidential: settingsInput['isConfidential'] ?? false,
                isVisibleToAll: settingsInput['isVisibleToAll'] ?? false,
                enableTemplateHierarchy: settingsInput['enableTemplateHierarchy'] ?? false,
            });
            await settingsDoc.save({ session });

            // Create Project In-Charge (manager)
            const inChargeDoc = new ProjectInCharge({
                projectId,
                userId: new Types.ObjectId(input.projectManagerId),
                addedById: new Types.ObjectId(currentUserId),
                addedAt: now,
            });
            await inChargeDoc.save({ session });

            // Create Team Member relationships
            for (const memberId of filteredTeamMemberIds) {
                const teamMemberDoc = new ProjectTeamMember({
                    projectId,
                    userId: new Types.ObjectId(memberId),
                    addedById: new Types.ObjectId(currentUserId),
                    canCreateTasks: settingsInput['allowTeamMembersToCreateTasks'] ?? true,
                    addedAt: now,
                });
                await teamMemberDoc.save({ session });
            }

            // Create Client relationships
            for (const clientId of uniqueClientIds) {
                const clientDoc = new ProjectClient({
                    projectId,
                    userId: new Types.ObjectId(clientId),
                    addedById: new Types.ObjectId(currentUserId),
                    addedAt: now,
                });
                await clientDoc.save({ session });
            }

            await session.commitTransaction();

        } catch (err) {
            await session.abortTransaction();
            throw err;
        } finally {
            session.endSession();
        }

        // The new project manager must see this project in their manager dashboard right away.
        await TeamAccessService.invalidateScopeCache(companyId, input.projectManagerId).catch(() => {});

        // ── 10. Fire audit event (fire-and-forget, outside transaction) ───────
        AuditLogService.log({
            action: AuditAction.PROJECT_CREATED,
            actorId: currentUserId,
            actorEmail,
            actorRole,
            companyId,
            metadata: {
                projectId: String(projectId),
                projectName,
            },
            description: `Project "${projectName}" created`,
            success: true,
        });

        // ── 10b. Publish Notification Events (respects In-App, Push & Email preferences) ──
        NotificationEventBus.getInstance().publish({
            companyId: String(companyId),
            type: 'PROJECT_CREATED',
            actorId: String(currentUserId),
            entityId: String(projectId),
            entityType: 'PROJECT',
            projectId: String(projectId),
            actionUrl: `/projects/${projectId}`,
            metadata: {
                projectName,
                actorName: creatorDoc.name,
            },
        });

        const assignedMemberIds = [...filteredTeamMemberIds];
        if (input.projectManagerId && !assignedMemberIds.includes(input.projectManagerId)) {
            assignedMemberIds.push(input.projectManagerId);
        }
        for (const memberId of assignedMemberIds) {
            if (memberId !== String(currentUserId)) {
                NotificationEventBus.getInstance().publish({
                    companyId: String(companyId),
                    type: 'PROJECT_MEMBER_ADDED',
                    actorId: String(currentUserId),
                    recipientIds: [memberId],
                    entityId: String(projectId),
                    entityType: 'PROJECT',
                    projectId: String(projectId),
                    actionUrl: `/projects/${projectId}`,
                    metadata: {
                        projectName,
                        actorName: creatorDoc.name,
                    },
                });
            }
        }

        // ── 11. Build response ────────────────────────────────────────────────
        const teamMembersRaw = filteredTeamMemberIds.map((id) => teamMemberMap.get(id)!);
        const clientsRaw = uniqueClientIds.map((id) => clientMap.get(id)!);
        const settings: ProjectSettingsOutput = {
            allowTeamMembersToCreateTasks: (settingsInput['allowTeamMembersToCreateTasks'] as boolean) ?? true,
            showTaskItemNumber: (settingsInput['showTaskItemNumber'] as boolean) ?? true,
            allowExplanation: (settingsInput['allowExplanation'] as boolean) ?? true,
            deliveryDateMandatory: (settingsInput['deliveryDateMandatory'] as boolean) ?? false,
            isConfidential: (settingsInput['isConfidential'] as boolean) ?? false,
            isVisibleToAll: (settingsInput['isVisibleToAll'] as boolean) ?? false,
            enableTemplateHierarchy: (settingsInput['enableTemplateHierarchy'] as boolean) ?? false,
        };

        const creatorSummary = { id: String(creatorDoc._id), name: creatorDoc.name };

        const projectManagerDetailed: MemberDetailSummary = {
            ...projectManager,
            addedBy: creatorSummary,
            addedAt: projectCreatedAt,
        };

        const teamMembersDetailed: MemberDetailSummary[] = teamMembersRaw.map(tm => ({
            ...tm,
            addedBy: creatorSummary,
            addedAt: projectCreatedAt,
            canCreateTasks: settings.allowTeamMembersToCreateTasks,
        }));

        const clientsDetailed: MemberDetailSummary[] = clientsRaw.map(c => ({
            ...c,
            addedBy: creatorSummary,
            addedAt: projectCreatedAt,
        }));

        await quotaReservation.commit();

        return {
            id: String(projectId),
            name: projectName,
            description: projectDescription,
            type: projectType,
            priority: projectPriority,
            status: projectStatus,
            isPinned: projectIsPinned,
            startDate: projectStartDate.toISOString().split('T')[0],
            endDate: projectEndDate.toISOString().split('T')[0],
            createdBy: creatorSummary,
            projectManager: projectManagerDetailed,
            teamMembers: teamMembersDetailed,
            clients: clientsDetailed,
            settings,
            stats: {
                teamMembers: teamMembersRaw.length,
                clients: clientsRaw.length,
                tasks: 0,
                modules: 0,
                documents: 0,
            },
            canEdit: true,
            isEdit: true,
            canDelete: true,
            canManage: true,
            createdAt: projectCreatedAt,
            updatedAt: projectUpdatedAt,
        };
        } catch (err) {
            await quotaReservation.release();
            throw err;
        }
    }

    /**
     * Get paginated list of projects for a company.
     * Lightweight response — no heavy nested data.
     */
    static async listProjects(
        companyId: string,
        userId: string,
        query: {
            page?: number;
            limit?: number;
            status?: string;
            priority?: string;
            search?: string;
            isPinned?: boolean | string;
        },
        userRole?: string
    ): Promise<{ data: ListProjectItem[]; pagination: object }> {
        const page = Math.max(1, query.page ?? 1);
        const limit = Math.min(100, Math.max(1, query.limit ?? 20));
        const skip = (page - 1) * limit;

        const filter: Record<string, any> = {
            companyId: new Types.ObjectId(companyId),
            deletedAt: null,
        };
        
        // Enforce project visibility access control
        const accessibleIds = await this.getAccessibleProjectIds(companyId, userId);
        if (accessibleIds !== null) {
            if (accessibleIds.length === 0) {
                // User is not assigned to any projects and lacks PROJECT_READ
                return {
                    data: [],
                    pagination: { page, limit, total: 0, totalPages: 0 }
                };
            }
            filter['_id'] = { $in: accessibleIds };
        }

        if (query.status) filter['status'] = query.status;
        if (query.priority) filter['priority'] = query.priority;
        if (query.isPinned !== undefined) {
            filter['isPinned'] = query.isPinned === true || query.isPinned === 'true';
        }
        if (query.search) {
            filter['name'] = buildSearchRegex(query.search);
        }

        const [projects, total] = await Promise.all([
            Project.find(filter)
                .sort({ isPinned: -1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .select('_id name status priority isPinned startDate endDate createdAt createdById')
                .lean(),
            Project.countDocuments(filter),
        ]);

        // Fetch project managers for listed projects
        const projectIds = projects.map((p) => p._id as Types.ObjectId);
        const managers = await ProjectInCharge.find({
            projectId: { $in: projectIds },
        })
            .populate<{ userId: { _id: Types.ObjectId; name: string } }>('userId', 'name')
            .lean();

        const managerByProjectId = new Map<string, UserSummary>();
        for (const mgr of managers) {
            const user = mgr.userId as any;
            if (user?._id) {
                managerByProjectId.set(String(mgr.projectId), {
                    id: String(user._id),
                    name: user.name,
                });
            }
        }

        // Fetch team member counts
        const memberCounts = await ProjectTeamMember.aggregate([
            { $match: { projectId: { $in: projectIds } } },
            { $group: { _id: '$projectId', count: { $sum: 1 } } },
        ]);
        const memberCountMap = new Map<string, number>();
        for (const mc of memberCounts) {
            memberCountMap.set(String(mc._id), mc.count);
        }

        // Real task counts (this used to be hard-coded to 0). Deleted tasks are
        // excluded automatically by the soft-delete plugin.
        const taskCounts = await Task.aggregate([
            { $match: { companyId: new Types.ObjectId(companyId), projectId: { $in: projects.map((p) => p._id) }, isArchived: { $ne: true } } },
            { $group: { _id: '$projectId', count: { $sum: 1 } } },
        ]);
        const taskCountMap = new Map<string, number>(taskCounts.map((t: any) => [String(t._id), t.count]));

        const isAdmin = this.isAdminRole(userRole);
        const canDeleteAny = isCompanyAdminRole(userRole);
        // Today's edit flag does not depend on the project: read the permission once, not per row.
        const canEditToday = isAdmin || (projects.length > 0 && await this.canUserEditProject(companyId, userId, '', userRole));
        const capabilities = await ProjectAccessService.capabilitiesFor(
            { userId, companyId, role: userRole },
            projects as any[],
            (p) => ({
                canEdit: canEditToday,
                canManage: canEditToday,
                canDelete: canDeleteAny || String(p.createdById) === String(userId),
            })
        );
        const data: ListProjectItem[] = projects.map((p) => {
            const { canEdit, canDelete, canManage } = capabilities.get(String(p._id))!;
            return {
                id: String(p._id),
                name: p.name,
                status: p.status,
                priority: p.priority,
                isPinned: (p as any).isPinned ?? false,
                startDate: (p.startDate as Date).toISOString().split('T')[0],
                endDate: (p.endDate as Date).toISOString().split('T')[0],
                projectManager: managerByProjectId.get(String(p._id)) ?? null,
                stats: {
                    teamMembers: memberCountMap.get(String(p._id)) ?? 0,
                    tasks: taskCountMap.get(String(p._id)) ?? 0,
                },
                canEdit,
                isEdit: canEdit,
                canDelete,
                canManage,
                createdById: p.createdById ? String(p.createdById) : null,
                createdAt: (p as any).createdAt as Date,
            };
        });

        return {
            data,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        };
    }

    /**
     * Get full project detail.
     * Returns all relationships without sensitive user fields.
     */
    static async getProjectById(
        projectId: string,
        companyId: string,
        userId: string,
        userRole?: string
    ): Promise<CreateProjectResponse> {
        if (!Types.ObjectId.isValid(projectId)) {
            throw AppError.unprocessable('Invalid project ID');
        }

        const canAccess = await this.canAccessProject(companyId, userId, projectId);
        if (!canAccess) {
            throw AppError.forbidden('You do not have permission to access this project');
        }

        const project: any = await Project.findOne({
            _id: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
            deletedAt: null,
        })
            .populate<{ createdById: { _id: Types.ObjectId; name: string } }>('createdById', 'name')
            .lean();

        if (!project) throw AppError.notFound('Project not found');

        type PopulatedUser = { _id: Types.ObjectId; name: string; email: string; status: string; role: { _id: Types.ObjectId; name: string } };
        
        const [settings, inCharges, teamMembers, clients] = await Promise.all([
            ProjectSettings.findOne({ projectId: new Types.ObjectId(projectId) }).lean(),
            ProjectInCharge.find({ projectId: new Types.ObjectId(projectId) })
                .populate<{ userId: PopulatedUser }>({ path: 'userId', select: 'name email status role', populate: { path: 'role', select: 'name' } })
                .populate<{ addedById: { _id: Types.ObjectId; name: string } }>('addedById', 'name')
                .lean(),
            ProjectTeamMember.find({ projectId: new Types.ObjectId(projectId) })
                .populate<{ userId: PopulatedUser }>({ path: 'userId', select: 'name email status role', populate: { path: 'role', select: 'name' } })
                .populate<{ addedById: { _id: Types.ObjectId; name: string } }>('addedById', 'name')
                .lean(),
            ProjectClient.find({ projectId: new Types.ObjectId(projectId) })
                .populate<{ userId: PopulatedUser }>({ path: 'userId', select: 'name email status role', populate: { path: 'role', select: 'name' } })
                .populate<{ addedById: { _id: Types.ObjectId; name: string } }>('addedById', 'name')
                .lean(),
        ]);

        const inChargeDoc = inCharges[0];
        const managerUser = inChargeDoc?.userId as any;
        const managerAddedBy = inChargeDoc?.addedById as any;
        
        const creatorUser = project.createdById as any;
        const creatorId = String(creatorUser?._id ?? project.createdById);
        const canEditToday = await this.canUserEditProject(companyId, userId, projectId, userRole);
        const capabilities = (await ProjectAccessService.capabilitiesFor(
            { userId, companyId, role: userRole },
            [{ _id: project._id, createdById: creatorId }],
            () => ({ canEdit: canEditToday, canManage: canEditToday, canDelete: isCompanyAdminRole(userRole) || creatorId === String(userId) })
        )).get(String(project._id))!;

        return {
            id: String(project._id),
            name: project.name,
            description: project.description ?? null,
            type: project.type,
            priority: project.priority,
            status: project.status,
            isPinned: (project as any).isPinned ?? false,
            startDate: (project.startDate as Date).toISOString().split('T')[0],
            endDate: (project.endDate as Date).toISOString().split('T')[0],
            createdBy: creatorUser
                ? { id: String(creatorUser._id), name: creatorUser.name }
                : { id: String(project.createdById), name: 'Unknown' },
            projectManager: managerUser
                ? {
                      id: String(managerUser._id),
                      name: managerUser.name,
                      email: managerUser.email,
                      role: managerUser.role?.name,
                      status: managerUser.status,
                      addedBy: managerAddedBy ? { id: String(managerAddedBy._id), name: managerAddedBy.name } : null,
                      addedAt: inChargeDoc.addedAt as Date,
                  }
                : null,
            teamMembers: teamMembers.map((m) => {
                const u = m.userId as any;
                const addedBy = m.addedById as any;
                return {
                    id: String(u._id),
                    name: u.name,
                    email: u.email,
                    role: u.role?.name,
                    status: u.status,
                    addedBy: addedBy ? { id: String(addedBy._id), name: addedBy.name } : null,
                    addedAt: m.addedAt as Date,
                    canCreateTasks: m.canCreateTasks,
                };
            }),
            clients: clients.map((c) => {
                const u = c.userId as any;
                const addedBy = c.addedById as any;
                return {
                    id: String(u._id),
                    name: u.name,
                    email: u.email,
                    role: u.role?.name,
                    status: u.status,
                    addedBy: addedBy ? { id: String(addedBy._id), name: addedBy.name } : null,
                    addedAt: c.addedAt as Date,
                };
            }),
            settings: {
                allowTeamMembersToCreateTasks: settings?.allowTeamMembersToCreateTasks ?? true,
                showTaskItemNumber: settings?.showTaskItemNumber ?? true,
                allowExplanation: settings?.allowExplanation ?? true,
                deliveryDateMandatory: settings?.deliveryDateMandatory ?? false,
                isConfidential: settings?.isConfidential ?? false,
                isVisibleToAll: settings?.isVisibleToAll ?? false,
                enableTemplateHierarchy: settings?.enableTemplateHierarchy ?? false,
            },
            stats: {
                teamMembers: teamMembers.length,
                clients: clients.length,
                tasks: 0,
                modules: 0,
                documents: 0,
            },
            canEdit: capabilities.canEdit,
            isEdit: capabilities.canEdit,
            canDelete: capabilities.canDelete,
            canManage: capabilities.canManage,
            createdAt: project.createdAt as Date,
            updatedAt: project.updatedAt as Date,
        };
    }

    // ─── Shared helper: resolve & guard a project ─────────────────────────────

    private static async resolveProject(projectId: string, companyId: string) {
        if (!Types.ObjectId.isValid(projectId)) {
            throw AppError.unprocessable('Invalid project ID');
        }
        const project = await Project.findOne({
            _id: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
            deletedAt: null,
        }).lean();
        if (!project) throw AppError.notFound('Project not found');
        return project;
    }

    // ─── Update Project ───────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId
     * Update editable project fields and/or settings.
     */
    static async updateProject(
        projectId: string,
        companyId: string,
        input: import('./project.validator').UpdateProjectBody,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const canEdit = await this.canUserEditProject(companyId, actorId, projectId, actorRole);
        if (!canEdit) {
            throw AppError.forbidden('You do not have permission to edit this project');
        }

        const project = await ProjectService.resolveProject(projectId, companyId);
        // Settings (visibility, confidentiality) and people need more than editing details (rule: project-write).
        const changesPeopleOrSettings = input.settings !== undefined || input.teamMemberIds !== undefined
            || input.projectManagerId !== undefined || input.clientIds !== undefined;
        await ProjectAccessService.check(
            { userId: actorId, companyId, role: actorRole }, project, changesPeopleOrSettings ? 'MANAGE' : 'EDIT', true,
            changesPeopleOrSettings
                ? 'You do not have permission to change this project\'s settings or people'
                : 'You do not have permission to edit this project'
        );

        // Check name uniqueness if name is being changed
        if (input.name && input.name.trim().toLowerCase() !== project.name.toLowerCase()) {
            const conflict = await Project.findOne({
                companyId: new Types.ObjectId(companyId),
                name: { $regex: `^${input.name.trim()}$`, $options: 'i' },
                isActive: true,
                _id: { $ne: new Types.ObjectId(projectId) },
                deletedAt: null,
            });
            if (conflict) throw AppError.conflict(`A project named "${input.name.trim()}" already exists`);
        }

        // Build project update payload
        const projectUpdate: Record<string, any> = {};
        if (input.name) projectUpdate.name = input.name.trim();
        if (input.description !== undefined) projectUpdate.description = input.description?.trim() ?? null;
        if (input.type) projectUpdate.type = input.type;
        if (input.priority) projectUpdate.priority = input.priority;
        if (input.status) {
            projectUpdate.status = input.status;
            if (input.status === 'OnHold') {
                projectUpdate.isActive = false;
            } else if (input.status === 'Active') {
                projectUpdate.isActive = true;
                projectUpdate.isArchived = false;
            } else if (input.status === 'Archived') {
                projectUpdate.isArchived = true;
            }
            // Record when the project was actually delivered (used by dashboard delivery metrics).
            if (input.status === 'Completed' && project.status !== 'Completed') {
                projectUpdate.actualEndDate = new Date();
            } else if (input.status !== 'Completed' && input.status !== 'Archived' && project.status === 'Completed') {
                projectUpdate.actualEndDate = null;
            }
        }
        if (input.startDate) projectUpdate.startDate = new Date(input.startDate);
        if (input.endDate) projectUpdate.endDate = new Date(input.endDate);

        // Cross-validate dates against existing stored dates
        const resolvedStart = projectUpdate.startDate ?? project.startDate;
        const resolvedEnd = projectUpdate.endDate ?? project.endDate;
        if (resolvedEnd < resolvedStart) {
            throw AppError.unprocessable('endDate must not be earlier than startDate');
        }

        // Validate manager if provided
        if (input.projectManagerId) {
            await validateCompanyUsers([input.projectManagerId], companyId, 'Project manager');
        }

        // Validate team members if provided
        let filteredTeamMemberIds: string[] | undefined = undefined;
        if (input.teamMemberIds !== undefined) {
            const uniqueTeamMemberIds = deduplicateIds(input.teamMemberIds);
            const managerIdToCheck = input.projectManagerId || undefined;
            filteredTeamMemberIds = managerIdToCheck
                ? uniqueTeamMemberIds.filter(id => id !== managerIdToCheck)
                : uniqueTeamMemberIds;
            await validateCompanyUsers(filteredTeamMemberIds, companyId, 'Team member');
        }

        // Validate clients if provided
        let uniqueClientIds: string[] | undefined = undefined;
        if (input.clientIds !== undefined) {
            uniqueClientIds = deduplicateIds(input.clientIds);
            await validateCompanyUsers(uniqueClientIds, companyId, 'Client');
        }

        // Pre-fetch existing members to detect additions & removals for notifications
        const [existingTeamMembers, existingInCharges, existingSettings] = await Promise.all([
            ProjectTeamMember.find({ projectId: new Types.ObjectId(projectId) }).lean(),
            ProjectInCharge.find({ projectId: new Types.ObjectId(projectId) }).lean(),
            ProjectSettings.findOne({ projectId: new Types.ObjectId(projectId) }).select('allowTeamMembersToCreateTasks').lean(),
        ]);
        const previousMemberIds = new Set([
            ...existingTeamMembers.map(m => String(m.userId)),
            ...existingInCharges.map(m => String(m.userId)),
        ]);

        const session = await mongoose.startSession();
        session.startTransaction();
        try {
            if (Object.keys(projectUpdate).length > 0) {
                await Project.updateOne(
                    { _id: new Types.ObjectId(projectId) },
                    { $set: projectUpdate },
                    { session }
                );
            }

            // Update settings if provided
            if (input.settings) {
                const s = input.settings as Record<string, boolean | undefined>;
                const settingsUpdate: Record<string, boolean> = {};
                const boolFields = [
                    'allowTeamMembersToCreateTasks', 'showTaskItemNumber', 'allowExplanation',
                    'deliveryDateMandatory', 'isConfidential', 'isVisibleToAll', 'enableTemplateHierarchy',
                ] as const;
                for (const key of boolFields) {
                    if (s[key] !== undefined) settingsUpdate[key] = s[key] as boolean;
                }
                if (Object.keys(settingsUpdate).length > 0) {
                    // upsert: older projects may have no settings record yet.
                    await ProjectSettings.updateOne(
                        { projectId: new Types.ObjectId(projectId) },
                        { $set: settingsUpdate },
                        { session, upsert: true }
                    );
                }
                // Keep every member's own flag in step with the project setting.
                if (s.allowTeamMembersToCreateTasks !== undefined && input.teamMemberIds === undefined) {
                    await ProjectTeamMember.updateMany(
                        { projectId: new Types.ObjectId(projectId) },
                        { $set: { canCreateTasks: s.allowTeamMembersToCreateTasks } },
                        { session }
                    );
                }
            }

            const now = new Date();

            // Update manager if provided
            if (input.projectManagerId) {
                await ProjectInCharge.deleteMany(
                    { projectId: new Types.ObjectId(projectId) },
                    { session }
                );
                const inChargeDoc = new ProjectInCharge({
                    projectId: new Types.ObjectId(projectId),
                    userId: new Types.ObjectId(input.projectManagerId),
                    addedById: new Types.ObjectId(actorId),
                    addedAt: now,
                });
                await inChargeDoc.save({ session });
            }

            // Update team members if provided
            if (filteredTeamMemberIds !== undefined) {
                await ProjectTeamMember.deleteMany(
                    { projectId: new Types.ObjectId(projectId) },
                    { session }
                );
                for (const memberId of filteredTeamMemberIds) {
                    const teamMemberDoc = new ProjectTeamMember({
                        projectId: new Types.ObjectId(projectId),
                        userId: new Types.ObjectId(memberId),
                        addedById: new Types.ObjectId(actorId),
                        canCreateTasks: input.settings?.allowTeamMembersToCreateTasks ?? existingSettings?.allowTeamMembersToCreateTasks ?? true,
                        addedAt: now,
                    });
                    await teamMemberDoc.save({ session });
                }
            }

            // Update clients if provided
            if (uniqueClientIds !== undefined) {
                await ProjectClient.deleteMany(
                    { projectId: new Types.ObjectId(projectId) },
                    { session }
                );
                for (const clientId of uniqueClientIds) {
                    const clientDoc = new ProjectClient({
                        projectId: new Types.ObjectId(projectId),
                        userId: new Types.ObjectId(clientId),
                        addedById: new Types.ObjectId(actorId),
                        addedAt: now,
                    });
                    await clientDoc.save({ session });
                }
            }

            await session.commitTransaction();
        } catch (err) {
            await session.abortTransaction();
            throw err;
        } finally {
            session.endSession();
        }

        // Manager dashboards: old and new project managers must see the change right away.
        if (input.projectManagerId) {
            const affected = new Set<string>([input.projectManagerId, ...existingInCharges.map((ic) => String(ic.userId))]);
            await Promise.all(
                [...affected].map((id) => TeamAccessService.invalidateScopeCache(companyId, id).catch(() => {}))
            );
        }

        AuditLogService.log({
            action: AuditAction.PROJECT_UPDATED,
            actorId, actorEmail, actorRole, companyId,
            metadata: {
                projectId,
                changes: [
                    ...Object.keys(projectUpdate),
                    ...(input.settings ? ['settings'] : []),
                    ...(input.projectManagerId ? ['projectManagerId'] : []),
                    ...(input.teamMemberIds ? ['teamMemberIds'] : []),
                    ...(input.clientIds ? ['clientIds'] : []),
                ],
            },
            description: `Project "${project.name}" updated`,
            success: true,
        });

        // ── Publish Notification Events ──
        const effectiveProjectName = projectUpdate.name || project.name;

        // 1. Status Change vs General Update
        if (input.status && input.status !== project.status) {
            NotificationEventBus.getInstance().publish({
                companyId,
                type: 'PROJECT_STATUS_CHANGED',
                actorId,
                entityId: projectId,
                entityType: 'PROJECT',
                projectId,
                actionUrl: `/projects/${projectId}`,
                metadata: {
                    projectName: effectiveProjectName,
                    status: input.status,
                },
            });
        } else if (Object.keys(projectUpdate).length > 0 || input.settings) {
            NotificationEventBus.getInstance().publish({
                companyId,
                type: 'PROJECT_UPDATED',
                actorId,
                entityId: projectId,
                entityType: 'PROJECT',
                projectId,
                actionUrl: `/projects/${projectId}`,
                metadata: {
                    projectName: effectiveProjectName,
                },
            });
        }

        // 2. Member additions / removals
        if (filteredTeamMemberIds !== undefined || input.projectManagerId !== undefined) {
            const currentMembers = new Set<string>();
            if (filteredTeamMemberIds !== undefined) {
                filteredTeamMemberIds.forEach(id => currentMembers.add(id));
            } else {
                existingTeamMembers.forEach(m => currentMembers.add(String(m.userId)));
            }
            if (input.projectManagerId !== undefined) {
                currentMembers.add(input.projectManagerId);
            } else if (existingInCharges[0]) {
                currentMembers.add(String(existingInCharges[0].userId));
            }

            for (const memberId of currentMembers) {
                if (!previousMemberIds.has(memberId) && memberId !== actorId) {
                    NotificationEventBus.getInstance().publish({
                        companyId,
                        type: 'PROJECT_MEMBER_ADDED',
                        actorId,
                        recipientIds: [memberId],
                        entityId: projectId,
                        entityType: 'PROJECT',
                        projectId,
                        actionUrl: `/projects/${projectId}`,
                        metadata: {
                            projectName: effectiveProjectName,
                        },
                    });
                }
            }

            for (const memberId of previousMemberIds) {
                if (!currentMembers.has(memberId) && memberId !== actorId) {
                    NotificationEventBus.getInstance().publish({
                        companyId,
                        type: 'PROJECT_MEMBER_REMOVED',
                        actorId,
                        recipientIds: [memberId],
                        entityId: projectId,
                        entityType: 'PROJECT',
                        projectId,
                        actionUrl: `/projects/${projectId}`,
                        metadata: {
                            projectName: effectiveProjectName,
                        },
                    });
                }
            }
        }

        return { id: projectId, message: 'Project updated successfully' };
    }

    // ─── Archive Project ──────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/archive
     */
    static async archiveProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to change this project');
        if (project.isArchived) throw AppError.conflict('Project is already archived');

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isArchived: true, status: 'Archived' } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_ARCHIVED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" archived`,
            success: true,
        });

        NotificationEventBus.getInstance().publish({
            companyId,
            type: 'PROJECT_STATUS_CHANGED',
            actorId,
            entityId: projectId,
            entityType: 'PROJECT',
            projectId,
            actionUrl: `/projects/${projectId}`,
            metadata: {
                projectName: project.name,
                status: 'Archived',
            },
        });

        return { id: projectId, message: 'Project archived successfully' };
    }

    // ─── Unarchive Project ────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/unarchive
     */
    static async unarchiveProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to change this project');
        if (!project.isArchived) throw AppError.conflict('Project is not archived');

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isArchived: false, status: 'Active' } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_UNARCHIVED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" unarchived`,
            success: true,
        });

        NotificationEventBus.getInstance().publish({
            companyId,
            type: 'PROJECT_STATUS_CHANGED',
            actorId,
            entityId: projectId,
            entityType: 'PROJECT',
            projectId,
            actionUrl: `/projects/${projectId}`,
            metadata: {
                projectName: project.name,
                status: 'Active',
            },
        });

        return { id: projectId, message: 'Project unarchived successfully' };
    }

    // ─── Permanent Delete ─────────────────────────────────────────────────────

    /**
     * DELETE /api/v1/company/projects/:projectId
     * Soft delete: only the project's creator or a company admin may delete, and
     * a reason is required. Members, settings and tasks are kept so a company
     * admin can restore the project from Settings → Deleted Items. The project
     * (and its tasks, via the project lookup) disappear from every list.
     */
    static async deleteProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string,
        rawReason: unknown
    ): Promise<{ message: string }> {
        const reason = requireDeleteReason(rawReason);
        const project = await ProjectService.resolveProject(projectId, companyId);

        // Today: the creator or a company admin. Rule project-write: also PROJECT_DELETE with a relationship to the project.
        const deletableToday = isCompanyAdminRole(actorRole) || String(project.createdById) === actorId;
        await ProjectAccessService.check(
            { userId: actorId, companyId, role: actorRole }, project, 'DELETE', deletableToday,
            ProjectAccessService.mode() === 'enforce'
                ? 'You do not have permission to delete this project.'
                : 'Only the person who created this project or a company admin can delete it.'
        );

        const [teamMembers, inCharges] = await Promise.all([
            ProjectTeamMember.find({ projectId: new Types.ObjectId(projectId) }).lean(),
            ProjectInCharge.find({ projectId: new Types.ObjectId(projectId) }).lean(),
        ]);
        const recipientUserIds = new Set<string>();
        if (project.createdById) recipientUserIds.add(String(project.createdById));
        teamMembers.forEach(m => recipientUserIds.add(String(m.userId)));
        inCharges.forEach(ic => recipientUserIds.add(String(ic.userId)));
        recipientUserIds.delete(actorId);

        // The project's tasks are hidden with the same timestamp, so restoring the
        // project brings back exactly these tasks (not ones deleted separately).
        const deletedAt = new Date();
        await Project.updateOne(
            { _id: new Types.ObjectId(projectId), companyId: new Types.ObjectId(companyId) },
            { $set: { deletedAt, deletedById: new Types.ObjectId(actorId), deleteReason: reason, isActive: false } }
        );
        await Task.updateMany(
            { companyId: new Types.ObjectId(companyId), projectId: new Types.ObjectId(projectId), deletedAt: null },
            { $set: { deletedAt, deletedById: new Types.ObjectId(actorId), deleteReason: `Project deleted: ${reason}`.slice(0, 500) } }
        );

        await DeletionLogService.record({
            companyId,
            entityType: 'PROJECT',
            entityId: projectId,
            entityName: project.name,
            projectId,
            projectName: project.name,
            actor: { userId: actorId, role: actorRole },
            reason,
        });

        AuditLogService.log({
            action: AuditAction.PROJECT_DELETED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId, projectName: project.name, reason },
            description: `Project "${project.name}" deleted (restorable). Reason: ${reason}`,
            success: true,
        });

        NotificationEventBus.getInstance().publish({
            companyId,
            type: 'PROJECT_DELETED',
            actorId,
            recipientIds: Array.from(recipientUserIds),
            entityId: projectId,
            entityType: 'PROJECT',
            projectId,
            metadata: {
                projectName: project.name,
            },
        });

        return { message: 'Project deleted. A company admin can restore it from Settings → Deleted Items.' };
    }

    // ─── Pin Project ──────────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/pin
     */
    static async pinProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to change this project');
        if ((project as any).isPinned) throw AppError.conflict('Project is already pinned');

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isPinned: true } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_PINNED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" pinned`,
            success: true,
        });

        return { id: projectId, message: 'Project pinned successfully' };
    }

    // ─── Unpin Project ────────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/unpin
     */
    static async unpinProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to change this project');
        if (!(project as any).isPinned) throw AppError.conflict('Project is not pinned');

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isPinned: false } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_UNPINNED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" unpinned`,
            success: true,
        });

        return { id: projectId, message: 'Project unpinned successfully' };
    }

    // ─── Set Active Status ────────────────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/activate
     * Restores a project to Active status and marks it as active.
     */
    static async activateProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const canEdit = await this.canUserEditProject(companyId, actorId, projectId, actorRole);
        if (!canEdit) throw AppError.forbidden('You do not have permission to modify this project');

        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to modify this project');
        if (project.isActive && project.status === 'Active') {
            throw AppError.conflict('Project is already active');
        }

        // Enforce project quota before activating
        await SubscriptionQuotaService.assertQuota(companyId, 'projects', 1);

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isActive: true, status: 'Active', isArchived: false } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_ACTIVATED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" activated`,
            success: true,
        });

        NotificationEventBus.getInstance().publish({
            companyId,
            type: 'PROJECT_STATUS_CHANGED',
            actorId,
            entityId: projectId,
            entityType: 'PROJECT',
            projectId,
            actionUrl: `/projects/${projectId}`,
            metadata: {
                projectName: project.name,
                status: 'Active',
            },
        });

        return { id: projectId, message: 'Project activated successfully' };
    }

    // ─── Set Inactive / On Hold Status ────────────────────────────────────────

    /**
     * PATCH /api/v1/company/projects/:projectId/hold
     * Puts a project On Hold (status: 'OnHold', isActive: false). Does not delete or archive it.
     */
    static async holdProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        const canEdit = await this.canUserEditProject(companyId, actorId, projectId, actorRole);
        if (!canEdit) throw AppError.forbidden('You do not have permission to modify this project');

        const project = await ProjectService.resolveProject(projectId, companyId);
        await ProjectAccessService.check({ userId: actorId, companyId, role: actorRole }, project, 'EDIT', true, 'You do not have permission to modify this project');
        if (project.status === 'OnHold') throw AppError.conflict('Project is already on hold');

        await Project.updateOne(
            { _id: new Types.ObjectId(projectId) },
            { $set: { isActive: false, status: 'OnHold' } }
        );

        AuditLogService.log({
            action: AuditAction.PROJECT_DEACTIVATED,
            actorId, actorEmail, actorRole, companyId,
            metadata: { projectId },
            description: `Project "${project.name}" put on hold`,
            success: true,
        });

        NotificationEventBus.getInstance().publish({
            companyId,
            type: 'PROJECT_STATUS_CHANGED',
            actorId,
            entityId: projectId,
            entityType: 'PROJECT',
            projectId,
            actionUrl: `/projects/${projectId}`,
            metadata: {
                projectName: project.name,
                status: 'OnHold',
            },
        });

        return { id: projectId, message: 'Project put on hold successfully' };
    }

    /**
     * PATCH /api/v1/company/projects/:projectId/deactivate
     * Alias to holdProject.
     */
    static async deactivateProject(
        projectId: string,
        companyId: string,
        actorId: string,
        actorEmail: string,
        actorRole: string
    ): Promise<{ id: string; message: string }> {
        return this.holdProject(projectId, companyId, actorId, actorEmail, actorRole);
    }
}
