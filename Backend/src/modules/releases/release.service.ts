import { buildSearchRegex } from '../../utils/regex';
import { Types } from 'mongoose';
import { Release } from './release.model';
import { ReleaseStatus } from './release.types';
import { Project } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { Task } from '../tasks/task.model';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { NotificationEventBus } from '../notifications/notification.event-bus';

export class ReleaseService {
    /**
     * Keep "Ready to ship" in step with the release's tasks. Call after anything that can finish,
     * reopen, add or remove a task of the release.
     *  - Planned / In progress, and every task (at least one) is done → Ready to ship.
     *  - Ready to ship, and a task is no longer done (or none are left) → In progress.
     * Released and cancelled releases are left alone.
     */
    static async syncReadiness(companyId: string, projectId: string, releaseId: string | Types.ObjectId | null | undefined, actorId?: string) {
        if (!releaseId || !Types.ObjectId.isValid(String(releaseId))) return;
        const release = await Release.findOne({
            _id: new Types.ObjectId(String(releaseId)),
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        });
        if (!release) return;
        if (release.status === ReleaseStatus.RELEASED || release.status === ReleaseStatus.CANCELLED) return;

        const stats = await Task.aggregate([
            { $match: { projectId: new Types.ObjectId(projectId), releaseId: release._id, isArchived: false } },
            { $group: { _id: null, total: { $sum: 1 }, done: { $sum: { $cond: [{ $eq: ['$progress', 100] }, 1, 0] } } } },
        ]);
        const total = stats[0]?.total || 0;
        const done = stats[0]?.done || 0;
        const allDone = total > 0 && done === total;

        if (allDone && (release.status === ReleaseStatus.PLANNED || release.status === ReleaseStatus.IN_PROGRESS)) {
            release.status = ReleaseStatus.READY_TO_SHIP;
            await release.save();
            AuditLogService.log({
                action: AuditAction.RELEASE_READY,
                actorId: actorId || String(release.createdBy),
                companyId,
                metadata: { projectId, releaseId: String(release._id), version: release.version },
                description: `Release "${release.name}" (${release.version}) has 100% completed tasks and is READY_TO_SHIP`,
            });
            NotificationEventBus.getInstance().publish({
                type: 'RELEASE_READY',
                companyId,
                actorId: actorId || String(release.createdBy),
                projectId,
                entityId: String(release._id),
                entityType: 'RELEASE',
                metadata: { releaseName: release.name, version: release.version, projectId },
            });
        } else if (!allDone && release.status === ReleaseStatus.READY_TO_SHIP) {
            release.status = ReleaseStatus.IN_PROGRESS;
            await release.save();
        }
    }

    /**
     * Create a new Release.
     */
    static async createRelease(
        projectId: string,
        companyId: string,
        userId: string,
        data: {
            name: string;
            version: string;
            description?: string | null;
            startDate?: Date | null;
            targetDate: Date;
            status?: ReleaseStatus;
            releaseNotes?: string | null;
            sprintIds?: string[];
            taskIds?: string[];
        }
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw AppError.notFound('Project not found');

        // Check for duplicate version in this project
        const existingVersion = await Release.findOne({
            projectId: new Types.ObjectId(projectId),
            version: data.version.trim(),
        }).lean();

        if (existingVersion) {
            throw AppError.conflict(`Release version "${data.version}" already exists in this project`);
        }
        if (data.status === ReleaseStatus.RELEASED) {
            throw AppError.badRequest('Create the release first, then publish it when its tasks are done.');
        }

        const sprintObjectIds = (data.sprintIds || [])
            .filter((id) => Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id));

        const release = await Release.create({
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
            name: data.name,
            version: data.version.trim(),
            description: data.description || null,
            startDate: data.startDate || null,
            targetDate: data.targetDate,
            status: data.status || ReleaseStatus.PLANNED,
            releaseNotes: data.releaseNotes || null,
            sprintIds: sprintObjectIds,
            createdBy: new Types.ObjectId(userId),
        });

