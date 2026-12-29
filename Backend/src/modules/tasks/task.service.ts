import { buildSearchRegex } from '../../utils/regex';
import mongoose, { Types } from 'mongoose';
import { Task } from './task.model';
import { RecurringRule } from './recurring-rule.model';
import { Project, ProjectTeamMember, ProjectInCharge, ProjectSettings } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { EntitlementService } from '../../services/entitlement.service';
import { User } from '../users/user.model';
import { Stage } from './stage.model';
import { Status } from './status.model';
import { StageService } from './stage.service';
import { StatusService } from './status.service';
import { TaskAssignment } from './task-assignment.model';
import { Module } from './module.model';
import { TaskTemplate } from './task-template.model';
import { computeNextOccurrence } from './recurrence.util';
import { Sprint } from '../sprints/sprint.model';
import { Release } from '../releases/release.model';
import { TimeTracking, TrackingState } from '../task-tracking/time-tracking.model';
import { TaskActivity, ActivityType } from '../task-activities/task-activity.model';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { AppError } from '../../utils/AppError';
import { DeletionLogService, isCompanyAdminRole, requireDeleteReason } from '../deletion-log/deletion-log.service';
import { SubscriptionQuotaService } from '../../services/subscription-quota.service';
import { EscalationEngine } from '../escalation/services/EscalationEngine';
import { EscalationCategory, EscalationSourceModule } from '../escalation/constants/escalation.constants';
import { TaskAccessService, TaskCapabilities } from '../access-control/task-access.service';

export class TaskService {

    // ─── Shared Task Mapper ───────────────────────────────────────────────────
    private static mapTaskResponse(t: any, projectName: string) {
        return {
            id: t._id,
            title: t.title,
            itemNumber: t.itemNumber,
            taskNumber: t.taskNumber,
            ticketId: t.ticketId,
            projectId: t.projectId,
            projectName,
            moduleId: t.moduleId ? t.moduleId._id : null,
            moduleName: t.moduleId ? t.moduleId.name : null,
            statusId: t.statusId ? t.statusId._id : null,
            status: t.statusId ? { id: t.statusId._id, name: t.statusId.name } : null,
            stageId: t.stageId ? t.stageId._id : null,
            stage: t.stageId ? { id: t.stageId._id, name: t.stageId.name, orderIndex: t.stageId.orderIndex } : null,
            assignedTo: t.assignedToId
                ? {
                    id: t.assignedToId._id,
                    fullName: t.assignedToId.name || '',
                    email: t.assignedToId.email,
                    avatar: t.assignedToId.avatar || null
                }
                : null,
            createdBy: t.createdBy
                ? {
                    id: t.createdBy._id,
                    fullName: t.createdBy.name || '',
                    email: t.createdBy.email,
                    avatar: t.createdBy.avatar || null
                }
                : null,
            priority: t.priority,
            taskType: t.taskType,
            criticality: t.criticality,
            startDate: t.startDate || null,
            endDate: t.endDate || null,
            dueDate: t.dueDate || null,
            completedDate: t.completedDate || null,
            estimatedTime: t.estimatedTime,
            actualHours: t.actualHours,
            progress: t.progress,
            deliveryDate: t.deliveryDate || null,
            tags: t.tags || [],
            notesCount: (t.notes || []).length,
            checklist: (t.checklist || []).map((item: any) => ({
                _id: item._id ? item._id.toString() : undefined,
                id: item._id ? item._id.toString() : undefined,
                title: item.title,
                isCompleted: Boolean(item.isCompleted),
                notes: item.notes || null,
                completedById: item.completedById ? item.completedById.toString() : null,
                completedAt: item.completedAt || null
            })),
            checklistItemsCount: (t.checklist || []).length,
            documentCount: (t.attachments || []).length,
            isUseTemplate: t.isUseTemplate || false,
            templateId: t.templateId ? t.templateId._id : null,
            templateName: t.templateId ? t.templateId.name : null,
            sprintId: t.sprintId ? (t.sprintId._id || t.sprintId) : null,
            sprint: t.sprintId && typeof t.sprintId === 'object' && t.sprintId.name
                ? { id: t.sprintId._id, name: t.sprintId.name, status: t.sprintId.status }
                : null,
            releaseId: t.releaseId ? (t.releaseId._id || t.releaseId) : null,
            release: t.releaseId && typeof t.releaseId === 'object' && t.releaseId.name
                ? { id: t.releaseId._id, name: t.releaseId.name, version: t.releaseId.version, status: t.releaseId.status }
                : null,
            isRecurring: t.isRecurring,
            recurringRuleId: t.recurringRuleId || null,
            // Reopen tracking
            isReopen: t.isReopen || false,
            reopenedFromTaskId: t.reopenedFromTaskId || null,
            reopenedFromTaskNumber: t.reopenedFromTaskNumber || null,
            reopenReason: t.reopenReason || null,
            isPinned: t.isPinned,
            isActive: t.isActive,
            isArchived: t.isArchived,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt
        };
    }

    // ─── Task Context ─────────────────────────────────────────────────────────
    static async getTaskContext(projectId: string, companyId: string, userId: string) {
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        // The people and settings of a project are for those who can open it (rule: task-write).
        await TaskAccessService.check({ userId, companyId }, { project }, 'VIEW', true, "You're not a member of this project.");

        const settings = await ProjectSettings.findOne({ projectId }).lean();

        const teamMembers = await ProjectTeamMember.find({ projectId })
            .populate('userId', 'name email avatar')
            .lean();
        const inCharges = await ProjectInCharge.find({ projectId })
            .populate('userId', 'name email avatar')
            .lean();

        const allMembers: any[] = [];
        const seen = new Set<string>();

        const pushMember = (user: any, role: string, canCreateTasks = true) => {
            const uid = user?._id?.toString();
            if (!uid || seen.has(uid)) return;
            seen.add(uid);
            allMembers.push({
                id: uid,
                fullName: user?.name || '',
                email: user?.email || '',
                avatar: user?.avatar || null,
                role,
                isActive: true,
                canCreateTasks
            });
        };

        for (const ic of inCharges) pushMember(ic.userId, 'Manager', true);
        for (const tm of teamMembers) pushMember(tm.userId, 'Member', tm.canCreateTasks);

        // Include project owner
        const ownerUid = project.createdById?.toString();
        if (ownerUid && !seen.has(ownerUid)) {
            allMembers.unshift({ id: ownerUid, fullName: 'Project Owner', role: 'Owner', isActive: true, canCreateTasks: true });
        }

        let canCreateTask = project.createdById.toString() === userId;
        if (!canCreateTask) {
            const isManager = inCharges.some(ic => ic.userId?._id?.toString() === userId);
            if (isManager) {
                canCreateTask = true;
            } else {
                const tm = teamMembers.find(t => t.userId?._id?.toString() === userId);
                if (tm && tm.canCreateTasks !== false && (settings?.allowTeamMembersToCreateTasks ?? true)) {
                    canCreateTask = true;
                } else if (!tm && (settings?.allowTeamMembersToCreateTasks ?? true)) {
                    // Access through a linked team follows the same rule as createTask.
                    canCreateTask = true;
                }
                if (!canCreateTask && (await ProjectService.isCompanyAdminUser(userId, companyId))) canCreateTask = true;
            }
        }

        const recurringTasksFeature = await EntitlementService.hasFeature(companyId, 'RECURRING_TASKS');

        return {
            project: { id: project._id, name: project.name },
            modules: [{ id: 'general', name: 'General', isActive: true }],
            members: allMembers,
            stages: [],           // Extend when Stage model is added
            taskTemplates: [],    // Extend when TaskTemplate model is added
            priorities: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'],
            features: {
                recurringTasks: recurringTasksFeature,
                deliveryDateMandatory: Boolean((settings as any)?.deliveryDateMandatory),
                showTaskItemNumber: (settings as any)?.showTaskItemNumber ?? true,
                enableTemplateHierarchy: Boolean((settings as any)?.enableTemplateHierarchy),
            },
            // Preview only (the real number is assigned atomically on create).
            nextItemNumber: ((settings as any)?.showTaskItemNumber ?? true)
                ? ((settings as any)?.lastTaskItemNumber ?? 0) + 1
                : null,
            permissions: { canCreateTask: await TaskAccessService.mayCreate({ userId, companyId }, project, canCreateTask) }
        };
    }

