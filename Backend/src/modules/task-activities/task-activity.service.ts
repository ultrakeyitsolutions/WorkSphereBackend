import { Types } from 'mongoose';
import { TaskActivity, ActivityType } from './task-activity.model';
import { Task } from '../tasks/task.model';
import { Project } from '../companyadmin/projects/project.model';
import { StorageConfigurationService } from '../super-admin/storage/storage-config.service';
import { TaskAccessService } from '../access-control/task-access.service';
import { fileIdsByStorageKey, isLocalOnlyUrl } from '../files/file-links';

export class TaskActivityService {
    /** The voice note, recording and attachments of one entry, with the storage key each was saved under. */
    private static mediaOf(plain: any): Array<{ item: any; key: unknown }> {
        return [
            ...[plain.audio, plain.video].filter((m: any) => m && (m.storageKey || m.url)).map((m: any) => ({ item: m, key: m.storageKey })),
            ...(Array.isArray(plain.attachments) ? plain.attachments.map((a: any) => ({ item: a, key: a.filePath })) : []),
        ];
    }

    private static async formatActivity(activityDoc: any, fileIds?: Map<string, string>) {
        if (!activityDoc) return null;
        const plain = activityDoc.toObject ? activityDoc.toObject() : { ...activityDoc };

        // Entries saved before the file id was kept: find it from the storage key.
        const missing = this.mediaOf(plain).filter(({ item, key }) => !item.fileId && key);
        if (missing.length > 0) {
            const ids = fileIds ?? await fileIdsByStorageKey(plain.companyId, missing.map((m) => m.key));
            for (const { item, key } of missing) item.fileId = ids.get(String(key)) ?? item.fileId;
        }
        // Saved after a failed upload: nothing anyone else could open.
        const lost = this.mediaOf(plain).map((m) => m.item).filter((item) => !item.fileId && isLocalOnlyUrl(item.url));

        if (plain.audio && (plain.audio.storageKey || plain.audio.url)) {
            plain.audio.url = await StorageConfigurationService.signUrl(
                plain.audio.storageKey || plain.audio.url
            );
        }

        if (plain.video && (plain.video.storageKey || plain.video.url)) {
            plain.video.url = await StorageConfigurationService.signUrl(
                plain.video.storageKey || plain.video.url
            );
        }

        if (Array.isArray(plain.attachments)) {
            for (const att of plain.attachments) {
                if (att.filePath || att.url) {
                    att.url = await StorageConfigurationService.signUrl(
                        att.filePath || att.url
                    );
                }
            }
        }

        for (const item of lost) item.url = '';

        return plain;
    }

    static async createActivity(taskId: string, userId: string, companyId: string, data: any) {
        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) {
            throw new Error('TASK_NOT_FOUND');
        }

        const project = await Project.findOne({ _id: task.projectId, companyId });
        if (!project) {
            throw new Error('PROJECT_NOT_FOUND');
        }
        // Clients comment only with an explicit grant or on their own task (rule: task-write).
        await TaskAccessService.check({ userId, companyId }, { project, task }, 'CONTRIBUTE', true, 'You do not have permission to comment on this task');

        let parentId = null;
        if (data.parentId) {
            const parent = await TaskActivity.findOne({ _id: data.parentId, taskId });
            if (!parent) {
                throw new Error('PARENT_ACTIVITY_NOT_FOUND');
            }
            parentId = parent._id;
        }

        const activity = new TaskActivity({
            companyId: new Types.ObjectId(companyId),
            projectId: task.projectId,
            taskId: task._id,
            userId: new Types.ObjectId(userId),
            type: data.type || ActivityType.COMMENT,
            content: data.content,
            parentId: parentId,
            audio: data.audio,
            video: data.video,
            attachments: data.attachments,
            routedToRole: data.routedToRole,
            routedToUserId: data.routedToUserId
        });

        await activity.save();

        const created = await TaskActivity.findById(activity._id).populate('userId', 'id name avatar role').exec();
        return this.formatActivity(created);
    }

    static async getActivities(taskId: string, companyId: string, query: any, userId?: string) {
        const task = await Task.findOne({ _id: taskId, companyId });
        if (!task) {
            throw new Error('TASK_NOT_FOUND');
        }
        if (userId) await TaskAccessService.check({ userId, companyId }, TaskAccessService.forTask(task), 'VIEW', true, "You're not a member of this task's project.");

        const limit = parseInt(query.limit) || 30;
        const cursor = query.cursor;

        const filter: any = { taskId: task._id, companyId };
        if (query.type) {
            if (query.type.includes(',')) {
                filter.type = { $in: query.type.split(',').map((t: string) => t.trim().toUpperCase()) };
            } else {
                filter.type = query.type.trim().toUpperCase();
            }
        }

        if (query.parentId !== undefined) {
            filter.parentId = query.parentId === 'null' || query.parentId === '' ? null : new Types.ObjectId(query.parentId);
        }

        if (cursor) {
            filter.createdAt = { $lt: new Date(cursor as string) };
        }

        const activities = await TaskActivity.find(filter)
            .sort({ createdAt: -1 })
            .limit(limit + 1)
            .populate('userId', 'id name avatar role')
            .exec();

        let hasMore = false;
        if (activities.length > limit) {
            hasMore = true;
            activities.pop(); // remove the extra item
        }

        const fileIds = await fileIdsByStorageKey(companyId, activities.flatMap((act: any) =>
            this.mediaOf(act.toObject ? act.toObject() : act).filter((m) => !m.item.fileId).map((m) => m.key)));
        const formattedItems = await Promise.all(
            activities.map(act => this.formatActivity(act, fileIds))
        );

        const nextCursor = hasMore && activities.length > 0 ? activities[activities.length - 1].createdAt.toISOString() : null;

        return {
            items: formattedItems,
            nextCursor,
            hasMore
        };
    }
}
