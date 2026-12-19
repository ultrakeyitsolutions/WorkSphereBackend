import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { ManagerAccessScope, TeamAccessService } from './team-access.service';
import { Task } from '../../tasks/task.model';
import { TaskAssignment } from '../../tasks/task-assignment.model';
import { TaskActivity, ActivityType } from '../../task-activities/task-activity.model';
import { Project } from '../../companyadmin/projects/project.model';
import { User } from '../../users/user.model';
import { TaskService } from '../../tasks/task.service';
import { NotificationEventBus } from '../../notifications/notification.event-bus';
import { buildManagerAnalyticsContext, classifyTask, addDaysYmd } from './manager-analytics.context';
import { TaskFilter } from '../../dashboard/utils/dashboard-metrics';

export class ManagerTaskService {
    /**
     * Get tasks with comprehensive filtering strictly within manager's scope.
     * Uses the same task definitions as the manager dashboard (see manager-analytics.context.ts).
     */
    public static async getTasks(
        scope: ManagerAccessScope,
        query: {
            page?: number;
            limit?: number;
            teamId?: string;
            projectId?: string;
            employeeId?: string;
            statusId?: string;
            priority?: string;
            /** open | completed | overdue | blocked | due_today | due_week | unassigned */
            state?: string;
            isOverdue?: boolean;
            isBlocked?: boolean;
            isReopened?: boolean;
            search?: string;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
        }
    ) {
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
        const skip = (page - 1) * limit;

        // Team / employee / project filters are validated against the manager's scope here.
        const ctx = await buildManagerAnalyticsContext(scope, {
            teamId: query.teamId || undefined,
            employeeId: query.employeeId || undefined,
            projectId: query.projectId || undefined,
        });
        const S = ctx.statuses;
        const and: Record<string, unknown>[] = [...((ctx.taskFilter.$and as Record<string, unknown>[]) || [])];

        // Tasks the manager created themselves stay visible in the unfiltered list.
        if (!query.teamId && !query.employeeId && !query.projectId) {
            and.splice(0, 1, {
                $or: [
                    { projectId: { $in: ctx.projectIds } },
                    { assignedToId: { $in: ctx.employeeIds } },
                    { createdBy: scope.managerId },
                ],
            });
        }

        if (query.statusId) {
            if (!Types.ObjectId.isValid(query.statusId)) throw AppError.badRequest('Invalid statusId');
            and.push({ statusId: new Types.ObjectId(query.statusId) });
        }

        if (query.priority) {
            const priority = String(query.priority).toUpperCase();
            if (!['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(priority)) throw AppError.badRequest('Invalid priority');
            and.push({ priority });
        }

        if (query.isReopened) and.push({ isReopen: true });

        // Due-day boundaries in the company timezone. Due dates are stored as UTC midnight
        // for date-only values, so "before today" means before today's UTC midnight.
        const todayStartUtc = new Date(`${ctx.todayYmd}T00:00:00.000Z`);
        const tomorrowStartUtc = new Date(`${addDaysYmd(ctx.todayYmd, 1)}T00:00:00.000Z`);
        const weekEndUtc = new Date(`${addDaysYmd(ctx.todayYmd, 8)}T00:00:00.000Z`);
        const dueBetween = (from: Date | null, to: Date) => {
            const range: Record<string, Date> = { $lt: to };
            if (from) range.$gte = from;
            return { $or: [{ dueDate: range }, { dueDate: null, deliveryDate: range }] };
        };

        const state = query.isOverdue ? 'overdue' : query.isBlocked ? 'blocked' : String(query.state || '').toLowerCase();
        const open = TaskFilter.open(S);
        switch (state) {
            case '':
            case 'all':
                and.push(TaskFilter.notCancelled(S));
                break;
            case 'open':
                and.push(open);
                break;
            case 'completed':
                and.push(TaskFilter.completed(S));
                break;
            case 'overdue':
                and.push(open, dueBetween(null, todayStartUtc));
                break;
            case 'blocked':
                and.push(open, { statusId: { $in: S.blockedIds } });
                break;
            case 'due_today':
                and.push(open, dueBetween(todayStartUtc, tomorrowStartUtc));
                break;
            case 'due_week':
                and.push(open, dueBetween(todayStartUtc, weekEndUtc));
                break;
            case 'unassigned':
                and.push(open, { assignedToId: null });
                break;
            default:
                throw AppError.badRequest('Invalid state filter');
        }

        const search = String(query.search || '').trim().slice(0, 100);
        if (search) {
            const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            and.push({ $or: [{ title: regex }, { taskNumber: regex }, { ticketId: regex }] });
        }

        const filter: Record<string, unknown> = { companyId: scope.companyId, isArchived: { $ne: true }, $and: and };

        const SORTABLE = new Set(['createdAt', 'updatedAt', 'dueDate', 'priority', 'progress', 'title', 'completedDate']);
        const sortBy = SORTABLE.has(String(query.sortBy)) ? String(query.sortBy) : 'createdAt';
        const sortObj: Record<string, 1 | -1> = { [sortBy]: query.sortOrder === 'asc' ? 1 : -1, _id: -1 };

        const [tasks, total] = await Promise.all([
            Task.find(filter)
                .populate('projectId', 'name status priority')
                .populate('assignedToId', 'name email avatar')
                .populate('createdBy', 'name email avatar')
                .populate('statusId', 'name color')
                .populate('stageId', 'name orderIndex')
                .sort(sortObj)
                .skip(skip)
                .limit(limit)
                .lean(),
            Task.countDocuments(filter),
        ]);

        return {
            tasks: tasks.map((t: any) => {
                const c = classifyTask(
                    {
                        ...t,
                        projectId: t.projectId?._id ?? t.projectId,
                        assignedToId: t.assignedToId?._id ?? t.assignedToId,
                        statusId: t.statusId?._id ?? t.statusId,
                    },
                    ctx
                );
                return {
                    id: t._id,
                    title: t.title,
                    itemNumber: t.itemNumber,
                    taskNumber: t.taskNumber,
                    ticketId: t.ticketId,
                    project: t.projectId ? { id: t.projectId._id, name: t.projectId.name } : null,
                    assignedTo: t.assignedToId ? { id: t.assignedToId._id, name: t.assignedToId.name, email: t.assignedToId.email, avatar: t.assignedToId.avatar } : null,
                    createdBy: t.createdBy ? { id: t.createdBy._id, name: t.createdBy.name, avatar: t.createdBy.avatar } : null,
                    status: t.statusId ? { id: t.statusId._id, name: t.statusId.name, color: t.statusId.color, isCompleted: c.isCompleted } : null,
                    stage: t.stageId ? { id: t.stageId._id, name: t.stageId.name } : null,
                    state: c.state,
                    isOverdue: c.isOverdue,
                    daysOverdue: c.daysOverdue,
                    dueDay: c.dueDay,
                    priority: t.priority,
                    criticality: t.criticality,
                    progress: t.progress,
                    dueDate: t.dueDate,
                    deliveryDate: t.deliveryDate,
                    completedDate: t.completedDate || null,
                    estimatedTime: t.estimatedTime,
                    actualHours: t.actualHours,
                    isReopen: !!t.isReopen,
                    createdAt: t.createdAt,
                };
            }),
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    }

    /**
     * Get single task details
     */
    public static async getTaskById(scope: ManagerAccessScope, taskIdStr: string) {
        await TeamAccessService.assertTaskAccess(scope.companyId.toString(), scope.managerId.toString(), taskIdStr);

        const task = await Task.findOne({ _id: taskIdStr, companyId: scope.companyId })
            .populate('projectId', 'name status priority')
            .populate('assignedToId', 'name email avatar phoneNumber status')
            .populate('createdBy', 'name email avatar')
            .populate('statusId', 'name isCompleted')
            .populate('stageId', 'name orderIndex')
            .populate('moduleId', 'name')
            .populate('sprintId', 'name status')
            .populate('releaseId', 'name version')
            .lean();

        if (!task) throw AppError.notFound('Task not found');

        const assignments = await TaskAssignment.find({ taskId: taskIdStr })
            .populate('assignedToId', 'name email avatar')
            .populate('assignedById', 'name email')
            .sort({ createdAt: -1 })
            .lean();

        return {
            task,
            assignmentHistory: assignments,
        };
    }

    /**
     * Create task within manager scope
     */
    public static async createTask(scope: ManagerAccessScope, data: any) {
        if (!data.projectId || !Types.ObjectId.isValid(data.projectId)) {
            throw AppError.badRequest('Valid projectId is required');
        }

        // Validate project is accessible
        await TeamAccessService.assertProjectAccess(scope.companyId.toString(), scope.managerId.toString(), data.projectId);

        // If assigning to an employee, validate employee is in manager scope
        if (data.assignedToId) {
            await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), data.assignedToId);
        }

        // Reuse existing TaskService to handle itemNumbering, quota, templates, and notifications
        return TaskService.createTask(data, scope.companyId.toString(), scope.managerId.toString());
    }

    /**
     * Update task
     */
    public static async updateTask(scope: ManagerAccessScope, taskIdStr: string, data: any) {
        await TeamAccessService.assertTaskAccess(scope.companyId.toString(), scope.managerId.toString(), taskIdStr);

        if (data.assignedToId) {
            await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), data.assignedToId);
        }