    // ─── Create Task ──────────────────────────────────────────────────────────
    /**
     * @param options.managerScopeChecked the Manager Workspace has already decided this: the
     *        manager holds "Create tasks" and their assignment covers the project, so they need
     *        not be a member of it (as updateTask).
     */
    static async createTask(data: any, companyId: string, userId: string, options: { managerScopeChecked?: boolean } = {}) {
        const {
            projectId,
            moduleId,
            assignedToId: rawAssignedToId,
            assignedToIds,
            isRecurring,
            recurrence,
            ...taskData
        } = data;

        // A task has exactly one owner. `assignedToIds` (max 1, enforced by the validator) is accepted
        // for clients that send a list; recurrence-level assignees apply to the first task too.
        const assignedToId: string | undefined =
            rawAssignedToId || assignedToIds?.[0] || recurrence?.assignedToId || recurrence?.assignedToIds?.[0] || undefined;

        // 1. Validate project belongs to company
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        // 1b. Enforce Task Quota
        const quotaReservation = await SubscriptionQuotaService.reserveQuota(companyId, 'tasks', 1, { projectId });

        try {
            // 2. Check create permission: the user must be able to open the project.
            // Who may create tasks inside it is decided by the project itself (2b below:
            // owner, manager, admin, or a team member when the project allows it), the same
            // rule getTaskContext uses for the "Create task" button. TASK_CREATE is not a
            // default member permission and cannot be granted in Member Permissions, so
            // requiring it here blocked every assigned member.
            const canAccess = options.managerScopeChecked || await ProjectService.canAccessProject(companyId, userId, projectId);
            if (!canAccess) throw new Error('PERMISSION_DENIED'); // Uses PERMISSION_DENIED to map to 403 Forbidden in controller

        // 2b. Project setting "Team members can create tasks"
        const settings = await ProjectSettings.findOne({ projectId }).lean();
        if (!options.managerScopeChecked) {
            await this.assertProjectAllowsTaskCreation(project, settings, companyId, userId);
            // Clients create tasks only with an explicit grant (rule: task-write).
            await TaskAccessService.check({ userId, companyId }, { project }, 'CREATE', true, 'You do not have permission to create tasks in this project');
        }

        // 3. Validate the assignee is a project member
        if (assignedToId) {
            if (!(await this.isProjectParticipant(project, assignedToId))) throw new Error('ASSIGNEE_NOT_IN_PROJECT');
        }

        // 4. Resolve effective moduleId (must belong to this project)
        const effectiveModuleId = moduleId && moduleId !== 'general' ? moduleId : undefined;
        await this.assertBelongsToProject(companyId, projectId, {
            moduleId: effectiveModuleId,
            recurrenceModuleId: recurrence?.moduleId && recurrence.moduleId !== 'general' ? recurrence.moduleId : undefined,
            sprintId: taskData.sprintId,
            releaseId: taskData.releaseId,
        });

        // 4.1 Project setting "Delivery date is required on tasks" (one-time tasks only)
        if (!isRecurring && settings?.deliveryDateMandatory && !taskData.deliveryDate) {
            throw AppError.unprocessable('This project requires a delivery date on every task.', { code: 'DELIVERY_DATE_REQUIRED' });
        }

        // 4.2 Templates: plan check, ownership check, and optional inheritance
        const templateId = recurrence?.templateId || taskData.templateId;
        if (templateId || taskData.isUseTemplate) {
            const hasTemplates = await EntitlementService.hasFeature(companyId, 'TASK_TEMPLATES');
            if (!hasTemplates) throw new Error('FEATURE_NOT_AVAILABLE_TEMPLATES');
        }
        if (templateId) {
            const template = await TaskTemplate.findOne({ _id: templateId, companyId, isActive: true }).lean();
            if (!template) throw AppError.unprocessable('Selected template was not found.');
            // "Template hierarchy": the task inherits what it didn't set itself from the template.
            if (settings?.enableTemplateHierarchy) {
                await this.inheritFromTemplate(taskData, template, projectId, !!effectiveModuleId);
            }
        }

        // 4.5 Resolve initial stage and status
        let initialStageId = taskData.stageId;
        if (!initialStageId) {
            await StageService.ensureDefaultStages(String(projectId));
            const defaultStage = await Stage.findOne({ projectId, isDefault: true }).lean();
            if (defaultStage) initialStageId = defaultStage._id;
        }

        let initialStatusId = taskData.statusId;
        if (!initialStatusId) {
            await StatusService.ensureDefaultStatuses(String(companyId), userId);
            const defaultStatus = await Status.findOne({ companyId, isMaster: true, orderIndex: 1 }).lean();
            if (defaultStatus) initialStatusId = defaultStatus._id;
        }

        if (isRecurring) {
            const hasRecurring = await EntitlementService.hasFeature(companyId, 'RECURRING_TASKS');
            if (!hasRecurring) throw new Error('FEATURE_NOT_AVAILABLE');
        }

        // 5. Generate item number (after every check, so failed requests don't burn numbers)
        const itemNumber = await this.getNextItemNumber(projectId);
        const taskNumber = String(itemNumber).padStart(3, '0');

        const effectiveModuleForTask = effectiveModuleId || taskData.moduleId;
        delete taskData.moduleId;

        if (isRecurring) {
            const session = await mongoose.startSession();
            session.startTransaction();
            try {
                // Recurrence fields take priority over task-level fields
                const recModuleId = recurrence.moduleId && recurrence.moduleId !== 'general'
                    ? recurrence.moduleId
                    : effectiveModuleForTask;
                const notes = recurrence.notes?.length ? recurrence.notes : taskData.notes;
                const startDateTime = new Date(recurrence.startDateTime);

                const rule = new RecurringRule({
                    companyId,
                    projectId,
                    moduleId: recModuleId,
                    createdBy: userId,
                    assignedToId,
                    title: taskData.title,
                    priority: recurrence.priority || taskData.priority || 'MEDIUM',
                    taskType: recurrence.taskType || taskData.taskType || 'TASK',
                    criticality: recurrence.criticality || taskData.criticality || 'NON_CRITICAL',
                    estimatedTime: recurrence.estimatedTime || taskData.estimatedTime,
                    tags: recurrence.tags || taskData.tags,
                    notes,
                    attachments: recurrence.attachments || [],
                    checklist: recurrence.checklist?.length ? recurrence.checklist : (taskData.checklist || []),
                    pattern: recurrence.pattern,
                    repeatEvery: recurrence.repeatEvery ?? 1,
                    daysOfWeek: recurrence.daysOfWeek,
                    dayOfMonth: recurrence.dayOfMonth,
                    month: recurrence.month,
                    startDateTime,
                    endDateTime: recurrence.endDateTime ? new Date(recurrence.endDateTime) : undefined,
                    maxOccurrences: recurrence.maxOccurrences,
                    templateId,
                    // The first task below is occurrence #1; the scheduler creates the rest.
                    occurrenceCount: 1,
                    lastGeneratedAt: new Date(),
                });
                this.refreshRuleSchedule(rule);
                await rule.save({ session });

                const task = new Task({
                    ...taskData,
                    notes,
                    checklist: recurrence.checklist?.length ? recurrence.checklist : taskData.checklist,
                    startDate: taskData.startDate || startDateTime,
                    companyId,
                    projectId,
                    moduleId: recModuleId,
                    stageId: initialStageId,
                    statusId: initialStatusId,
                    createdBy: userId,
                    assignedToId,
                    itemNumber,
                    taskNumber,
                    isUseTemplate: !!templateId,
                    templateId,
                    isRecurring: true,
                    recurringRuleId: rule._id
                });
                await task.save({ session });

                if (assignedToId) {
                    const assignedUser = await User.findById(assignedToId).lean();
                    if (assignedUser) {
                        await TaskAssignment.create([{
                            companyId,
                            projectId,
                            taskId: task._id,
                            assignedToId,
                            assignedToName: assignedUser.name || '',
                            assignedById: userId
                        }], { session });
                    }
                }

                await session.commitTransaction();
                session.endSession();

                const loadedTask = await Task.findById(task._id)
                    .populate('assignedToId', 'name email avatar')
                    .populate('createdBy', 'name email avatar')
                    .populate('stageId', 'name orderIndex')
                    .populate('statusId', 'name')
                    .populate('moduleId', 'name')
                    .populate('templateId', 'name')
                    .lean();

                this.publishTaskCreated(companyId, userId, task, project.name);
                await quotaReservation.commit();
                return { task: this.mapTaskResponse(loadedTask, project.name), rule };
            } catch (error) {
                await session.abortTransaction();
                session.endSession();
                throw error;
            }
        } else {
            // 6b. Normal task
            const task = await Task.create({
                ...taskData,
                companyId,
                projectId,
                moduleId: effectiveModuleForTask,
                stageId: initialStageId,
                statusId: initialStatusId,
                createdBy: userId,
                assignedToId,
                itemNumber,
                taskNumber,
                isUseTemplate: !!templateId,
                isRecurring: false
            });

            if (assignedToId) {
                const assignedUser = await User.findById(assignedToId).lean();
                if (assignedUser) {
                    await TaskAssignment.create({
                        companyId,
                        projectId,
                        taskId: task._id,
                        assignedToId,
                        assignedToName: assignedUser.name || '',
                        assignedById: userId
                    });
                }
            }

            const loadedTask = await Task.findById(task._id)
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('stageId', 'name orderIndex')
                .populate('statusId', 'name')
                .populate('moduleId', 'name')
                .populate('templateId', 'name')
                .lean();

            this.publishTaskCreated(companyId, userId, task, project.name);

            await quotaReservation.commit();
            return { task: this.mapTaskResponse(loadedTask, project.name) };
        }
        } catch (error) {
            await quotaReservation.release();
            throw error;
        }
    }

