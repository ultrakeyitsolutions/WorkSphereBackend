import { Types } from 'mongoose';
import { Module } from './module.model';
import { Task } from './task.model';
import { Project } from '../companyadmin/projects/project.model';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Active module with this name in the project (case-insensitive), excluding `exceptId`. */
const findActiveByName = (projectId: Types.ObjectId | string, name: string, exceptId?: Types.ObjectId | string) =>
    Module.findOne({
        projectId,
        isActive: true,
        name: { $regex: `^${escapeRegex(name.trim())}$`, $options: 'i' },
        ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    }).lean();

/**
 * Deleted modules stay in the collection (isActive: false), but the unique
 * {projectId, name} index still counts them. Before a name is (re)used, move any
 * leftover tasks off the deleted record and remove it, so the name is free again.
 */
async function freeDeletedName(projectId: Types.ObjectId | string, name: string): Promise<void> {
    const stale = await Module.find({ projectId, name: name.trim(), isActive: false }).select('_id').lean();
    if (!stale.length) return;
    const ids = stale.map((m) => m._id);
    await Task.updateMany({ projectId, moduleId: { $in: ids } }, { $set: { moduleId: null } });
    await Module.deleteMany({ _id: { $in: ids }, isActive: false });
}

export class ModuleService {

    /** Modules of a project, each with its task count and how many of those are done. */
    static async listModules(projectId: string, companyId: string) {
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        const modules = await Module.find({ projectId, isActive: true })
            .sort({ orderIndex: 1, createdAt: 1 })
            .lean();

        const counts = modules.length
            ? await Task.aggregate<{ _id: Types.ObjectId; total: number; completed: number }>([
                  {
                      $match: {
                          companyId: new Types.ObjectId(companyId),
                          projectId: new Types.ObjectId(projectId),
                          moduleId: { $in: modules.map((m) => m._id) },
                          isArchived: { $ne: true },
                      },
                  },
                  {
                      $group: {
                          _id: '$moduleId',
                          total: { $sum: 1 },
                          completed: { $sum: { $cond: [{ $eq: ['$isCompleted', true] }, 1, 0] } },
                      },
                  },
              ])
            : [];
        const byId = new Map(counts.map((c) => [String(c._id), c]));

        return modules.map((m) => {
            const c = byId.get(String(m._id));
            return {
                id: m._id,
                name: m.name,
                description: m.description,
                projectId: m.projectId,
                orderIndex: m.orderIndex,
                isActive: m.isActive,
                createdAt: m.createdAt,
                taskCount: c?.total ?? 0,
                completedCount: c?.completed ?? 0,
            };
        });
    }

    static async createModule(projectId: string, data: any, companyId: string, userId: string) {
        const project = await Project.findOne({ _id: projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        const name = String(data.name || '').trim();
        if (await findActiveByName(projectId, name)) throw new Error('MODULE_ALREADY_EXISTS');
        await freeDeletedName(project._id, name);

        const lastModule = await Module.findOne({ projectId }).sort({ orderIndex: -1 }).lean();
        const orderIndex = lastModule ? lastModule.orderIndex + 1 : 1;

        return Module.create({
            companyId,
            projectId,
            name,
            description: data.description,
            orderIndex,
            createdBy: userId,
        });
    }

    static async updateModule(moduleId: string, data: any, companyId: string) {
        const module = await Module.findOne({ _id: moduleId, companyId, isActive: true });
        if (!module) throw new Error('MODULE_NOT_FOUND');

        const project = await Project.findOne({ _id: module.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        if (typeof data.name === 'string') {
            const name = data.name.trim();
            if (name !== module.name) {
                if (await findActiveByName(module.projectId, name, module._id)) throw new Error('MODULE_ALREADY_EXISTS');
                await freeDeletedName(module.projectId, name);
                module.name = name;
            }
        }
        if (data.description !== undefined) module.description = data.description;
        if (typeof data.orderIndex === 'number') module.orderIndex = data.orderIndex;

        await module.save();
        return module;
    }

    /** Hides the module and moves its tasks to "No module". Returns how many tasks were moved. */
    static async deleteModule(moduleId: string, companyId: string) {
        const module = await Module.findOne({ _id: moduleId, companyId, isActive: true });
        if (!module) throw new Error('MODULE_NOT_FOUND');

        const project = await Project.findOne({ _id: module.projectId, companyId, isArchived: false }).lean();
        if (!project) throw new Error('PROJECT_NOT_FOUND');

        const moved = await Task.updateMany({ projectId: module.projectId, moduleId: module._id }, { $set: { moduleId: null } });
        module.isActive = false;
        await module.save();
        return { tasksMoved: moved.modifiedCount ?? 0 };
    }
}
