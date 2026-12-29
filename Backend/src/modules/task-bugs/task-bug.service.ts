import { Types } from 'mongoose';
import { TaskBug } from './task-bug.model';
import { Task } from '../tasks/task.model';
import { TaskAccessService } from '../access-control/task-access.service';

export class TaskBugService {
    /** Its reporter, or someone who may edit the task (rule: task-write). */
    private static assertMayChange(bugId: string, companyId: string, userId: string) {
        return TaskAccessService.check(
            { userId, companyId },
            async () => {
                if (!Types.ObjectId.isValid(bugId)) return null;
                const bug: any = await TaskBug.findOne({ _id: bugId, companyId }).select('taskId createdBy').lean();
                const target = bug ? await TaskAccessService.loadTask(bug.taskId) : null;
                return target ? { ...target, authorId: bug.createdBy } : null;
            },
            'REMOVE_OWN',
            true,
            'You do not have permission to change this bug'
        );
    }

    static async createBug(taskId: string, userId: string, companyId: string, data: any) {
        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) {
            throw new Error('TASK_NOT_FOUND');
        }
        await TaskAccessService.check({ userId, companyId }, TaskAccessService.forTask(task), 'CONTRIBUTE', true, 'You do not have permission to report bugs on this task');

        const bug = new TaskBug({
            companyId: new Types.ObjectId(companyId),
            projectId: task.projectId,
            taskId: task._id,
            createdBy: new Types.ObjectId(userId),
            title: data.title,
            description: data.description,
            priority: data.priority,
            assignedTo: data.assignedTo || null
        });

        await bug.save();
        return TaskBug.findById(bug._id).populate('createdBy', 'id name avatar role').populate('assignedTo', 'id name avatar role').exec();
    }

    static async getBugs(taskId: string, companyId: string, userId?: string) {
        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) {
            throw new Error('TASK_NOT_FOUND');
        }
        if (userId) await TaskAccessService.check({ userId, companyId }, TaskAccessService.forTask(task), 'VIEW', true, "You're not a member of this task's project.");

        return TaskBug.find({ taskId: task._id, companyId })
            .sort({ createdAt: -1 })
            .populate('createdBy', 'id name avatar role')
            .populate('assignedTo', 'id name avatar role')
            .exec();
    }

    static async getBugById(bugId: string, companyId: string, userId?: string) {
        const bug = await TaskBug.findOne({ _id: bugId, companyId })
            .populate('createdBy', 'id name avatar role')
            .populate('assignedTo', 'id name avatar role');

        if (!bug) throw new Error('BUG_NOT_FOUND');
        if (userId) await TaskAccessService.check({ userId, companyId }, () => TaskAccessService.loadTask(bug.taskId), 'VIEW', true, "You're not a member of this task's project.");
        return bug;
    }

    static async updateBug(bugId: string, companyId: string, data: any, userId?: string) {
        if (userId) await this.assertMayChange(bugId, companyId, userId);
        const bug = await TaskBug.findOneAndUpdate(
            { _id: bugId, companyId },
            { $set: data },
            { returnDocument: 'after' }
        ).populate('createdBy', 'id name avatar role').populate('assignedTo', 'id name avatar role');

        if (!bug) throw new Error('BUG_NOT_FOUND');
        return bug;
    }

    static async deleteBug(bugId: string, companyId: string, userId?: string) {
        if (userId) await this.assertMayChange(bugId, companyId, userId);
        const bug = await TaskBug.findOneAndDelete({ _id: bugId, companyId });
        if (!bug) throw new Error('BUG_NOT_FOUND');
        return true;
    }
}