    // ─── Create helpers ───────────────────────────────────────────────────────

    private static publishTaskCreated(companyId: string, actorId: string, task: any, projectName: string) {
        NotificationEventBus.getInstance().publish({
            type: 'TASK_CREATED',
            companyId: String(companyId),
            actorId: String(actorId),
            entityId: task._id.toString(),
            entityType: 'TASK',
            projectId: String(task.projectId),
            taskId: task._id.toString(),
            metadata: {
                taskTitle: task.title,
                taskNumber: task.taskNumber || '',
                projectName,
            },
        });
    }

    /** Owner, project manager (in-charge) or team member of the project. */
    static async isProjectParticipant(project: any, userId: string): Promise<boolean> {
        if (!Types.ObjectId.isValid(userId)) return false;
        if (String(project.createdById) === String(userId)) return true;
        const [inCharge, member] = await Promise.all([
            ProjectInCharge.exists({ projectId: project._id, userId }),
            ProjectTeamMember.exists({ projectId: project._id, userId }),
        ]);
        return !!inCharge || !!member;
    }

    /**
     * Project setting "Team members can create tasks".
     * Admins, the project owner and the project manager can always create tasks.
     * Team members need the project setting ON and their own canCreateTasks flag.
     */
    private static async assertProjectAllowsTaskCreation(project: any, settings: any, companyId: string, userId: string) {
        if (String(project.createdById) === String(userId)) return;
        if (await ProjectService.isCompanyAdminUser(userId, companyId)) return;
        if (await ProjectInCharge.exists({ projectId: project._id, userId })) return;

        const projectAllows = settings?.allowTeamMembersToCreateTasks ?? true;
        const membership = await ProjectTeamMember.findOne({ projectId: project._id, userId }).select('canCreateTasks').lean();
        if (!projectAllows || (membership && membership.canCreateTasks === false)) {
            throw new AppError('Only the project manager can create tasks in this project.', 403, { code: 'TEAM_TASK_CREATION_DISABLED' });
        }
    }

    /** Module / sprint / release ids must belong to the same project and company (no cross-project links). */
    private static async assertBelongsToProject(
        companyId: string,
        projectId: string,
        ids: { moduleId?: string; recurrenceModuleId?: string; sprintId?: string | null; releaseId?: string | null }
    ) {
        const scope = { companyId, projectId };
        const checks: Promise<void>[] = [];
        const check = (id: string | null | undefined, model: any, label: string, extra: Record<string, unknown> = {}) => {
            if (!id) return;
            checks.push((async () => {
                if (!Types.ObjectId.isValid(id) || !(await model.exists({ _id: id, ...scope, ...extra }))) {
                    throw AppError.unprocessable(`${label} does not belong to this project.`);
                }
            })());
        };
        // Deleted modules are hidden (isActive: false) and can't be picked any more.
        check(ids.moduleId, Module, 'Module', { isActive: true });
        check(ids.recurrenceModuleId, Module, 'Module', { isActive: true });
        check(ids.sprintId, Sprint, 'Sprint');
        check(ids.releaseId, Release, 'Release');
        await Promise.all(checks);
    }

    /**
     * Project setting "Template hierarchy": a task created from a template inherits every field
     * it did not set itself (module, notes, checklist, tags, estimate). Values typed in the form win.
     */
    private static async inheritFromTemplate(taskData: any, template: any, projectId: string, hasModule: boolean) {
        if (!hasModule && template.moduleId && (await Module.exists({ _id: template.moduleId, projectId, isActive: true }))) {
            taskData.moduleId = String(template.moduleId);
        }
        if (!taskData.notes?.length && template.notes?.length) {
            taskData.notes = template.notes.map((n: any) => ({ content: n.content }));
        }
        if (!taskData.checklist?.length && template.checklist?.length) {
            taskData.checklist = template.checklist.map((c: any) => ({ title: c.title, isCompleted: false }));
        }
        if (!taskData.tags?.length && template.tags?.length) taskData.tags = [...template.tags];
        const est = taskData.estimatedTime;
        if ((!est || (!est.hours && !est.minutes)) && (template.estimatedTime?.hours || template.estimatedTime?.minutes)) {
            taskData.estimatedTime = { hours: template.estimatedTime.hours || 0, minutes: template.estimatedTime.minutes || 0 };
        }
        if (template.taskType && (!taskData.taskType || taskData.taskType === 'TASK')) taskData.taskType = template.taskType;
    }

