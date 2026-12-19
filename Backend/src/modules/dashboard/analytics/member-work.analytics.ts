import { Types } from 'mongoose';
import { Task } from '../../tasks/task.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { MemberMyWorkData, MemberTaskItem, MemberProjectSummary } from '../dashboard.types';
import {
    and,
    buildTaskContext,
    daysOverdue,
    isTaskCompleted,
    isTaskCancelled,
    liveProjectMatch,
    MS_PER_DAY,
    pct0,
    priorityWeight,
    TaskFilter,
    taskDueAt,
} from '../utils/dashboard-metrics';

/**
 * Member "My active work" section (self only).
 *
 *   inProgressTasks = ALL their open tasks, most urgent first:
 *                     overdue (longest overdue first) → priority (Urgent → Low) → nearest due date → no due date
 *   overdueTasks    = open tasks past due, longest overdue first
 *   upcomingTasks   = open tasks due in the next 7 days, soonest first
 *   myProjects      = live projects they belong to, most recently active first, with
 *                     project progress = completed / (total − cancelled) tasks (100 when Completed)
 *   summary counts are exact totals (lists are capped by `limit`).
 */
const UPCOMING_DAYS = 7;
const MAX_OPEN_SCAN = 500;

export class MemberWorkAnalytics {
    public static async getMyWork(
        companyId: Types.ObjectId,
        userId: Types.ObjectId,
        limit = 10,
        now = new Date()
    ): Promise<MemberMyWorkData> {
        const cappedLimit = Math.min(Math.max(limit, 1), 50);
        const upcomingEnd = new Date(now.getTime() + UPCOMING_DAYS * MS_PER_DAY);
        const ctx = await buildTaskContext(companyId);
        const S = ctx.statuses;
        const openMine = and({ ...ctx.taskBase, assignedToId: userId }, TaskFilter.open(S));

        const [openDocs, openCount, overdueCount, upcomingCount, asMember, asInCharge] = await Promise.all([
            Task.find(openMine)
                .select('_id title taskNumber projectId priority statusId dueDate deliveryDate progress')
                .sort({ dueDate: 1 })
                .limit(MAX_OPEN_SCAN)
                .populate<{ projectId: { _id: Types.ObjectId; name: string } }>('projectId', 'name')
                .lean(),
            Task.countDocuments(openMine),
            Task.countDocuments(and(openMine, TaskFilter.dueBefore(now))),
            Task.countDocuments(
                and(openMine, {
                    $or: [
                        { dueDate: { $gte: now, $lte: upcomingEnd } },
                        { dueDate: null, deliveryDate: { $gte: now, $lte: upcomingEnd } },
                    ],
                })
            ),
            ProjectTeamMember.distinct('projectId', { userId }),
            ProjectInCharge.distinct('projectId', { userId }),
        ]);

        const mapTask = (t: any): MemberTaskItem & { _due: number; _weight: number } => {
            const due = taskDueAt(t);
            const late = daysOverdue(due, now);
            const statusInfo = t.statusId ? S.nameById.get(String(t.statusId)) : undefined;
            return {
                id: String(t._id),
                title: t.title,
                taskNumber: t.taskNumber,
                projectId: String(t.projectId?._id || t.projectId),
                projectName: t.projectId?.name || 'Project',
                priority: t.priority || 'MEDIUM',
                status: t.statusId ? String(t.statusId) : undefined,
                statusName: statusInfo?.name || 'Open',
                dueDate: due ? due.toISOString() : null,
                isOverdue: late > 0,
                ...(late > 0 ? { daysOverdue: late } : {}),
                progress: Math.min(100, Math.max(0, t.progress || 0)),
                _due: due ? due.getTime() : Number.POSITIVE_INFINITY,
                _weight: priorityWeight(t.priority),
            };
        };
        const strip = ({ _due, _weight, ...rest }: ReturnType<typeof mapTask>): MemberTaskItem => rest;

        const all = openDocs.map(mapTask);
        const byUrgency = [...all].sort((a, b) => {
            if (!!a.isOverdue !== !!b.isOverdue) return a.isOverdue ? -1 : 1;
            if (a.isOverdue && b.isOverdue) return a._due - b._due;
            return b._weight - a._weight || a._due - b._due;
        });
        const overdue = all.filter((t) => t.isOverdue).sort((a, b) => a._due - b._due);
        const upcoming = all
            .filter((t) => t._due >= now.getTime() && t._due <= upcomingEnd.getTime())
            .sort((a, b) => a._due - b._due);

        // ── Projects (most recently active first) ─────────────────────────────
        const candidateIds = [...new Set([...asMember, ...asInCharge].map(String))].map((id) => new Types.ObjectId(id));
        const projectDocs = await Project.find({
            ...liveProjectMatch(companyId),
            $or: [{ _id: { $in: candidateIds } }, { createdById: userId }],
        })
            .select('_id name status priority endDate updatedAt isPinned')
            .lean();

        let myProjects: MemberProjectSummary[] = [];
        if (projectDocs.length > 0) {
            const pIds = projectDocs.map((p) => p._id);
            const taskDocs = await Task.find({ companyId, isArchived: { $ne: true }, projectId: { $in: pIds } })
                .select('projectId assignedToId statusId completedDate dueDate deliveryDate updatedAt')
                .lean();

            type Agg = { total: number; completed: number; mine: number; mineDone: number; mineOpen: number; mineOverdue: number; last: number };
            const agg = new Map<string, Agg>();
            for (const t of taskDocs) {
                const key = String(t.projectId);
                const a = agg.get(key) || { total: 0, completed: 0, mine: 0, mineDone: 0, mineOpen: 0, mineOverdue: 0, last: 0 };
                if (t.updatedAt) a.last = Math.max(a.last, new Date(t.updatedAt).getTime());
                if (!isTaskCancelled(t, S)) {
                    const done = isTaskCompleted(t, S);
                    a.total++;
                    if (done) a.completed++;
                    if (String(t.assignedToId) === String(userId)) {
                        a.mine++;
                        if (done) a.mineDone++;
                        else {
                            a.mineOpen++;
                            const due = taskDueAt(t);
                            if (due && due < now) a.mineOverdue++;
                        }
                    }
                }
                agg.set(key, a);
            }

            myProjects = projectDocs
                .map((p) => {
                    const a = agg.get(String(p._id)) || { total: 0, completed: 0, mine: 0, mineDone: 0, mineOpen: 0, mineOverdue: 0, last: 0 };
                    const pUpdated = (p as { updatedAt?: Date }).updatedAt;
                    const last = Math.max(a.last, pUpdated ? new Date(pUpdated).getTime() : 0);
                    return {
                        id: String(p._id),
                        name: p.name,
                        status: p.status,
                        priority: p.priority,
                        totalTasks: a.total,
                        completedTasks: a.completed,
                        myTasks: a.mine,
                        myCompletedTasks: a.mineDone,
                        myOpenTasks: a.mineOpen,
                        myOverdueTasks: a.mineOverdue,
                        progressPercentage: p.status === ProjectStatus.COMPLETED ? 100 : pct0(a.completed, a.total),
                        endDate: p.endDate ? new Date(p.endDate).toISOString() : null,
                        lastActivityAt: last ? new Date(last).toISOString() : null,
                        _pinned: !!(p as { isPinned?: boolean }).isPinned,
                        _last: last,
                    };
                })
                .sort((x, y) => Number(y._pinned) - Number(x._pinned) || y._last - x._last)
                .slice(0, cappedLimit)
                .map(({ _pinned, _last, ...rest }) => rest);
        }

        return {
            meta: { generatedAt: now.toISOString(), timezone: 'UTC' },
            summary: {
                inProgressCount: openCount,
                overdueCount,
                upcomingCount,
                projectsCount: projectDocs.length,
            },
            inProgressTasks: byUrgency.slice(0, cappedLimit).map(strip),
            overdueTasks: overdue.slice(0, cappedLimit).map(strip),
            upcomingTasks: upcoming.slice(0, cappedLimit).map(strip),
            myProjects,
        };
    }
}