        return TaskService.updateTask(taskIdStr, data, scope.companyId.toString(), scope.managerId.toString());
    }

    /**
     * Reassign task
     */
    public static async assignTask(scope: ManagerAccessScope, taskIdStr: string, newAssigneeIdStr: string) {
        await TeamAccessService.assertTaskAccess(scope.companyId.toString(), scope.managerId.toString(), taskIdStr);
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), newAssigneeIdStr);

        const task = await Task.findOne({ _id: taskIdStr, companyId: scope.companyId });
        if (!task) throw AppError.notFound('Task not found');

        const newAssignee = await User.findById(newAssigneeIdStr).lean();
        if (!newAssignee) throw AppError.notFound('Target employee not found');

        task.assignedToId = new Types.ObjectId(newAssigneeIdStr);
        await task.save();

        // Create assignment record
        await TaskAssignment.create({
            companyId: scope.companyId,
            projectId: task.projectId,
            taskId: task._id,
            assignedToId: new Types.ObjectId(newAssigneeIdStr),
            assignedToName: newAssignee.name || '',
            assignedById: scope.managerId,
            assignedAt: new Date(),
            isActive: true,
        });

        // Record activity
        await TaskActivity.create({
            companyId: scope.companyId,
            projectId: task.projectId,
            taskId: task._id,
            userId: scope.managerId,
            type: ActivityType.SYSTEM,
            content: `Task reassigned to ${newAssignee.name}`,
        });

        // Publish notification
        NotificationEventBus.getInstance().publish({
            type: 'TASK_ASSIGNED',
            companyId: scope.companyId.toString(),
            actorId: scope.managerId.toString(),
            entityId: task._id.toString(),
            entityType: 'TASK',
            recipientIds: [newAssigneeIdStr],
            projectId: task.projectId.toString(),
            taskId: task._id.toString(),
            metadata: {
                taskTitle: task.title,
                taskNumber: task.taskNumber || '',
                reassignedBy: scope.managerId.toString(),
            },
        });

        return this.getTaskById(scope, taskIdStr);
    }

    /**
     * Update task status
     */
    public static async updateStatus(scope: ManagerAccessScope, taskIdStr: string, statusIdStr: string) {
        await TeamAccessService.assertTaskAccess(scope.companyId.toString(), scope.managerId.toString(), taskIdStr);

        if (!Types.ObjectId.isValid(statusIdStr)) throw AppError.badRequest('Invalid statusId');

        const task = await Task.findOne({ _id: taskIdStr, companyId: scope.companyId });
        if (!task) throw AppError.notFound('Task not found');

        task.statusId = new Types.ObjectId(statusIdStr);
        await task.save();

        return this.getTaskById(scope, taskIdStr);
    }

    /**
     * Update task priority
     */
    public static async updatePriority(scope: ManagerAccessScope, taskIdStr: string, priority: string) {
        await TeamAccessService.assertTaskAccess(scope.companyId.toString(), scope.managerId.toString(), taskIdStr);

        const task = await Task.findOne({ _id: taskIdStr, companyId: scope.companyId });
        if (!task) throw AppError.notFound('Task not found');

        task.priority = priority.toUpperCase() as any;
        await task.save();

        return this.getTaskById(scope, taskIdStr);
    }
}
export default ManagerTaskService;
