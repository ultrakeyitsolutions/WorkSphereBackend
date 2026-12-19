import { Types } from 'mongoose';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { Task } from '../../tasks/task.model';
import { ResolvedDateRange, CompanyWorkloadData, MemberWorkloadItem } from '../dashboard.types';
import {
    and,
    buildTaskContext,
    classifyWorkload,
    distributePercentages,
    fetchTrackedSessions,
    secondsToHours,
    TaskFilter,
} from '../utils/dashboard-metrics';

/**
 * Team workload distribution.
 *
 * Members: ACTIVE employees / managers with an active user account (deduplicated).
 *
 * Per member
 *   openTasks       = open tasks assigned to them right now
 *   inProgressTasks = open tasks in an "in progress" status
 *   pendingTasks    = openTasks − inProgressTasks
 *   overdueTasks    = open tasks past their due date
 *   completedTasks  = tasks they completed inside the period
 *   assignedTasks   = openTasks + completedTasks
 *   activeProjects  = distinct projects in which they have open tasks
 *   trackedHours    = their time-tracking started in the period (incl. running timer)
 *
 * workloadStatus (utils/dashboard-metrics.ts → classifyWorkload)
 *   overloaded      = more than 10 open tasks OR more than 3 overdue
 *   under_capacity  = fewer than 3 open tasks
 *   balanced        = everything else
 *
 * Members are listed busiest first (open tasks, then overdue).
 */
export class WorkloadAnalytics {
    public static async getWorkload(
        companyId: Types.ObjectId,
        dateRange: ResolvedDateRange,
        departmentId?: Types.ObjectId,
        filterProjectId?: Types.ObjectId,
        page = 1,
        limit = 10,
        now = new Date()
    ): Promise<CompanyWorkloadData> {
        const meta = {
            period: dateRange.period,
            startDate: dateRange.startDateStr,
            endDate: dateRange.endDateStr,
            timezone: dateRange.timezone,
            generatedAt: now.toISOString(),
            scope: 'COMPANY' as const,
            isCompanyWide: true,
        };

        const memberQuery: Record<string, unknown> = {
            companyId,
            status: 'ACTIVE',
            memberType: { $in: ['EMPLOYEE', 'MANAGER'] },
        };
        if (departmentId) memberQuery.designationId = departmentId;

        const members = await CompanyMember.find(memberQuery)
            .populate<{ userId: { _id: Types.ObjectId; name: string; email: string; isActive: boolean; status: string } }>(
                'userId',
                'name email isActive status'
            )
            .populate<{ designationId: { _id: Types.ObjectId; name: string } }>('designationId', 'name')
            .lean();

        const seen = new Set<string>();
        const activeMembers = members.filter((m) => {
            if (!m.userId || !m.userId.isActive || m.userId.status === 'DEACTIVATED') return false;
            const id = String(m.userId._id);
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
        });

        const ctx = await buildTaskContext(companyId, filterProjectId);
        const S = ctx.statuses;

        const unassignedOpen = await Task.countDocuments(and(ctx.taskBase, TaskFilter.open(S), { assignedToId: null }));

        if (activeMembers.length === 0) {
            return {
                meta,
                summary: {
                    totalMembers: 0, underCapacity: 0, balanced: 0, overloaded: 0, unassignedTasks: unassignedOpen,
                    underCapacityPercentage: 0, balancedPercentage: 0, overloadedPercentage: 0,
                },
                members: [],
                pagination: { page, limit, total: 0, totalPages: 1 },
            };
        }

        const userIds = activeMembers.map((m) => m.userId._id);

        const [openStats, completedStats, sessions] = await Promise.all([
            Task.aggregate([
                { $match: and(ctx.taskBase, TaskFilter.open(S), { assignedToId: { $in: userIds } }) },
                {
                    $group: {
                        _id: '$assignedToId',
                        open: { $sum: 1 },
                        inProgress: { $sum: { $cond: [{ $in: [{ $ifNull: ['$statusId', null] }, S.inProgressIds] }, 1, 0] } },
                        overdue: {
                            $sum: {
                                $cond: [
                                    {
                                        $let: {
                                            vars: { due: { $ifNull: ['$dueDate', '$deliveryDate'] } },
                                            in: { $and: [{ $eq: [{ $type: '$$due' }, 'date'] }, { $lt: ['$$due', now] }] },
                                        },
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                        projects: { $addToSet: '$projectId' },
                    },
                },
            ]),
            Task.aggregate([
                {
                    $match: and(
                        ctx.taskBase,
                        { assignedToId: { $in: userIds } },
                        TaskFilter.completedBetween(S, dateRange.startDate, dateRange.endDate)
                    ),
                },
                { $group: { _id: '$assignedToId', completed: { $sum: 1 } } },
            ]),
            fetchTrackedSessions(ctx, dateRange.startDate, dateRange.endDate, { userId: { $in: userIds } }, now),
        ]);

        const openMap = new Map<string, { open: number; inProgress: number; overdue: number; projects: number }>();
        openStats.forEach((s) =>
            openMap.set(String(s._id), { open: s.open, inProgress: s.inProgress, overdue: s.overdue, projects: s.projects.length })
        );
        const completedMap = new Map<string, number>();
        completedStats.forEach((s) => completedMap.set(String(s._id), s.completed));
        const secondsMap = new Map<string, number>();
        sessions.forEach((s) => secondsMap.set(String(s.userId), (secondsMap.get(String(s.userId)) || 0) + s.seconds));

        const items: MemberWorkloadItem[] = activeMembers.map((m) => {
            const id = String(m.userId._id);
            const o = openMap.get(id) || { open: 0, inProgress: 0, overdue: 0, projects: 0 };
            const completed = completedMap.get(id) || 0;
            return {
                userId: id,
                name: m.userId.name,
                email: m.userId.email,
                designation: m.designationId?.name || 'Team Member',
                memberType: m.memberType,
                assignedTasks: o.open + completed,
                openTasks: o.open,
                completedTasks: completed,
                pendingTasks: Math.max(0, o.open - o.inProgress),
                inProgressTasks: o.inProgress,
                overdueTasks: o.overdue,
                activeProjects: o.projects,
                trackedHours: secondsToHours(secondsMap.get(id) || 0),
                workloadStatus: classifyWorkload(o.open, o.overdue),
            };
        });

        items.sort((a, b) => b.openTasks - a.openTasks || b.overdueTasks - a.overdueTasks || a.name.localeCompare(b.name));

        const overloaded = items.filter((i) => i.workloadStatus === 'overloaded').length;
        const balanced = items.filter((i) => i.workloadStatus === 'balanced').length;
        const underCapacity = items.length - overloaded - balanced;
        const [underPct, balancedPct, overPct] = distributePercentages([underCapacity, balanced, overloaded]);

        const total = items.length;
        const startIndex = (page - 1) * limit;

        return {
            meta,
            summary: {
                totalMembers: total,
                underCapacity,
                balanced,
                overloaded,
                unassignedTasks: unassignedOpen,
                underCapacityPercentage: underPct,
                balancedPercentage: balancedPct,
                overloadedPercentage: overPct,
            },
            members: items.slice(startIndex, startIndex + limit),
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
        };
    }
}