    /**
     * Creates the next task of a recurring rule (called by the recurring-task scheduler).
     * Returns the created task, or null when the project is gone.
     */
    static async createRecurringInstance(rule: any, occurrenceAt: Date) {
        const companyId = String(rule.companyId);
        const projectId = String(rule.projectId);
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false, deletedAt: null }).lean();
        if (!project) return null;

        const quotaReservation = await SubscriptionQuotaService.reserveQuota(companyId, 'tasks', 1, { projectId });
        try {
            // The assignee may have left the project since the rule was made: then leave it unassigned.
            const assignedToId = rule.assignedToId && (await this.isProjectParticipant(project, String(rule.assignedToId)))
                ? String(rule.assignedToId)
                : undefined;
            const moduleId = rule.moduleId && (await Module.exists({ _id: rule.moduleId, projectId })) ? rule.moduleId : undefined;

            const [defaultStage, defaultStatus] = await Promise.all([
                Stage.findOne({ projectId, isDefault: true }).select('_id').lean(),
                Status.findOne({ companyId, isMaster: true, orderIndex: 1 }).select('_id').lean(),
            ]);

            const itemNumber = await this.getNextItemNumber(projectId);
            const task = await Task.create({
                companyId,
                projectId,
                moduleId,
                title: rule.title,
                priority: rule.priority || 'MEDIUM',
                taskType: rule.taskType || 'TASK',
                criticality: rule.criticality || 'NON_CRITICAL',
                estimatedTime: rule.estimatedTime,
                tags: rule.tags || [],
                notes: (rule.notes || []).map((n: any) => ({ content: n.content })),
                attachments: (rule.attachments || []).map((a: any) => ({
                    fileName: a.fileName, fileUrl: a.fileUrl, fileType: a.fileType, fileSize: a.fileSize, uploadedById: a.uploadedById,
                })),
                checklist: (rule.checklist || []).map((c: any) => ({ title: c.title, isCompleted: false })),
                startDate: occurrenceAt,
                stageId: defaultStage?._id,
                statusId: defaultStatus?._id,
                createdBy: rule.createdBy,
                assignedToId,
                itemNumber,
                taskNumber: String(itemNumber).padStart(3, '0'),
                isUseTemplate: !!rule.templateId,
                templateId: rule.templateId,
                isRecurring: true,
                recurringRuleId: rule._id,
            });

            if (assignedToId) {
                const assignedUser = await User.findById(assignedToId).select('name').lean();
                await TaskAssignment.create({
                    companyId,
                    projectId,
                    taskId: task._id,
                    assignedToId,
                    assignedToName: assignedUser?.name || '',
                    assignedById: rule.createdBy,
                });
            }

            this.publishTaskCreated(companyId, String(rule.createdBy), task, project.name);
            await quotaReservation.commit();
            return task;
        } catch (error) {
            await quotaReservation.release();
            throw error;
        }
    }


    static async getTasksByProject(projectId: string, companyId: string, query: any = {}, userId?: string, role?: string) {
        if (!Types.ObjectId.isValid(projectId)) throw new Error('PROJECT_NOT_FOUND');
        const project = await Project.findOne({ _id: projectId, companyId }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        if (userId) {
            const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
            if (!canAccess) throw new Error('PERMISSION_DENIED');
            await TaskAccessService.check({ userId, companyId, role }, { project }, 'VIEW', true, "You're not a member of this project.", { projectAccess: true });
        }

        const page = Math.max(1, Number(query.page) || 1);
        // Capped so one request cannot pull an unbounded list; the web client pages through.
        const pageSize = Math.min(200, Math.max(1, Number(query.pageSize || query.limit) || 50));
        const skip = (page - 1) * pageSize;

        const isArchived = query.isArchived !== undefined
            ? (query.isArchived === 'true' || query.isArchived === true)
            : (query.archived !== undefined ? (query.archived === 'true' || query.archived === true) : false);

        const filter: any = { projectId, companyId };
        if (query.isArchived !== 'all' && query.archived !== 'all') {
            filter.isArchived = isArchived;
        }

        if (query.stageId) filter.stageId = query.stageId;
        if (query.statusId) filter.statusId = query.statusId;
        // Module filter: a module id, or "none" for tasks without a module.
        if (query.moduleId === 'none') filter.moduleId = null;
        else if (typeof query.moduleId === 'string' && Types.ObjectId.isValid(query.moduleId)) filter.moduleId = new Types.ObjectId(query.moduleId);
        if (query.priority) filter.priority = query.priority;
        if (query.assignedToId) filter.assignedToId = query.assignedToId;
        if (query.assignee) filter.assignedToId = query.assignee;
        if (query.sprintId !== undefined) {
            filter.sprintId = query.sprintId === 'null' || query.sprintId === null ? null : query.sprintId;
        }
        if (query.sprint !== undefined) {
            filter.sprintId = query.sprint === 'null' || query.sprint === null ? null : query.sprint;
        }
        if (query.releaseId !== undefined) {
            filter.releaseId = query.releaseId === 'null' || query.releaseId === null ? null : query.releaseId;
        }
        if (query.release !== undefined) {
            filter.releaseId = query.release === 'null' || query.release === null ? null : query.release;
        }
        if (query.dueDate) filter.dueDate = new Date(query.dueDate);
        if (query.isRecurring !== undefined) filter.isRecurring = query.isRecurring;
        if (typeof query.search === 'string' && query.search.trim()) {
            // Escaped: the search text is matched literally, not as a regex.
            const safe = query.search.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filter.title = { $regex: safe, $options: 'i' };
        }

        const [tasks, total] = await Promise.all([
            Task.find(filter)
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('stageId', 'name orderIndex')
                .populate('statusId', 'name')
                .populate('moduleId', 'name')
                .populate('templateId', 'name')
                .populate('sprintId', 'name status')
                .populate('releaseId', 'name version status')
                .sort({ orderIndex: 1, createdAt: -1 })
                .skip(skip)
                .limit(pageSize)
                .lean(),
            Task.countDocuments(filter)
        ]);

        const mapped = await this.withCapabilities(
            userId ? { userId, companyId, role } : null, project, tasks, tasks.map(t => this.mapTaskResponse(t, project.name))
        );

        return {
            tasks: mapped,
            pagination: {
                page,
                pageSize,
                total,
                totalPages: Math.ceil(total / pageSize)
            }
        };
    }

    // ─── Get Archived Tasks ───────────────────────────────────────────────────
    static async getArchivedTasks(companyId: string, userId: string, query: any = {}) {
        const page = Number(query.page) || 1;
        const pageSize = Number(query.pageSize || query.limit) || 50;
        const skip = (page - 1) * pageSize;

        const filter: any = { companyId, isArchived: true };

        if (query.projectId) {
            if (!Types.ObjectId.isValid(query.projectId)) throw new Error('PROJECT_NOT_FOUND');
            const project = await Project.findOne({ _id: query.projectId, companyId }).lean();
            if (!project) throw new Error('PROJECT_NOT_FOUND');

            const canAccess = await ProjectService.canAccessProject(companyId, userId, query.projectId);
            if (!canAccess) throw new Error('PERMISSION_DENIED');

            filter.projectId = query.projectId;
        } else {
            const accessibleIds = await ProjectService.getAccessibleProjectIds(companyId, userId);
            if (accessibleIds !== null) {
                filter.projectId = { $in: accessibleIds };
            }
        }

        if (query.stageId) filter.stageId = query.stageId;
        if (query.priority) filter.priority = query.priority;
        if (query.assignedToId) filter.assignedToId = query.assignedToId;
        if (query.search) filter.title = buildSearchRegex(query.search);

        const [tasks, total] = await Promise.all([
            Task.find(filter)
                .populate('projectId', 'name')
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('stageId', 'name orderIndex')
                .populate('statusId', 'name')
                .populate('moduleId', 'name')
                .populate('templateId', 'name')
                .sort({ updatedAt: -1, createdAt: -1 })
                .skip(skip)
                .limit(pageSize)
                .lean(),
            Task.countDocuments(filter)
        ]);

        const mapped = tasks.map(t => {
            const projectName = (t.projectId as any)?.name || 'Unknown Project';
            return this.mapTaskResponse(t, projectName);
        });

        return {
            tasks: mapped,
            pagination: {
                page,
                pageSize,
                total,
                totalPages: Math.ceil(total / pageSize)
            }
        };
    }

    // ─── Get Task by ID ───────────────────────────────────────────────────────
    static async getTaskById(taskId: string, companyId: string, userId?: string, role?: string) {
        const task = await Task.findOne({ _id: taskId, isArchived: false })
            .populate('assignedToId', 'name email avatar')
            .populate('createdBy', 'name email avatar')
            .populate('stageId', 'name orderIndex')
            .populate('statusId', 'name')
            .populate('moduleId', 'name')
            .populate('sprintId', 'name status')
            .populate('releaseId', 'name version status')
            .lean();
        if (!task) throw new Error('TASK_NOT_FOUND');

        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        // Only the project's members (and company admins) can open its tasks.
        if (userId && !(await ProjectService.canAccessProject(companyId, userId, String(task.projectId)))) {
            throw new Error('PERMISSION_DENIED');
        }
        if (userId) {
            await TaskAccessService.check({ userId, companyId, role }, { project, task }, 'VIEW', true, "You're not a member of this task's project.", { projectAccess: true });
        }

        const [mapped] = await this.withCapabilities(userId ? { userId, companyId, role } : null, project, [task], [this.mapTaskResponse(task, project.name)]);
        return mapped;
    }

    /**
     * Adds what this person may do with each task (`canEdit`, `canUpdateStatus`, `canAssign`,
     * `canDelete`, `canComment`). Off and shadow: today's answers. Enforce: rule task-write.
     */
    private static async withCapabilities<T extends object>(
        user: { userId: string; companyId: string; role?: string } | null,
        project: any,
        tasks: any[],
        mapped: T[]
    ): Promise<(T & Partial<TaskCapabilities>)[]> {
        if (!user) return mapped;
        const capabilities = await TaskAccessService.capabilitiesFor(user, project, tasks);
        return mapped.map((item, i) => ({ ...item, ...capabilities[i] }));
    }

    // ─── Update Task ──────────────────────────────────────────────────────────
    static async updateTask(
        taskId: string,
        data: any,
        companyId: string,
        userId: string,
        options: { role?: string; managerScopeChecked?: boolean } = {}
    ) {
        const task = await Task.findOne({ _id: taskId, isArchived: false });
        if (!task) throw new Error('TASK_NOT_FOUND');

        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        // What the change needs, from the fields it really changes (rule: task-write). The
        // Manager Workspace has already checked the manager's scope (TeamAccessService).
        if (!options.managerScopeChecked) {
            await TaskAccessService.check(
                { userId, companyId, role: options.role },
                { project, task },
                TaskAccessService.actionsForUpdate(task, data),
                true,
                'You do not have permission to change this task'
            );
        }

        const { isRecurring, recurrence, ...taskData } = data;

        // Project setting "Delivery date is required on tasks": it can be changed but not cleared.
        if ('deliveryDate' in taskData && !taskData.deliveryDate && !task.isRecurring) {
            const settings = await ProjectSettings.findOne({ projectId: task.projectId }).select('deliveryDateMandatory').lean();
            if (settings?.deliveryDateMandatory) {
                throw AppError.unprocessable('This project requires a delivery date on every task.', { code: 'DELIVERY_DATE_REQUIRED' });
            }
        }

        if (data.assignedToId) {
            const isOwner = project.createdById.toString() === data.assignedToId;
            const isInCharge = await ProjectInCharge.exists({ projectId: task.projectId, userId: data.assignedToId });
            const isMember = await ProjectTeamMember.exists({ projectId: task.projectId, userId: data.assignedToId });
            if (!isOwner && !isInCharge && !isMember) throw new Error('ASSIGNEE_NOT_IN_PROJECT');
        }

        if (taskData.templateId || recurrence?.templateId || taskData.isUseTemplate) {
            const hasTemplates = await EntitlementService.hasFeature(companyId, 'TASK_TEMPLATES');
            if (!hasTemplates) throw new Error('FEATURE_NOT_AVAILABLE');
        }

        let newRule: any = null;
        let createdNewRule = false;

        if (isRecurring !== undefined) {
            if (isRecurring === true && !task.isRecurring) {
                const hasRecurring = await EntitlementService.hasFeature(companyId, 'RECURRING_TASKS');
                if (!hasRecurring) throw new Error('FEATURE_NOT_AVAILABLE');

                newRule = new RecurringRule({
                    companyId,
                    projectId: task.projectId,
                    moduleId: (recurrence?.moduleId || taskData.moduleId) && (recurrence?.moduleId || taskData.moduleId) !== 'general'
                        ? (recurrence?.moduleId || taskData.moduleId)
                        : undefined,
                    createdBy: userId,
                    assignedToId: recurrence?.assignedToId || taskData.assignedToId || task.assignedToId,
                    title: taskData.title || task.title,
                    priority: taskData.priority || task.priority,
                    taskType: taskData.taskType || task.taskType,
                    criticality: taskData.criticality || task.criticality,
                    estimatedTime: taskData.estimatedTime || task.estimatedTime,
                    notes: recurrence?.notes ?? taskData.notes,
                    attachments: recurrence?.attachments ?? [],
                    checklist: recurrence?.checklist ?? [],
                    pattern: recurrence?.pattern || 'WEEKLY',
                    repeatEvery: recurrence?.repeatEvery ?? 1,
                    daysOfWeek: recurrence?.daysOfWeek,
                    dayOfMonth: recurrence?.dayOfMonth,
                    startDateTime: recurrence?.startDateTime ? new Date(recurrence.startDateTime) : new Date(),
                    endDateTime: recurrence?.endDateTime ? new Date(recurrence.endDateTime) : undefined,
                    // This existing task counts as the first occurrence.
                    occurrenceCount: 1,
                    lastGeneratedAt: new Date(),
                });
                this.refreshRuleSchedule(newRule);
                task.isRecurring = true;
                task.recurringRuleId = newRule._id as Types.ObjectId;
                createdNewRule = true;

            } else if (isRecurring === false && task.isRecurring) {
                if (task.recurringRuleId) {
                    await RecurringRule.updateOne({ _id: task.recurringRuleId }, { isActive: false });
                }
                task.isRecurring = false;
                task.recurringRuleId = null as any;
            }
        }

        // Update existing rule fields
        if (recurrence && task.isRecurring && task.recurringRuleId && !createdNewRule) {
            const existingRule = await RecurringRule.findOne({ _id: task.recurringRuleId });
            if (existingRule) {
                const pick = (a: any, b: any) => (a !== undefined ? a : b);
                Object.assign(existingRule, {
                    pattern: pick(recurrence.pattern, existingRule.pattern),
                    repeatEvery: pick(recurrence.repeatEvery, existingRule.repeatEvery),
                    daysOfWeek: pick(recurrence.daysOfWeek, existingRule.daysOfWeek),
                    dayOfMonth: pick(recurrence.dayOfMonth, existingRule.dayOfMonth),
                    startDateTime: recurrence.startDateTime ? new Date(recurrence.startDateTime) : existingRule.startDateTime,
                    endDateTime: recurrence.endDateTime ? new Date(recurrence.endDateTime) : existingRule.endDateTime,
                    notes: pick(recurrence.notes, existingRule.notes),
                    attachments: pick(recurrence.attachments, existingRule.attachments),
                    checklist: pick(recurrence.checklist, existingRule.checklist),
                    assignedToId: pick(recurrence.assignedToId, existingRule.assignedToId),
                    moduleId: pick(recurrence.moduleId, existingRule.moduleId)
                });
                this.refreshRuleSchedule(existingRule);
                await existingRule.save();
            }
        }

        const previousAssigneeId = task.assignedToId ? String(task.assignedToId) : null;
        const previousReleaseId = task.releaseId ? String(task.releaseId) : null;
        const previousStageId = task.stageId ? String(task.stageId) : null;
        const previousProgress = task.progress ?? 0;
        Object.assign(task, taskData);

        // Moving a task to a "Completed" stage finishes it (100%), the same as dropping it in the
        // sprint board's Completed column, so sprints and releases count it as done. Moving it out
        // of a completed stage reopens it. A progress the user changed in the same edit wins.
        const progressChanged = taskData.progress !== undefined && Number(taskData.progress) !== previousProgress;
        if (taskData.stageId && String(taskData.stageId) !== previousStageId && !progressChanged) {
            const [newStage, oldStage] = await Promise.all([
                Stage.findById(taskData.stageId).select('name').lean(),
                previousStageId ? Stage.findById(previousStageId).select('name').lean() : null,
            ]);
            const isDoneName = (name?: string) => /^(completed|done)$/i.test((name || '').trim());
            if (isDoneName((newStage as any)?.name)) {
                task.progress = 100;
                task.completedDate = new Date();
            } else if (isDoneName((oldStage as any)?.name) && task.progress === 100) {
                task.progress = 50;
                task.completedDate = undefined;
            }
        }

        if (createdNewRule) {
            const session = await mongoose.startSession();
            session.startTransaction();
            try {
                await newRule.save({ session });
                await task.save({ session });
                await session.commitTransaction();
            } catch (error) {
                await session.abortTransaction();
                throw error;
            } finally {
                session.endSession();
            }
        } else {
            await task.save();
        }

        // A finished, reopened, added or removed task can change whether its release is ready to ship.
        {
            const { ReleaseService } = await import('../releases/release.service.js');
            const releaseIds = new Set([previousReleaseId, task.releaseId ? String(task.releaseId) : null].filter(Boolean) as string[]);
            for (const rid of releaseIds) {
                await ReleaseService.syncReadiness(companyId, String(task.projectId), rid, userId).catch(() => {});
            }
        }

        // Reassignment used to be silent: tell the new assignee (not when assigning yourself).
        const newAssigneeId = task.assignedToId ? String(task.assignedToId) : null;
        if (newAssigneeId && newAssigneeId !== previousAssigneeId && newAssigneeId !== userId) {
            NotificationEventBus.getInstance().publish({
                type: 'TASK_ASSIGNED',
                companyId,
                actorId: userId,
                recipientIds: [newAssigneeId],
                entityId: String(task._id),
                entityType: 'TASK',
                projectId: String(task.projectId),
                taskId: String(task._id),
                metadata: {
                    taskName: task.title,
                    taskTitle: task.title,
                    taskNumber: task.taskNumber || '',
                    projectName: (project as any).name,
                },
            });
        }

        return task;
    }

    /** Ends any running/paused time-tracking sessions on a task (used by archive and delete). */
    private static async stopActiveTracking(taskId: string, companyId: string) {
        const now = new Date();
        const sessions = await TimeTracking.find({
            taskId,
            companyId,
            state: { $in: [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD] }
        });
        for (const session of sessions) {
            const originalState = session.state;
            const activeInterval = session.intervals[session.intervals.length - 1];
            if (activeInterval && !activeInterval.endedAt) {
                activeInterval.endedAt = now;
                if (originalState === TrackingState.TRACKING) {
                    const workedDuration = Math.floor((now.getTime() - activeInterval.startedAt.getTime()) / 1000);
                    session.workedSeconds += Math.max(0, workedDuration);
                }
            }
            session.state = TrackingState.CANCELLED;
            session.endedAt = now;
            await session.save();
        }
    }

    // ─── Soft Delete Task ─────────────────────────────────────────────────────
    /**
     * Only the task's creator or a company admin may delete it, and a reason is
     * required. The task is hidden everywhere (soft delete plugin) and a company
     * admin can restore it from Settings → Deleted Items.
     */
    static async deleteTask(taskId: string, companyId: string, actor: { userId: string; role: string }, rawReason: unknown) {
        if (!Types.ObjectId.isValid(taskId)) throw new Error('TASK_NOT_FOUND');
        const reason = requireDeleteReason(rawReason);

        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) throw new Error('TASK_NOT_FOUND');
        const project = await Project.findOne({ _id: task.projectId, companyId }).select('name').lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        // Today: the creator or a company admin. Rule task-write: also TASK_DELETE with a relationship to the project.
        const deletableToday = isCompanyAdminRole(actor.role) || String(task.createdBy) === actor.userId;
        await TaskAccessService.check(
            { userId: actor.userId, companyId, role: actor.role },
            () => TaskAccessService.loadTask(task._id),
            'DELETE',
            deletableToday,
            TaskAccessService.mode() === 'enforce'
                ? 'You do not have permission to delete this task.'
                : 'Only the person who created this task or a company admin can delete it.'
        );

        await this.stopActiveTracking(taskId, companyId);
        if (task.recurringRuleId) {
            await RecurringRule.updateOne({ _id: task.recurringRuleId }, { isActive: false });
        }

        task.deletedAt = new Date();
        task.deletedById = new Types.ObjectId(actor.userId);
        task.deleteReason = reason;
        task.isArchived = true;
        task.isActive = false;
        await task.save();

        await DeletionLogService.record({
            companyId,
            entityType: 'TASK',
            entityId: taskId,
            entityName: task.taskNumber ? `${task.taskNumber} · ${task.title}` : task.title,
            projectId: String(task.projectId),
            projectName: (project as any).name,
            actor,
            reason,
        });
        return true;
    }

    // ─── Archive Task ─────────────────────────────────────────────────────────
    static async archiveTask(taskId: string, companyId: string, userId: string) {
        if (!Types.ObjectId.isValid(taskId)) throw new Error('TASK_NOT_FOUND');

        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) throw new Error('TASK_NOT_FOUND');
        if (task.isArchived) throw new Error('TASK_ALREADY_ARCHIVED');

        const project = await Project.findOne({ _id: task.projectId, companyId }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        const canAccess = await ProjectService.canAccessProject(companyId, userId, task.projectId.toString());
        if (!canAccess) throw new Error('PERMISSION_DENIED');
        await TaskAccessService.check({ userId, companyId }, { project, task }, 'EDIT', true, 'You do not have permission to archive this task');

        // Stop active time tracking sessions
        await this.stopActiveTracking(taskId, companyId);

        if (task.recurringRuleId) {
            await RecurringRule.updateOne({ _id: task.recurringRuleId }, { isActive: false });
        }

        task.isArchived = true;
        task.isActive = false;
        await task.save();

        await TaskActivity.create({
            companyId,
            projectId: task.projectId,
            taskId: task._id,
            userId,
            type: ActivityType.SYSTEM,
            content: 'Task was archived'
        });

        await task.populate([
            { path: 'assignedToId', select: 'name email avatar' },
            { path: 'createdBy', select: 'name email avatar' },
            { path: 'stageId', select: 'name orderIndex' },
            { path: 'statusId', select: 'name' },
            { path: 'moduleId', select: 'name' },
            { path: 'templateId', select: 'name' }
        ]);

        return {
            id: task._id.toString(),
            message: 'Task archived successfully',
            task: this.mapTaskResponse(task, project.name)
        };
    }

    // ─── Unarchive Task ───────────────────────────────────────────────────────
    static async unarchiveTask(taskId: string, companyId: string, userId: string) {
        if (!Types.ObjectId.isValid(taskId)) throw new Error('TASK_NOT_FOUND');

        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) throw new Error('TASK_NOT_FOUND');
        if (!task.isArchived) throw new Error('TASK_NOT_ARCHIVED');

        const project = await Project.findOne({ _id: task.projectId, companyId }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        const canAccess = await ProjectService.canAccessProject(companyId, userId, task.projectId.toString());
        if (!canAccess) throw new Error('PERMISSION_DENIED');
        await TaskAccessService.check({ userId, companyId }, { project, task }, 'EDIT', true, 'You do not have permission to restore this task');

        // Enforce task quota before unarchiving
        await SubscriptionQuotaService.assertQuota(companyId, 'tasks', 1, { projectId: String(task.projectId) });

        task.isArchived = false;
        task.isActive = true;
        await task.save();

        await TaskActivity.create({
            companyId,
            projectId: task.projectId,
            taskId: task._id,
            userId,
            type: ActivityType.SYSTEM,
            content: 'Task was unarchived'
        });

        await task.populate([
            { path: 'assignedToId', select: 'name email avatar' },
            { path: 'createdBy', select: 'name email avatar' },
            { path: 'stageId', select: 'name orderIndex' },
            { path: 'statusId', select: 'name' },
            { path: 'moduleId', select: 'name' },
            { path: 'templateId', select: 'name' }
        ]);

        return {
            id: task._id.toString(),
            message: 'Task unarchived successfully',
            task: this.mapTaskResponse(task, project.name)
        };
    }

    // ─── Cancel Task ──────────────────────────────────────────────────────────
    static async cancelTask(taskId: string, companyId: string, userId: string, reason?: string) {
        const task = await Task.findOne({ _id: taskId, companyId, isArchived: false });
        if (!task) throw new Error('TASK_NOT_FOUND');

        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        await TaskAccessService.check({ userId, companyId }, { project, task }, 'EDIT', true, 'You do not have permission to cancel this task');

        const cancelledStatus = await Status.findOne({ companyId, name: { $regex: /^cancelled$/i } }).lean();
        if (cancelledStatus) {
            task.statusId = cancelledStatus._id;
        }

        const cancelledStage = await Stage.findOne({ projectId: task.projectId, name: { $regex: /^cancelled$/i } }).lean();
        if (cancelledStage) {
            task.stageId = cancelledStage._id;
        }

        const now = new Date();
        const sessions = await TimeTracking.find({
            taskId,
            companyId,
            state: { $in: [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD] }
        });

        for (const session of sessions) {
            const originalState = session.state;
            const activeInterval = session.intervals[session.intervals.length - 1];
            if (activeInterval && !activeInterval.endedAt) {
                activeInterval.endedAt = now;
                if (originalState === TrackingState.TRACKING) {
                    const workedDuration = Math.floor((now.getTime() - activeInterval.startedAt.getTime()) / 1000);
                    session.workedSeconds += Math.max(0, workedDuration);
                }
            }
            session.state = TrackingState.CANCELLED;
            session.endedAt = now;
            await session.save();
        }

        await task.save();

        await TaskActivity.create({
            companyId,
            projectId: task.projectId,
            taskId: task._id,
            userId,
            type: ActivityType.TASK_CANCELLED,
            content: reason ? `Task cancelled. Reason: ${reason}` : 'Task cancelled.'
        });

        return task;
    }

    // ─── Recurrence Management ────────────────────────────────────────────────
    static async getTaskRecurrence(taskId: string, companyId: string, userId?: string) {
        const task = await Task.findOne({ _id: taskId, isArchived: false }).lean();
        if (!task) throw new Error('TASK_NOT_FOUND');
        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        if (userId) await TaskAccessService.check({ userId, companyId }, { project, task }, 'VIEW', true, "You're not a member of this task's project.");
        if (!task.recurringRuleId) return null;
        return RecurringRule.findOne({ _id: task.recurringRuleId }).lean();
    }

    static async updateTaskRecurrence(taskId: string, recurrence: any, companyId: string, userId?: string) {
        const task = await Task.findOne({ _id: taskId, isArchived: false }).lean();
        if (!task) throw new Error('TASK_NOT_FOUND');
        if (!task.isRecurring || !task.recurringRuleId) throw new Error('NOT_RECURRING');
        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        if (userId) await TaskAccessService.check({ userId, companyId }, { project, task }, 'EDIT', true, 'You do not have permission to change how this task repeats');
        const rule = await RecurringRule.findOne({ _id: task.recurringRuleId });
        if (!rule) throw new Error('RULE_NOT_FOUND');

        const pick = (a: any, b: any) => (a !== undefined ? a : b);
        Object.assign(rule, {
            pattern: pick(recurrence.pattern, rule.pattern),
            repeatEvery: pick(recurrence.repeatEvery, rule.repeatEvery),
            daysOfWeek: pick(recurrence.daysOfWeek, rule.daysOfWeek),
            dayOfMonth: pick(recurrence.dayOfMonth, rule.dayOfMonth),
            startDateTime: recurrence.startDateTime ? new Date(recurrence.startDateTime) : rule.startDateTime,
            endDateTime: recurrence.endDateTime ? new Date(recurrence.endDateTime) : rule.endDateTime,
            maxOccurrences: pick(recurrence.maxOccurrences, rule.maxOccurrences),
            notes: pick(recurrence.notes, rule.notes),
            attachments: pick(recurrence.attachments, rule.attachments),
            checklist: pick(recurrence.checklist, rule.checklist),
            assignedToId: pick(recurrence.assignedToId, rule.assignedToId),
            moduleId: pick(recurrence.moduleId, rule.moduleId)
        });
        this.refreshRuleSchedule(rule);
        await rule.save();
        return rule;
    }

    /**
     * Recomputes when the scheduler should create the next task after the rule's timing changed.
     * Never schedules in the past (no flood of catch-up tasks), and turns the rule off once it has ended.
     */
    static refreshRuleSchedule(rule: any) {
        const from = new Date(Math.max(
            new Date(rule.startDateTime).getTime(),
            rule.lastGeneratedAt ? new Date(rule.lastGeneratedAt).getTime() : 0,
            Date.now()
        ));
        const next = computeNextOccurrence(rule, from);
        rule.nextOccurrence = next ?? undefined;
        rule.isActive = !!next;
    }

    static async deleteTaskRecurrence(taskId: string, companyId: string, userId?: string) {
        const task = await Task.findOne({ _id: taskId, isArchived: false });
        if (!task) throw new Error('TASK_NOT_FOUND');
        const project = await Project.findOne({ _id: task.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        if (userId) await TaskAccessService.check({ userId, companyId }, { project, task }, 'EDIT', true, 'You do not have permission to change how this task repeats');
        if (task.recurringRuleId) {
            await RecurringRule.updateOne({ _id: task.recurringRuleId }, { isActive: false });
        }
        task.isRecurring = false;
        task.recurringRuleId = null as any;
        await task.save();
        return true;
    }

    // ─── Atomic Item Number Generator ─────────────────────────────────────────
    private static async getNextItemNumber(projectId: string): Promise<number> {
        const settings = await ProjectSettings.findOneAndUpdate(
            { projectId },
            { $inc: { lastTaskItemNumber: 1 } },
            { returnDocument: 'after', upsert: true }
        );
        return settings.lastTaskItemNumber;
    }

    // ─── Reopen Task ──────────────────────────────────────────────────────────
    /**
     * Reopens a completed task by creating a new task that references the original.
     * Only available when the task's current stage is named "Completed".
     * The assignee must be a member of the project.
     */
    static async reopenTask(
        taskId: string,
        data: { reopenReason: string; assignedToId?: string },
        companyId: string,
        userId: string
    ) {
        // 1. Load the original task
        const originalTask = await Task.findOne({ _id: taskId, companyId, isArchived: false })
            .populate('stageId', 'name')
            .populate('statusId', 'name')
            .lean();
        if (!originalTask) throw new Error('TASK_NOT_FOUND');

        // 2. Validate project
        const project = await Project.findOne({ _id: originalTask.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        // Reopening edits the task; reopening it for someone else also assigns it (rule: task-write).
        const reassigns = !!data.assignedToId && String(data.assignedToId) !== String(originalTask.assignedToId ?? '');
        await TaskAccessService.check(
            { userId, companyId }, { project, task: originalTask }, reassigns ? ['EDIT', 'ASSIGN'] : 'EDIT', true,
            'You do not have permission to reopen this task'
        );

        // 3. Task must be in "Completed" or "Cancelled" state
        const stageName = (originalTask.stageId as any)?.name || '';
        const statusName = (originalTask.statusId as any)?.name || '';

        const trackingSession = await TimeTracking.findOne({ taskId, companyId }).sort({ updatedAt: -1 }).lean();
        const trackingState = trackingSession?.state;

        const isCompleted =
            Boolean(stageName.match(/completed/i)) ||
            Boolean(statusName.match(/completed/i)) ||
            trackingState === TrackingState.COMPLETED ||
            Boolean(originalTask.completedDate);

        const isCancelled =
            Boolean(stageName.match(/cancelled/i)) ||
            Boolean(statusName.match(/cancelled/i)) ||
            trackingState === TrackingState.CANCELLED;

        if (!isCompleted && !isCancelled) {
            throw new Error('TASK_NOT_COMPLETED_OR_CANCELLED');
        }

        // 4. Validate assignee is a project member (if provided)
        const assignedToId = data.assignedToId;
        if (assignedToId) {
            const isOwner = project.createdById.toString() === assignedToId;
            const isInCharge = await ProjectInCharge.exists({ projectId: originalTask.projectId, userId: assignedToId });
            const isMember = await ProjectTeamMember.exists({ projectId: originalTask.projectId, userId: assignedToId });
            if (!isOwner && !isInCharge && !isMember) throw new Error('ASSIGNEE_NOT_IN_PROJECT');
        }

        // 4b. Enforce Task Quota
        const quotaReservation = await SubscriptionQuotaService.reserveQuota(companyId, 'tasks', 1, { projectId: String(originalTask.projectId) });

        try {
            // 5. Generate a new task number
            const itemNumber = await this.getNextItemNumber(String(originalTask.projectId));
            const taskNumber = String(itemNumber).padStart(3, '0');

            // 6. Resolve the default "New" / initial stage for the project
            const defaultStage = await Stage.findOne({ projectId: originalTask.projectId, isDefault: true }).lean();

            // 7. Resolve the initial status
            const defaultStatus = await Status.findOne({ companyId, isMaster: true, orderIndex: 1 }).lean();

            // 8. Create the reopened task
            const reopenedTask = await Task.create({
                companyId,
                projectId: originalTask.projectId,
                moduleId: originalTask.moduleId,
                title: originalTask.title,
                ticketId: originalTask.ticketId,
                taskType: originalTask.taskType,
                criticality: originalTask.criticality,
                priority: originalTask.priority,
                tags: originalTask.tags,
                estimatedTime: originalTask.estimatedTime,
                // Stage: go back to the default ("New") stage
                stageId: defaultStage?._id,
                // Status: back to the first status (orderIndex 1 = "New")
                statusId: defaultStatus?._id,
                createdBy: userId,
                assignedToId: assignedToId || originalTask.assignedToId,
                itemNumber,
                taskNumber,
                // Reopen tracking
                isReopen: true,
                reopenedFromTaskId: originalTask._id,
                reopenedFromTaskNumber: originalTask.taskNumber,
                reopenReason: data.reopenReason,
                isRecurring: false,
                isUseTemplate: false
            });

            // 9. Track assignment history
            const effectiveAssigneeId = assignedToId || (originalTask.assignedToId ? String(originalTask.assignedToId) : null);
            if (effectiveAssigneeId) {
                const assignedUser = await User.findById(effectiveAssigneeId).lean();
                if (assignedUser) {
                    await TaskAssignment.create({
                        companyId,
                        projectId: originalTask.projectId,
                        taskId: reopenedTask._id,
                        assignedToId: effectiveAssigneeId,
                        assignedToName: assignedUser.name || '',
                        assignedById: userId
                    });
                }
            }

            // 10. Load and return the full task
            const loadedTask = await Task.findById(reopenedTask._id)
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('stageId', 'name orderIndex')
                .populate('statusId', 'name')
                .populate('moduleId', 'name')
                .lean();

            await quotaReservation.commit();

            // Trigger Reopened Task Compliance Escalation
            const responsibleEmployeeId = originalTask.assignedToId?.toString() || originalTask.createdBy?.toString();
            if (responsibleEmployeeId) {
                EscalationEngine.getInstance().publishEvent({
                    companyId,
                    employeeId: responsibleEmployeeId,
                    category: EscalationCategory.REOPENED_TASK,
                    sourceModule: EscalationSourceModule.TASKS,
                    sourceRecordId: originalTask._id.toString(),
                    eventTimestamp: new Date(),
                    expectedValue: 'Delivered Task',
                    actualValue: `Reopened: ${data.reopenReason}`,
                    violationDuration: 1,
                    metadata: {
                        originalTaskId: originalTask._id.toString(),
                        originalTaskNumber: originalTask.taskNumber,
                        newTaskId: reopenedTask._id.toString(),
                        newTaskNumber: reopenedTask.taskNumber,
                        reopenReason: data.reopenReason,
                    },
                    idempotencyKey: `task_reopened_${reopenedTask._id.toString()}`,
                }).catch(() => {});
            }

            return {
                id: loadedTask!._id,
                taskNumber: loadedTask!.taskNumber,
                reopenedFromTaskId: originalTask._id,
                reopenedFromTaskNumber: originalTask.taskNumber,
                isReopen: true,
                status: 1,
                statusName: 'Reopened',
                stageId: (loadedTask!.stageId as any)?._id || null,
                reopenReason: data.reopenReason,
                removedFromDelivery: false,
                message: 'Task reopened successfully',
                task: this.mapTaskResponse(loadedTask, project.name)
            };
        } catch (err) {
            await quotaReservation.release();
            throw err;
        }
    }

    // ─── Get Project Members (for reopen assignment) ───────────────────────────
    static async getProjectMembers(projectId: string, companyId: string, userId?: string) {
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');
        if (userId) await TaskAccessService.check({ userId, companyId }, { project }, 'VIEW', true, "You're not a member of this project.");

        const teamMembers = await ProjectTeamMember.find({ projectId })
            .populate('userId', 'name email avatar')
            .lean();
        const inCharges = await ProjectInCharge.find({ projectId })
            .populate('userId', 'name email avatar')
            .lean();

        const members: any[] = [];
        const seen = new Set<string>();

        const push = (user: any, role: string) => {
            const uid = user?._id?.toString();
            if (!uid || seen.has(uid)) return;
            seen.add(uid);
            members.push({
                id: uid,
                fullName: user?.name || '',
                email: user?.email || '',
                avatar: user?.avatar || null,
                role
            });
        };

        for (const ic of inCharges) push(ic.userId, 'Manager');
        for (const tm of teamMembers) push(tm.userId, 'Member');

        // Include project owner
        const ownerUid = project.createdById?.toString();
        if (ownerUid && !seen.has(ownerUid)) {
            members.unshift({ id: ownerUid, fullName: 'Project Owner', role: 'Owner', email: '', avatar: null });
        }

        return members;
    }

    // ─── Assign Task to Sprint ────────────────────────────────────────────────
    static async assignTaskSprint(
        projectId: string,
        taskId: string,
        sprintId: string | null,
        companyId: string,
        userId: string
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to modify tasks in this project');

        const task = await Task.findOne({ _id: taskId, projectId, companyId });
        if (!task) throw AppError.notFound('Task not found');
        await TaskAccessService.check(
            { userId, companyId }, () => TaskAccessService.loadTask(task._id), 'EDIT', true, 'You do not have permission to plan this task'
        );

        let sprintName = '';
        const previousSprintId = task.sprintId?.toString();

        if (sprintId) {
            if (!Types.ObjectId.isValid(sprintId)) throw AppError.badRequest('Invalid sprintId');
            const sprint = await Sprint.findOne({ _id: sprintId, projectId, companyId }).lean();
            if (!sprint) throw AppError.notFound('Sprint not found in this project');

            if (sprint.status === 'COMPLETED' || sprint.status === 'CANCELLED') {
                throw AppError.badRequest(`Cannot assign tasks to a ${sprint.status.toLowerCase()} sprint`);
            }

            sprintName = sprint.name;
            task.sprintId = new Types.ObjectId(sprintId);
        } else {
            task.sprintId = null;
        }

        await task.save();

        const project = await Project.findById(projectId).select('name').lean();
        const loadedTask = await Task.findById(task._id)
            .populate('assignedToId', 'name email avatar')
            .populate('createdBy', 'name email avatar')
            .populate('stageId', 'name orderIndex')
            .populate('statusId', 'name')
            .populate('moduleId', 'name')
            .populate('templateId', 'name')
            .populate('sprintId', 'name status')
            .populate('releaseId', 'name version status')
            .lean();

        const action = !sprintId
            ? AuditAction.TASK_REMOVED_FROM_SPRINT
            : (previousSprintId && previousSprintId !== sprintId ? AuditAction.TASK_MOVED_TO_SPRINT : AuditAction.TASK_ASSIGNED_TO_SPRINT);

        AuditLogService.log({
            action,
            actorId: userId,
            companyId,
            metadata: { projectId, taskId, sprintId, previousSprintId },
            description: sprintId
                ? `Task "${task.title}" was assigned to sprint "${sprintName}"`
                : `Task "${task.title}" was removed from sprint`,
        });

        NotificationEventBus.getInstance().publish({
            type: sprintId ? 'TASK_ADDED_TO_SPRINT' : 'TASK_REMOVED_FROM_SPRINT',
            companyId,
            actorId: userId,
            projectId,
            taskId,
            entityId: sprintId || taskId,
            entityType: 'SPRINT',
            metadata: {
                taskName: task.title,
                sprintName,
                projectId,
            },
        });

        return this.mapTaskResponse(loadedTask, project?.name || '');
    }

    // ─── Assign Task to Release ───────────────────────────────────────────────
    static async assignTaskRelease(
        projectId: string,
        taskId: string,
        releaseId: string | null,
        companyId: string,
        userId: string
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to modify tasks in this project');

        const task = await Task.findOne({ _id: taskId, projectId, companyId });
        if (!task) throw AppError.notFound('Task not found');
        await TaskAccessService.check(
            { userId, companyId }, () => TaskAccessService.loadTask(task._id), 'EDIT', true, 'You do not have permission to plan this task'
        );

        let releaseName = '';
        if (releaseId) {
            if (!Types.ObjectId.isValid(releaseId)) throw AppError.badRequest('Invalid releaseId');
            const release = await Release.findOne({ _id: releaseId, projectId, companyId }).lean();
            if (!release) throw AppError.notFound('Release not found in this project');

            if (release.status === 'RELEASED') {
                throw AppError.conflict('Cannot assign tasks to an already released version');
            }
            if (release.status === 'CANCELLED') {
                throw AppError.badRequest('Cannot assign tasks to a cancelled release');
            }

            releaseName = release.name;
            task.releaseId = new Types.ObjectId(releaseId);
        } else {
            task.releaseId = null;
        }

        await task.save();

        const project = await Project.findById(projectId).select('name').lean();
        const loadedTask = await Task.findById(task._id)
            .populate('assignedToId', 'name email avatar')
            .populate('createdBy', 'name email avatar')
            .populate('stageId', 'name orderIndex')
            .populate('statusId', 'name')
            .populate('moduleId', 'name')
            .populate('templateId', 'name')
            .populate('sprintId', 'name status')
            .populate('releaseId', 'name version status')
            .lean();

        AuditLogService.log({
            action: releaseId ? AuditAction.TASK_ASSIGNED_TO_RELEASE : AuditAction.TASK_REMOVED_FROM_RELEASE,
            actorId: userId,
            companyId,
            metadata: { projectId, taskId, releaseId },
            description: releaseId
                ? `Task "${task.title}" was assigned to release "${releaseName}"`
                : `Task "${task.title}" was removed from release`,
        });

        if (releaseId) {
            NotificationEventBus.getInstance().publish({
                type: 'TASK_ADDED_TO_RELEASE',
                companyId,
                actorId: userId,
                projectId,
                taskId,
                entityId: releaseId,
                entityType: 'RELEASE',
                metadata: {
                    taskName: task.title,
                    releaseName,
                    projectId,
                },
            });
        }

        return this.mapTaskResponse(loadedTask, project?.name || '');
    }

    // ─── Assign Task to Sprint & Release ──────────────────────────────────────
    static async assignTaskSprintAndRelease(
        projectId: string,
        taskId: string,
        sprintId: string | null | undefined,
        releaseId: string | null | undefined,
        companyId: string,
        userId: string
    ) {
        const canAccess = await ProjectService.canAccessProject(companyId, userId, projectId);
        if (!canAccess) throw AppError.forbidden('You do not have permission to modify tasks in this project');

        const task = await Task.findOne({ _id: taskId, projectId, companyId });
        if (!task) throw AppError.notFound('Task not found');
        await TaskAccessService.check(
            { userId, companyId }, () => TaskAccessService.loadTask(task._id), 'EDIT', true, 'You do not have permission to plan this task'
        );

        if (sprintId !== undefined) {
            if (sprintId) {
                if (!Types.ObjectId.isValid(sprintId)) throw AppError.badRequest('Invalid sprintId');
                const sprint = await Sprint.findOne({ _id: sprintId, projectId, companyId }).lean();
                if (!sprint) throw AppError.notFound('Sprint not found in this project');

                if (sprint.status === 'COMPLETED' || sprint.status === 'CANCELLED') {
                    throw AppError.badRequest(`Cannot assign tasks to a ${sprint.status.toLowerCase()} sprint`);
                }

                task.sprintId = new Types.ObjectId(sprintId);
            } else {
                task.sprintId = null;
            }
        }

        if (releaseId !== undefined) {
            if (releaseId) {
                if (!Types.ObjectId.isValid(releaseId)) throw AppError.badRequest('Invalid releaseId');
                const release = await Release.findOne({ _id: releaseId, projectId, companyId }).lean();
                if (!release) throw AppError.notFound('Release not found in this project');

                if (release.status === 'RELEASED') {
                    throw AppError.conflict('Cannot assign tasks to an already released version');
                }
                if (release.status === 'CANCELLED') {
                    throw AppError.badRequest('Cannot assign tasks to a cancelled release');
                }

                task.releaseId = new Types.ObjectId(releaseId);
            } else {
                task.releaseId = null;
            }
        }

        await task.save();

        const project = await Project.findById(projectId).select('name').lean();
        const loadedTask = await Task.findById(task._id)
            .populate('assignedToId', 'name email avatar')
            .populate('createdBy', 'name email avatar')
            .populate('stageId', 'name orderIndex')
            .populate('statusId', 'name')
            .populate('moduleId', 'name')
            .populate('templateId', 'name')
            .populate('sprintId', 'name status')
            .populate('releaseId', 'name version status')
            .lean();

        return this.mapTaskResponse(loadedTask, project?.name || '');
    }
}
