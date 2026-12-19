import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/modules/tasks/module.model', () => ({
    Module: {
        find: vi.fn(),
        findOne: vi.fn(),
        create: vi.fn(),
        deleteMany: vi.fn(),
    },
}));
vi.mock('../src/modules/tasks/task.model', () => ({
    Task: { aggregate: vi.fn(), updateMany: vi.fn() },
}));
vi.mock('../src/modules/companyadmin/projects/project.model', () => ({
    Project: { findOne: vi.fn() },
}));

import { Types } from 'mongoose';
import { ModuleService } from '../src/modules/tasks/module.service';
import { Module } from '../src/modules/tasks/module.model';
import { Task } from '../src/modules/tasks/task.model';
import { Project } from '../src/modules/companyadmin/projects/project.model';

const companyId = new Types.ObjectId().toString();
const projectId = new Types.ObjectId().toString();
const userId = new Types.ObjectId().toString();

const lean = (v: unknown) => ({ lean: vi.fn().mockResolvedValue(v) });
const chain = (v: unknown) => ({ sort: () => lean(v), select: () => lean(v), lean: vi.fn().mockResolvedValue(v) });

beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(Project.findOne).mockReturnValue(lean({ _id: projectId }) as any);
});

describe('ModuleService', () => {
    it('lists modules with task and done counts', async () => {
        const a = new Types.ObjectId();
        const b = new Types.ObjectId();
        vi.mocked(Module.find).mockReturnValue(chain([
            { _id: a, name: 'Login', orderIndex: 1, isActive: true },
            { _id: b, name: 'Payments', orderIndex: 2, isActive: true },
        ]) as any);
        vi.mocked(Task.aggregate).mockResolvedValue([{ _id: a, total: 4, completed: 3 }] as any);

        const list = await ModuleService.listModules(projectId, companyId);
        expect(list.map((m) => [m.name, m.taskCount, m.completedCount])).toEqual([
            ['Login', 4, 3],
            ['Payments', 0, 0],
        ]);
    });

    it('rejects a duplicate active name, ignoring case', async () => {
        vi.mocked(Module.findOne).mockReturnValueOnce(lean({ _id: new Types.ObjectId(), name: 'Login' }) as any);
        await expect(ModuleService.createModule(projectId, { name: 'login' }, companyId, userId)).rejects.toThrow('MODULE_ALREADY_EXISTS');
        expect(Module.create).not.toHaveBeenCalled();
    });

    it('lets a deleted module name be used again', async () => {
        const stale = new Types.ObjectId();
        vi.mocked(Module.findOne)
            .mockReturnValueOnce(lean(null) as any) // no active duplicate
            .mockReturnValueOnce(chain({ orderIndex: 3 }) as any); // last module for ordering
        vi.mocked(Module.find).mockReturnValue(chain([{ _id: stale }]) as any);
        vi.mocked(Task.updateMany).mockResolvedValue({ modifiedCount: 0 } as any);
        vi.mocked(Module.deleteMany).mockResolvedValue({ deletedCount: 1 } as any);
        vi.mocked(Module.create).mockResolvedValue({ name: 'Login' } as any);

        await ModuleService.createModule(projectId, { name: '  Login ' }, companyId, userId);

        expect(Module.deleteMany).toHaveBeenCalledWith({ _id: { $in: [stale] }, isActive: false });
        expect(Module.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Login', orderIndex: 4 }));
    });

    it('delete hides the module and moves its tasks to "No module"', async () => {
        const save = vi.fn();
        const mod: any = { _id: new Types.ObjectId(), projectId, isActive: true, save };
        vi.mocked(Module.findOne).mockResolvedValue(mod);
        vi.mocked(Task.updateMany).mockResolvedValue({ modifiedCount: 5 } as any);

        const res = await ModuleService.deleteModule(String(mod._id), companyId);

        expect(Task.updateMany).toHaveBeenCalledWith({ projectId, moduleId: mod._id }, { $set: { moduleId: null } });
        expect(mod.isActive).toBe(false);
        expect(save).toHaveBeenCalled();
        expect(res).toEqual({ tasksMoved: 5 });
    });
});