        // Put the chosen tasks in this release. Tasks that already shipped in a published release keep it.
        const taskObjectIds = Array.from(new Set(data.taskIds || []))
            .filter((id) => Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id));
        let addedTasks = 0;
        let addedDone = 0;
        if (taskObjectIds.length > 0) {
            const shipped = await Release.find({ projectId: new Types.ObjectId(projectId), status: ReleaseStatus.RELEASED })
                .select('_id')
                .lean();
            const taskFilter = {
                _id: { $in: taskObjectIds },
                projectId: new Types.ObjectId(projectId),
                companyId: new Types.ObjectId(companyId),
                isArchived: false,
                releaseId: { $nin: shipped.map((r) => r._id) },
            };
            // Open releases the tasks are leaving, so their "Ready to ship" state can be refreshed.
            const leaving = await Task.distinct('releaseId', { ...taskFilter, releaseId: { $nin: [...shipped.map((r) => r._id), null] } });
            const result = await Task.updateMany(taskFilter, { $set: { releaseId: release._id } });
            addedTasks = result.modifiedCount || 0;
            addedDone = await Task.countDocuments({ releaseId: release._id, isArchived: false, progress: 100 });
            for (const rid of [...leaving, release._id]) {
                await this.syncReadiness(companyId, projectId, rid as any, userId).catch(() => {});
            }
        }

        const populated = await Release.findById(release._id)
            .populate('createdBy', 'name email avatar')
            .populate('updatedBy', 'name email avatar')
            .populate('sprintIds', 'name status startDate endDate')
            .lean();

        AuditLogService.log({
            action: AuditAction.RELEASE_CREATED,
            actorId: userId,
            companyId,
            metadata: { projectId, releaseId: String(release._id), name: data.name, version: data.version },
            description: `Release "${data.name}" (${data.version}) was created in project "${project.name}"`,
        });

        NotificationEventBus.getInstance().publish({
            type: 'RELEASE_CREATED',
            companyId,
            actorId: userId,
            projectId,
            entityId: String(release._id),
            entityType: 'RELEASE',
            metadata: {
                releaseName: data.name,
                version: data.version,
                projectName: project.name,
                targetDate: data.targetDate,
                projectId,
            },
        });

        return {
            ...populated,
            progress: addedTasks > 0 ? Math.round((addedDone / addedTasks) * 100) : 0,
            taskStats: { total: addedTasks, completed: addedDone },
        };
    }

    /**
     * Get paginated releases with dynamic task progress calculations in a single aggregation batch.
     */
    static async getReleases(
        projectId: string,
        companyId: string,
        userId: string,
        query: {
            page?: number;
            limit?: number;
            search?: string;
            version?: string;
            status?: ReleaseStatus;
            startDate?: string;
            targetDate?: string;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
        }
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const project = await Project.findOne({ _id: projectId, companyId }).lean();
        if (!project) throw AppError.notFound('Project not found');

        const page = Math.max(1, query.page || 1);
        const limit = Math.min(100, Math.max(1, query.limit || 20));
        const skip = (page - 1) * limit;

        const filter: Record<string, any> = {
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        };

        if (query.status) filter.status = query.status;
        if (query.version) filter.version = buildSearchRegex(query.version);

        if (query.startDate || query.targetDate) {
            if (query.startDate) filter.startDate = { $gte: new Date(query.startDate) };
            if (query.targetDate) filter.targetDate = { $lte: new Date(query.targetDate) };
        }

        if (query.search) {
            const escaped = query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filter.$or = [
                { name: { $regex: escaped, $options: 'i' } },
                { version: { $regex: escaped, $options: 'i' } },
                { description: { $regex: escaped, $options: 'i' } },
                { releaseNotes: { $regex: escaped, $options: 'i' } },
            ];
        }

        const sortField = query.sortBy || 'targetDate';
        const sortOrder = query.sortOrder === 'asc' ? 1 : -1;
        const sort: Record<string, 1 | -1> = { [sortField]: sortOrder };

        const [releases, total] = await Promise.all([
            Release.find(filter)
                .populate('createdBy', 'name email avatar')
                .populate('updatedBy', 'name email avatar')
                .populate('sprintIds', 'name status startDate endDate')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .lean(),
            Release.countDocuments(filter),
        ]);

        if (releases.length === 0) {
            return {
                releases: [],
                pagination: {
                    page,
                    limit,
                    total: 0,
                    totalPages: 1,
                    hasNextPage: false,
                    hasPreviousPage: false,
                },
            };
        }

        // Batch aggregate task stats for all returned releases in ONE query
        const releaseIds = releases.map((r) => r._id);
        const taskAggregates = await Task.aggregate([
            {
                $match: {
                    projectId: new Types.ObjectId(projectId),
                    releaseId: { $in: releaseIds },
                    isArchived: false,
                },
            },
            {
                $group: {
                    _id: '$releaseId',
                    totalTasks: { $sum: 1 },
                    completedTasks: {
                        $sum: {
                            $cond: [{ $eq: ['$progress', 100] }, 1, 0],
                        },
                    },
                },
            },
        ]);

        const statsMap = new Map<string, any>();
        for (const stat of taskAggregates) {
            statsMap.set(String(stat._id), stat);
        }

        const enrichedReleases = releases.map((r) => {
            const rId = String(r._id);
            const stat = statsMap.get(rId) || { totalTasks: 0, completedTasks: 0 };
            const progress = stat.totalTasks > 0
                ? Math.round((stat.completedTasks / stat.totalTasks) * 100)
                : 0;

            return {
                ...r,
                progress,
                sprintCount: (r.sprintIds || []).length,
                taskStats: {
                    total: stat.totalTasks,
                    completed: stat.completedTasks,
                },
            };
        });

        return {
            releases: enrichedReleases,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 1,
                hasNextPage: page * limit < total,
                hasPreviousPage: page > 1,
            },
        };
    }

    /**
     * Get single Release by ID with progress and sprint details.
     */
    static async getReleaseById(projectId: string, releaseId: string, companyId: string, userId: string) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        })
            .populate('createdBy', 'name email avatar')
            .populate('updatedBy', 'name email avatar')
            .populate('sprintIds', 'name status startDate endDate')
            .lean();

        if (!release) throw AppError.notFound('Release not found');

        const stats = await Task.aggregate([
            {
                $match: {
                    projectId: new Types.ObjectId(projectId),
                    releaseId: new Types.ObjectId(releaseId),
                    isArchived: false,
                },
            },
            {
                $group: {
                    _id: null,
                    totalTasks: { $sum: 1 },
                    completedTasks: {
                        $sum: { $cond: [{ $eq: ['$progress', 100] }, 1, 0] },
                    },
                },
            },
        ]);

        const totalTasks = stats[0]?.totalTasks || 0;
        const completedTasks = stats[0]?.completedTasks || 0;
        const progress = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

        return {
            ...release,
            progress,
            sprintCount: (release.sprintIds || []).length,
            taskStats: {
                total: totalTasks,
                completed: completedTasks,
            },
        };
    }

    /**
     * Update release details.
     */
    static async updateRelease(
        projectId: string,
        releaseId: string,
        companyId: string,
        userId: string,
        data: {
            name?: string;
            version?: string;
            description?: string | null;
            startDate?: Date | null;
            targetDate?: Date;
            status?: ReleaseStatus;
            releaseNotes?: string | null;
            sprintIds?: string[];
        }
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!release) throw AppError.notFound('Release not found');

        // Prevent invalid status transitions: RELEASED release cannot return to IN_PROGRESS
        if (release.status === ReleaseStatus.RELEASED && data.status && data.status !== ReleaseStatus.RELEASED) {
            throw AppError.conflict('Already published release cannot be moved back to an unreleased status');
        }
        // Publishing checks the tasks, records the date and keeps a snapshot, so it must go through Publish.
        if (data.status === ReleaseStatus.RELEASED && release.status !== ReleaseStatus.RELEASED) {
            throw AppError.badRequest('Use Publish to release a version.');
        }

        if (data.version && data.version.trim() !== release.version) {
            const existingVersion = await Release.findOne({
                _id: { $ne: release._id },
                projectId: new Types.ObjectId(projectId),
                version: data.version.trim(),
            }).lean();

            if (existingVersion) {
                throw AppError.conflict(`Release version "${data.version}" already exists in this project`);
            }
            release.version = data.version.trim();
        }

        if (data.name !== undefined) release.name = data.name;
        if (data.description !== undefined) release.description = data.description;
        if (data.startDate !== undefined) release.startDate = data.startDate;
        if (data.targetDate !== undefined) release.targetDate = data.targetDate;
        if (data.status !== undefined) release.status = data.status;
        if (data.releaseNotes !== undefined) release.releaseNotes = data.releaseNotes;
        if (data.sprintIds !== undefined) {
            release.sprintIds = data.sprintIds
                .filter((id) => Types.ObjectId.isValid(id))
                .map((id) => new Types.ObjectId(id));
        }
        release.updatedBy = new Types.ObjectId(userId);

        await release.save();

        const populated = await Release.findById(release._id)
            .populate('createdBy', 'name email avatar')
            .populate('updatedBy', 'name email avatar')
            .populate('sprintIds', 'name status startDate endDate')
            .lean();

        AuditLogService.log({
            action: AuditAction.RELEASE_UPDATED,
            actorId: userId,
            companyId,
            metadata: { projectId, releaseId, status: release.status, version: release.version },
            description: `Release "${release.name}" (${release.version}) was updated`,
        });

        return populated;
    }

    /**
     * Start a release (Transition PLANNED -> IN_PROGRESS).
     */
    static async startRelease(projectId: string, releaseId: string, companyId: string, userId: string) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!release) throw AppError.notFound('Release not found');

        if (release.status === ReleaseStatus.RELEASED) {
            throw AppError.conflict('Cannot restart a published release');
        }

        release.status = ReleaseStatus.IN_PROGRESS;
        if (!release.startDate) {
            release.startDate = new Date();
        }
        release.updatedBy = new Types.ObjectId(userId);
        await release.save();

        AuditLogService.log({
            action: AuditAction.RELEASE_STARTED,
            actorId: userId,
            companyId,
            metadata: { projectId, releaseId, name: release.name, version: release.version },
            description: `Release "${release.name}" (${release.version}) has started`,
        });

        NotificationEventBus.getInstance().publish({
            type: 'RELEASE_STARTED',
            companyId,
            actorId: userId,
            projectId,
            entityId: releaseId,
            entityType: 'RELEASE',
            metadata: { releaseName: release.name, version: release.version, projectId },
        });

        return release;
    }

    /**
     * Ship / Release a Version (Transition -> RELEASED with validation and snapshot).
     */
    static async shipRelease(
        projectId: string,
        releaseId: string,
        companyId: string,
        userId: string,
        data: { releaseNotes?: string | null; releasedAt?: Date; overrideIncomplete?: boolean } = {}
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!release) throw AppError.notFound('Release not found');

        if (release.status === ReleaseStatus.RELEASED) {
            throw AppError.conflict('Release has already been shipped and cannot be shipped again');
        }

        if (release.status === ReleaseStatus.CANCELLED) {
            throw AppError.badRequest('Cannot ship a cancelled release');
        }

        // Query task completion stats
        const taskStats = await Task.aggregate([
            {
                $match: {
                    projectId: new Types.ObjectId(projectId),
                    companyId: new Types.ObjectId(companyId),
                    releaseId: new Types.ObjectId(releaseId),
                    isArchived: false,
                },
            },
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    done: {
                        $sum: { $cond: [{ $eq: ['$progress', 100] }, 1, 0] },
                    },
                    taskIds: { $push: '$_id' },
                },
            },
        ]);

        const total = taskStats[0]?.total || 0;
        const done = taskStats[0]?.done || 0;
        const taskIds = taskStats[0]?.taskIds || [];

        // Incomplete tasks validation
        if (total > 0 && done < total && !data.overrideIncomplete) {
            throw AppError.conflict('Release contains incomplete tasks');
        }

        release.status = ReleaseStatus.RELEASED;
        release.releasedAt = data.releasedAt || new Date();
        release.releasedBy = new Types.ObjectId(userId);
        if (data.releaseNotes !== undefined) {
            release.releaseNotes = data.releaseNotes;
        }

        release.taskSnapshot = {
            totalTasks: total,
            completedTasks: done,
            completionPercentage: total > 0 ? Math.round((done / total) * 100) : 0,
            taskIds,
        };

        release.updatedBy = new Types.ObjectId(userId);
        await release.save();

        AuditLogService.log({
            action: AuditAction.RELEASE_RELEASED,
            actorId: userId,
            companyId,
            metadata: {
                projectId,
                releaseId,
                name: release.name,
                version: release.version,
                releasedAt: release.releasedAt,
                totalTasks: total,
                completedTasks: done,
            },
            description: `Release "${release.name}" (${release.version}) was shipped (${done}/${total} tasks completed)`,
        });

        NotificationEventBus.getInstance().publish({
            type: 'RELEASE_RELEASED',
            companyId,
            actorId: userId,
            projectId,
            entityId: releaseId,
            entityType: 'RELEASE',
            metadata: {
                releaseName: release.name,
                version: release.version,
                releaseDate: release.releasedAt,
                projectId,
            },
        });

        const populated = await Release.findById(release._id)
            .populate('createdBy', 'name email avatar')
            .populate('updatedBy', 'name email avatar')
            .populate('releasedBy', 'name email avatar')
            .populate('sprintIds', 'name status startDate endDate')
            .lean();

        return populated;
    }

    /**
     * Mark a release as delivered (alias to shipRelease).
     */
    static async releaseVersion(
        projectId: string,
        releaseId: string,
        companyId: string,
        userId: string,
        data: { releaseNotes?: string | null; releasedAt?: Date; overrideIncomplete?: boolean } = {}
    ) {
        return this.shipRelease(projectId, releaseId, companyId, userId, data);
    }

    /**
     * Delete a release and safely unassign tasks.
     */
    static async deleteRelease(projectId: string, releaseId: string, companyId: string, userId: string) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOneAndDelete({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!release) throw AppError.notFound('Release not found');

        // Unlink tasks from the deleted release
        await Task.updateMany(
            { projectId: new Types.ObjectId(projectId), releaseId: new Types.ObjectId(releaseId) },
            { $set: { releaseId: null } }
        );

        AuditLogService.log({
            action: AuditAction.RELEASE_DELETED,
            actorId: userId,
            companyId,
            metadata: { projectId, releaseId, name: release.name, version: release.version },
            description: `Release "${release.name}" (${release.version}) was deleted and unassigned from tasks`,
        });

        return { success: true, message: 'Release deleted successfully' };
    }

    /**
     * Get paginated tasks belonging to a release.
     */
    static async getReleaseTasks(
        projectId: string,
        releaseId: string,
        companyId: string,
        userId: string,
        query: {
            page?: number;
            limit?: number;
            status?: string;
            statusId?: string;
            stageId?: string;
            priority?: string;
            assigneeId?: string;
            assignedToId?: string;
            sprintId?: string;
            search?: string;
        }
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        }).lean();

        if (!release) throw AppError.notFound('Release not found');

        const page = Math.max(1, query.page || 1);
        const limit = Math.min(100, Math.max(1, query.limit || 20));
        const skip = (page - 1) * limit;

        const filter: Record<string, any> = {
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
            releaseId: new Types.ObjectId(releaseId),
            isArchived: false,
        };

        const effectiveAssignee = query.assignedToId || query.assigneeId;
        if (effectiveAssignee && Types.ObjectId.isValid(effectiveAssignee)) {
            filter.assignedToId = new Types.ObjectId(effectiveAssignee);
        }

        if (query.statusId && Types.ObjectId.isValid(query.statusId)) {
            filter.statusId = new Types.ObjectId(query.statusId);
        }
        if (query.stageId && Types.ObjectId.isValid(query.stageId)) {
            filter.stageId = new Types.ObjectId(query.stageId);
        }
        if (query.priority) {
            filter.priority = query.priority;
        }
        if (query.sprintId && Types.ObjectId.isValid(query.sprintId)) {
            filter.sprintId = new Types.ObjectId(query.sprintId);
        }

        // Kanban named status filter support (TODO, IN_PROGRESS, ON_HOLD, DONE)
        if (query.status) {
            const normalized = query.status.toUpperCase().replace(/\s+/g, '_');
            if (normalized === 'DONE' || normalized === 'COMPLETED') {
                filter.progress = 100;
            } else if (normalized === 'TODO' || normalized === 'NEW' || normalized === 'BACKLOG') {
                filter.$or = [{ progress: 0 }, { progress: { $exists: false } }, { progress: null }];
            } else if (normalized === 'IN_PROGRESS') {
                filter.progress = { $gt: 0, $lt: 100 };
            } else if (normalized === 'ON_HOLD' || normalized === 'HOLD' || normalized === 'REVIEW') {
                filter.progress = { $lt: 100 };
            }
        }

        if (query.search) {
            const escaped = query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filter.title = { $regex: escaped, $options: 'i' };
        }

        const [tasks, total] = await Promise.all([
            Task.find(filter)
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('statusId', 'name')
                .populate('stageId', 'name orderIndex')
                .populate('sprintId', 'name status')
                .sort({ orderIndex: 1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Task.countDocuments(filter),
        ]);

        return {
            tasks,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 1,
                hasNextPage: page * limit < total,
                hasPreviousPage: page > 1,
            },
        };
    }

    /**
     * Aggregation pipeline for Release Dashboard Summary.
     */
    static async getReleaseSummary(projectId: string, releaseId: string, companyId: string, userId: string) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to access this project');

        const release = await Release.findOne({
            _id: releaseId,
            projectId: new Types.ObjectId(projectId),
            companyId: new Types.ObjectId(companyId),
        })
            .populate('createdBy', 'name email avatar')
            .populate('updatedBy', 'name email avatar')
            .populate('releasedBy', 'name email avatar')
            .populate('sprintIds', 'name status startDate endDate')
            .lean();

        if (!release) throw AppError.notFound('Release not found');

        const now = new Date();

        const pipeline: any[] = [
            {
                $match: {
                    projectId: new Types.ObjectId(projectId),
                    companyId: new Types.ObjectId(companyId),
                    releaseId: new Types.ObjectId(releaseId),
                    isArchived: false,
                },
            },
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    done: {
                        $sum: { $cond: [{ $eq: ['$progress', 100] }, 1, 0] },
                    },
                    inProgress: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gt: ['$progress', 0] },
                                        { $lt: ['$progress', 100] },
                                    ],
                                },
                                1,
                                0,
                            ],
                        },
                    },
                    todo: {
                        $sum: {
                            $cond: [
                                {
                                    $or: [
                                        { $eq: ['$progress', 0] },
                                        { $eq: ['$progress', null] },
                                        { $not: ['$progress'] },
                                    ],
                                },
                                1,
                                0,
                            ],
                        },
                    },
                    onHold: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $lt: ['$progress', 100] },
                                        { $gt: ['$progress', 0] },
                                        { $eq: ['$isPinned', true] },
                                    ],
                                },
                                1,
                                0,
                            ],
                        },
                    },
                    overdueTasks: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $lt: ['$progress', 100] },
                                        { $ne: [{ $ifNull: ['$dueDate', { $ifNull: ['$deliveryDate', null] }] }, null] },
                                        { $lt: [{ $ifNull: ['$dueDate', { $ifNull: ['$deliveryDate', null] }] }, now] },
                                    ],
                                },
                                1,
                                0,
                            ],
                        },
                    },
                    totalEstimatedHours: {
                        $sum: {
                            $add: [
                                { $ifNull: ['$estimatedTime.hours', 0] },
                                { $divide: [{ $ifNull: ['$estimatedTime.minutes', 0] }, 60] },
                            ],
                        },
                    },
                    actualHours: { $sum: { $ifNull: ['$actualHours', 0] } },
                },
            },
        ];

        const results = await Task.aggregate(pipeline);
        const stats = results[0] || {
            total: 0,
            done: 0,
            inProgress: 0,
            todo: 0,
            onHold: 0,
            overdueTasks: 0,
            totalEstimatedHours: 0,
            actualHours: 0,
        };

        const completionPercentage = stats.total > 0
            ? Math.round((stats.done / stats.total) * 100)
            : 0;

        const isReadyToShip = (stats.total > 0 && stats.done === stats.total) || release.status === ReleaseStatus.READY_TO_SHIP;

        return {
            release,
            counts: {
                total: stats.total,
                todo: stats.todo,
                inProgress: stats.inProgress,
                onHold: stats.onHold,
                done: stats.done,
            },
            completionPercentage,
            isReadyToShip,
            sprintCount: (release.sprintIds || []).length,
            overdueTasks: stats.overdueTasks || 0,
            estimatedHours: Number((stats.totalEstimatedHours || 0).toFixed(2)),
            actualHours: Number((stats.actualHours || 0).toFixed(2)),
        };
    }
}
