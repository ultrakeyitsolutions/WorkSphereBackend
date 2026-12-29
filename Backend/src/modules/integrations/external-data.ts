import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import { Project } from '../companyadmin/projects/project.model';
import { objectId, paged, pageOf } from '../super-admin/shared/parse-body';
import { Task } from '../tasks/task.model';
// Registered here because the lookups below name them.
import '../companyadmin/invitations/designation/designation.model';
import '../companyadmin/invitations/roles/company-role.model';

/**
 * What other tools see: the shapes of the external API and of webhook messages. They are a promise to
 * customers, so fields are listed one by one and never follow our own collections by accident.
 */
const id = (v: any): string | null => (v ? String(v._id ?? v) : null);
const iso = (v: any): string | null => (v ? new Date(v).toISOString() : null);
const person = (u: any) => (u?._id ? { id: String(u._id), name: u.name ?? '', email: u.email ?? '' } : null);

export const projectShape = (p: any) => ({
    id: String(p._id), name: p.name, description: p.description ?? null, type: p.type, priority: p.priority, status: p.status,
    startDate: iso(p.startDate), endDate: iso(p.endDate), actualEndDate: iso(p.actualEndDate), archived: Boolean(p.isArchived),
    createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt),
});
export const taskShape = (t: any) => ({
    id: String(t._id), number: t.taskNumber ?? null, title: t.title, projectId: id(t.projectId),
    status: t.statusId?.name ?? null, stage: t.stageId?.name ?? null, priority: t.priority, type: t.taskType,
    progress: t.progress ?? 0, assignee: person(t.assignedToId), sprintId: id(t.sprintId), releaseId: id(t.releaseId), tags: t.tags ?? [],
    startDate: iso(t.startDate), dueDate: iso(t.dueDate), completedAt: iso(t.completedDate), archived: Boolean(t.isArchived),
    createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt),
});
const memberShape = (m: any) => ({
    id: String(m.userId._id), name: m.userId.name, email: m.userId.email, type: m.memberType, status: m.status,
    role: m.roleId?.name ?? null, designation: m.designationId?.name ?? null, joinedAt: iso(m.joinedAt),
});

const TASK_LOOKUPS = [
    { path: 'statusId', select: 'name' }, { path: 'stageId', select: 'name' }, { path: 'assignedToId', select: 'name email' },
];
const changedSince = (query: any) => {
    if (query.updatedSince === undefined) return {};
    const at = new Date(String(query.updatedSince));
    if (Number.isNaN(+at)) throw AppError.badRequest('updatedSince must be a date, for example 2026-01-31T00:00:00Z');
    return { updatedAt: { $gte: at } };
};

export const ExternalData = {
    async members(companyId: string, query: any) {
        const page = pageOf(query);
        const filter: any = { companyId };
        if (query.status) {
            if (!['ACTIVE', 'INACTIVE', 'SUSPENDED'].includes(String(query.status))) throw AppError.badRequest('status must be ACTIVE, INACTIVE or SUSPENDED');
            filter.status = String(query.status);
        }
        const [rows, total] = await Promise.all([
            CompanyMember.find(filter).sort({ _id: 1 }).skip(page.skip).limit(page.limit)
                .populate('userId', 'name email').populate('roleId', 'name').populate('designationId', 'name').lean(),
            CompanyMember.countDocuments(filter),
        ]);
        return paged(rows.filter((m: any) => m.userId).map(memberShape), total, page);
    },

    async projects(companyId: string, query: any) {
        const page = pageOf(query);
        const filter: any = { companyId, ...changedSince(query) };
        const [rows, total] = await Promise.all([
            Project.find(filter).sort({ _id: 1 }).skip(page.skip).limit(page.limit).lean(),
            Project.countDocuments(filter),
        ]);
        return paged(rows.map(projectShape), total, page);
    },
    async findProject(companyId: string, projectId: string) {
        const project = await Project.findOne({ _id: projectId, companyId }).lean();
        return project ? projectShape(project) : null;
    },
    async project(companyId: string, projectId: unknown) {
        const project = await this.findProject(companyId, objectId(projectId, 'Project'));
        if (!project) throw AppError.notFound('Project not found');
        return project;
    },

    async tasks(companyId: string, query: any) {
        const page = pageOf(query);
        // A task goes away with its project; its own mark is only set when it was deleted by itself.
        const projects = await Project.find({ companyId, ...(query.projectId ? { _id: objectId(query.projectId, 'Project') } : {}) }).distinct('_id');
        const filter: any = { companyId, projectId: { $in: projects }, ...changedSince(query) };
        if (query.assigneeId) filter.assignedToId = new Types.ObjectId(objectId(query.assigneeId, 'Member'));
        if (query.completed !== undefined) filter.completedDate = String(query.completed) === 'true' ? { $ne: null } : null;
        const [rows, total] = await Promise.all([
            Task.find(filter).sort({ _id: 1 }).skip(page.skip).limit(page.limit).populate(TASK_LOOKUPS).lean(),
            Task.countDocuments(filter),
        ]);
        return paged(rows.map(taskShape), total, page);
    },
    async findTask(companyId: string, taskId: string) {
        const task = await Task.findOne({ _id: taskId, companyId }).populate(TASK_LOOKUPS).lean();
        return task ? taskShape(task) : null;
    },
    async task(companyId: string, taskId: unknown) {
        const task = await this.findTask(companyId, objectId(taskId, 'Task'));
        if (!task || !(await Project.exists({ _id: task.projectId, companyId }))) throw AppError.notFound('Task not found');
        return task;
    },
};
