import { buildSearchRegex } from '../../../utils/regex';
import { AppError } from '../../../utils/AppError';
import { ManagerAccessScope, TeamAccessService } from './team-access.service';
import { Team } from '../../teams/team.model';
import { User } from '../../users/user.model';
import { CompanyMember } from '../../companyadmin/invitations/company-member.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { Task } from '../../tasks/task.model';
import { TaskActivity } from '../../task-activities/task-activity.model';
import { Attendance } from '../../attendance/attendance.model';
import { LeaveRequest } from '../../attendance/leave.model';
import { EscalationCase } from '../../escalation/models/EscalationCase';
import { EscalationCaseStatus } from '../../escalation/constants/escalation.constants';
import { TimeTracking } from '../../task-tracking/time-tracking.model';
import { PresenceService } from '../../../sockets/presence.service';
import '../../companyadmin/invitations/designation/designation.model';
import {
    buildManagerAnalyticsContext,
    loadScopedTasks,
    aggregateTasks,
    classifyWorkload,
    groupBy,
    uniqueIds,
} from './manager-analytics.context';

export class ManagerInspectionService {
    // ═══════════════════════════════════════════════════════════════════════════
    // PHASE 7: TEAM MANAGEMENT
    // ═══════════════════════════════════════════════════════════════════════════

    /**
     * Get list of authorized teams for manager
     */
    public static async getAuthorizedTeams(scope: ManagerAccessScope) {
        const teams = await Team.find({
            _id: { $in: scope.allTeamIds },
            companyId: scope.companyId,
            isActive: true,
            isArchived: false,
        })
            .populate('leadId', 'name email avatar')
            .populate('departmentId', 'name')
            .lean();

        if (teams.length === 0) return [];

        // Per-team delivery metrics, using the same definitions as the dashboard.
        const ctx = await buildManagerAnalyticsContext(scope, {});
        const tasks = await loadScopedTasks(ctx);
        const todayAttendance = await Attendance.find({
            companyId: scope.companyId,
            employeeId: { $in: ctx.employeeIds },
            date: ctx.todayYmd,
        })
            .select('employeeId status actual')
            .lean();
        const checkedIn = new Set(
            (todayAttendance as any[])
                .filter((a) => a.actual?.firstCheckIn || ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'].includes(a.status))
                .map((a) => String(a.employeeId))
        );

        return teams.map((t: any) => {
            const members = uniqueIds([t.leadId?._id || t.leadId, ...(t.memberIds || [])]).map(String);
            const memberSet = new Set(members);
            const projectSet = new Set(((t.projectIds || []) as any[]).map(String));
            const teamTasks = tasks.filter(
                (c) =>
                    (c.task.assignedToId && memberSet.has(String(c.task.assignedToId))) ||
                    (c.task.projectId && projectSet.has(String(c.task.projectId)))
            );
            const agg = aggregateTasks(teamTasks, ctx);
            return {
                id: t._id,
                name: t.name,
                code: t.code,
                description: t.description,
                isPrimary: scope.primaryTeamIds.some((pId) => pId.equals(t._id)),
                department: t.departmentId ? { id: t.departmentId._id, name: t.departmentId.name } : null,
                lead: t.leadId ? { id: t.leadId._id, name: t.leadId.name, email: t.leadId.email, avatar: t.leadId.avatar } : null,
                membersCount: members.length,
                projectsCount: projectSet.size,
                onlineCount: members.filter((id) => PresenceService.isUserOnline(id)).length,
                checkedInToday: members.filter((id) => checkedIn.has(id)).length,
                totalTasks: agg.total,
                openTasks: agg.open,
                completedTasks: agg.completed,
                overdueTasks: agg.overdue,
                blockedTasks: agg.blocked,
                completionRate: agg.completionRate,
                createdAt: t.createdAt,
            };
        });
    }

    /**
     * Get specific team details if authorized
     */
    public static async getTeamDetails(scope: ManagerAccessScope, teamIdStr: string) {
        await TeamAccessService.assertTeamAccess(scope.companyId.toString(), scope.managerId.toString(), teamIdStr);

        const team = await Team.findOne({
            _id: teamIdStr,
            companyId: scope.companyId,
            isArchived: false,
        })
            .populate('leadId', 'name email avatar phoneNumber status')
            .populate('departmentId', 'name')
            .populate('memberIds', 'name email avatar phoneNumber status updatedAt')
            .populate('projectIds', 'name status priority startDate endDate')
            .lean();

        if (!team) throw AppError.notFound('Team not found');

        return {
            id: team._id,
            name: team.name,
            code: team.code,
            description: team.description,
            isPrimary: scope.primaryTeamIds.some((pId) => pId.equals(team._id)),
            department: team.departmentId,
            lead: team.leadId,
            members: (team.memberIds || []).map((m: any) => ({
                id: m._id,
                name: m.name,
                email: m.email,
                avatar: m.avatar,
                status: m.status,
                isOnline: PresenceService.isUserOnline(m._id.toString()),
                lastLoginAt: m.lastLoginAt || m.updatedAt,
            })),
            projects: team.projectIds,
            createdAt: team.createdAt,
        };
    }

    /**
     * Get team members with presence and roles
     */
    public static async getTeamMembers(scope: ManagerAccessScope, teamIdStr: string) {
        await TeamAccessService.assertTeamAccess(scope.companyId.toString(), scope.managerId.toString(), teamIdStr);

        const team = await Team.findOne({ _id: teamIdStr, companyId: scope.companyId })
            .populate('memberIds', 'name email avatar phoneNumber status updatedAt')
            .populate('leadId', 'name email avatar')
            .lean();

        if (!team) throw AppError.notFound('Team not found');

        const members = (team.memberIds || []).map((m: any) => ({
            id: m._id,
            name: m.name,
            email: m.email,
            avatar: m.avatar,
            phoneNumber: m.phoneNumber,
            status: m.status,
            isLead: team.leadId ? String((team.leadId as any)._id) === String(m._id) : false,
            isOnline: PresenceService.isUserOnline(m._id.toString()),
            lastLoginAt: m.lastLoginAt || m.updatedAt,
        }));

        return { teamId: team._id, teamName: team.name, members };
    }

    /**
     * Get team overview metrics (tasks, projects, attendance)
     */
    public static async getTeamOverview(scope: ManagerAccessScope, teamIdStr: string) {
        await TeamAccessService.assertTeamAccess(scope.companyId.toString(), scope.managerId.toString(), teamIdStr);

        const team = await Team.findOne({ _id: teamIdStr, companyId: scope.companyId }).lean();
        if (!team) throw AppError.notFound('Team not found');

        const ctx = await buildManagerAnalyticsContext(scope, { teamId: teamIdStr });
        const [tasks, activeProjectsCount, todayAttendance] = await Promise.all([
            loadScopedTasks(ctx),
            Project.countDocuments({ _id: { $in: ctx.projectIds }, status: ProjectStatus.ACTIVE, deletedAt: null }),
            Attendance.find({ companyId: scope.companyId, employeeId: { $in: ctx.employeeIds }, date: ctx.todayYmd })
                .select('status actual')
                .lean(),
        ]);
        const agg = aggregateTasks(tasks, ctx);
        const presentTodayCount = (todayAttendance as any[]).filter(
            (a) => a.actual?.firstCheckIn || ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'].includes(a.status)
        ).length;

        return {
            team: { id: team._id, name: team.name, code: team.code },
            membersCount: ctx.employeeIds.length,
            presentTodayCount,
            onlineCount: ctx.employeeIds.filter((id) => PresenceService.isUserOnline(String(id))).length,
            projectsCount: ctx.projectIds.length,
            activeProjectsCount,
            tasksSummary: {
                totalTasks: agg.total,
                openTasks: agg.open,
                completedTasks: agg.completed,
                pendingTasks: agg.open,
                inProgressTasks: agg.inProgress,
                blockedTasks: agg.blocked,
                overdueTasks: agg.overdue,
                dueNext7Days: agg.dueNext7Days,
                completionRate: agg.completionRate,
            },
        };
    }

    /**
     * Get team activity stream
     */
    public static async getTeamActivity(scope: ManagerAccessScope, teamIdStr: string, limit = 20) {
        await TeamAccessService.assertTeamAccess(scope.companyId.toString(), scope.managerId.toString(), teamIdStr);

        const team = await Team.findOne({ _id: teamIdStr, companyId: scope.companyId }).lean();
        if (!team) throw AppError.notFound('Team not found');

        const memberIds = team.memberIds || [];
        const projectIds = team.projectIds || [];

        const activities = await TaskActivity.find({
            companyId: scope.companyId,
            $or: [{ projectId: { $in: projectIds } }, { userId: { $in: memberIds } }],
        })
            .populate('userId', 'name email avatar')
            .populate('taskId', 'title taskNumber')
            .populate('projectId', 'name')
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean();

        return activities.map((a: any) => ({
            id: a._id,
            type: a.type,
            content: a.content,
            user: a.userId ? { id: a.userId._id, name: a.userId.name, avatar: a.userId.avatar } : null,
            task: a.taskId ? { id: a.taskId._id, title: a.taskId.title, number: a.taskId.taskNumber } : null,
            project: a.projectId ? { id: a.projectId._id, name: a.projectId.name } : null,
            createdAt: a.createdAt,
        }));
    }

    /**
     * Get team performance breakdown
     */
    public static async getTeamPerformance(scope: ManagerAccessScope, teamIdStr: string) {
        await TeamAccessService.assertTeamAccess(scope.companyId.toString(), scope.managerId.toString(), teamIdStr);

        const team = await Team.findOne({ _id: teamIdStr, companyId: scope.companyId })
            .populate('memberIds', 'name email avatar')
            .lean();
        if (!team) throw AppError.notFound('Team not found');

        const ctx = await buildManagerAnalyticsContext(scope, { teamId: teamIdStr, period: 'last_30_days' });
        const allowed = new Set(ctx.employeeIds.map(String));
        const members = ((team.memberIds || []) as any[]).filter((m) => m && allowed.has(String(m._id)));
        const tasks = await loadScopedTasks(ctx, { assignedToId: { $in: members.map((m) => m._id) } });
        const byMember = groupBy(tasks, (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null));

        const memberStats = members.map((m: any) => {
            const list = byMember.get(String(m._id)) || [];
            const agg = aggregateTasks(list, ctx);
            return {
                employee: { id: m._id, name: m.name, email: m.email, avatar: m.avatar },
                totalTasks: agg.total,
                openTasks: agg.open,
                completedTasks: agg.completed,
                overdueTasks: agg.overdue,
                blockedTasks: agg.blocked,
                completedLast30Days: agg.completedInPeriod,
                onTimeRate: agg.onTimeRate,
                completionRate: agg.completionRate,
                workloadStatus: classifyWorkload(agg.open, agg.overdue),
                isOnline: PresenceService.isUserOnline(String(m._id)),
            };
        });

        return {
            teamId: team._id,
            teamName: team.name,
            period: ctx.reportingPeriod,
            membersPerformance: memberStats,
        };
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // PHASE 8: INDIVIDUAL EMPLOYEE INSPECTION
    // ═══════════════════════════════════════════════════════════════════════════

    /**
     * Get accessible employees list for manager
     */
    public static async getAccessibleEmployees(
        scope: ManagerAccessScope,
        query: { page?: number; limit?: number; search?: string }
    ) {
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
        const skip = (page - 1) * limit;

        const filter: any = {
            companyId: scope.companyId,
            userId: { $in: scope.allAccessibleEmployeeIds },
            status: 'ACTIVE',
        };

        if (query.search && query.search.trim()) {
            const regex = buildSearchRegex(query.search);
            const matchingUsers = await User.find({
                _id: { $in: scope.allAccessibleEmployeeIds },
                $or: [{ name: regex }, { email: regex }],
            }).select('_id').lean();
            filter.userId = { $in: matchingUsers.map((u) => u._id) };
        }

        const [members, total] = await Promise.all([
            CompanyMember.find(filter)
                .populate('userId', 'name email avatar phoneNumber status updatedAt')
                .populate('designationId', 'name')
                .populate('roleId', 'name')
                .skip(skip)
                .limit(limit)
                .lean(),
            CompanyMember.countDocuments(filter),
        ]);

        return {
            employees: members.map((m: any) => {
                const u = m.userId;
                return {
                    id: u?._id,
                    name: u?.name,
                    email: u?.email,
                    avatar: u?.avatar,
                    phoneNumber: u?.phoneNumber,
                    status: u?.status,
                    designation: m.designationId ? { id: m.designationId._id, name: m.designationId.name } : null,
                    role: m.roleId ? { id: m.roleId._id, name: m.roleId.name } : null,
                    isOnline: u ? PresenceService.isUserOnline(u._id.toString()) : false,
                    lastLoginAt: (u as any)?.lastLoginAt || (u as any)?.updatedAt,
                    joinedAt: m.joinedAt,
                };
            }),
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    }

    /**
     * Get single employee detailed profile
     */
    public static async getEmployeeDetails(scope: ManagerAccessScope, employeeIdStr: string) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const [user, member, teams, projects, taskCount, activeTaskCount] = await Promise.all([
            User.findById(employeeIdStr).select('-password').lean(),
            CompanyMember.findOne({ companyId: scope.companyId, userId: employeeIdStr })
                .populate('designationId', 'name')
                .populate('roleId', 'name')
                .lean(),
            Team.find({
                companyId: scope.companyId,
                $or: [{ leadId: employeeIdStr }, { memberIds: employeeIdStr }],
                isArchived: false,
            }).select('name code leadId').lean(),
            ProjectTeamMember.find({ userId: employeeIdStr })
                .populate('projectId', 'name status priority')
                .lean(),
            Task.countDocuments({ companyId: scope.companyId, assignedToId: employeeIdStr }),
            Task.countDocuments({ companyId: scope.companyId, assignedToId: employeeIdStr, progress: { $lt: 100 } }),
        ]);

        if (!user || !member) throw AppError.notFound('Employee not found');

        return {
            profile: {
                id: user._id,
                name: user.name,
                email: user.email,
                avatar: user.avatar,
                phoneNumber: user.phoneNumber,
                status: user.status,
                designation: member.designationId,
                role: member.roleId,
                isOnline: PresenceService.isUserOnline(user._id.toString()),
                lastLoginAt: (user as any)?.lastLoginAt || (user as any)?.updatedAt,
                joinedAt: member.joinedAt,
            },
            teams: teams.map((t) => ({
                id: t._id,
                name: t.name,
                code: t.code,
                isLead: String(t.leadId) === employeeIdStr,
            })),
            projects: projects.map((p: any) => p.projectId).filter(Boolean),
            workload: {
                totalTasksAssigned: taskCount,
                activeTasksAssigned: activeTaskCount,
            },
        };
    }

    /**
     * Get employee tasks
     */
    public static async getEmployeeTasks(scope: ManagerAccessScope, employeeIdStr: string) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const tasks = await Task.find({
            companyId: scope.companyId,
            assignedToId: employeeIdStr,
        })
            .populate('projectId', 'name status priority')
            .populate('statusId', 'name isCompleted')
            .populate('stageId', 'name')
            .sort({ dueDate: 1, createdAt: -1 })
            .lean();

        return tasks.map((t: any) => ({
            id: t._id,
            title: t.title,
            itemNumber: t.itemNumber,
            taskNumber: t.taskNumber,
            project: t.projectId ? { id: t.projectId._id, name: t.projectId.name } : null,
            status: t.statusId ? { id: t.statusId._id, name: t.statusId.name } : null,
            stage: t.stageId ? { id: t.stageId._id, name: t.stageId.name } : null,
            priority: t.priority,
            dueDate: t.dueDate,
            deliveryDate: t.deliveryDate,
            progress: t.progress,
            estimatedTime: t.estimatedTime,
            actualHours: t.actualHours,
            createdAt: t.createdAt,
        }));
    }

    /**
     * Get employee attendance history
     */
    public static async getEmployeeAttendance(
        scope: ManagerAccessScope,
        employeeIdStr: string,
        query: { startDate?: string; endDate?: string }
    ) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const filter: any = {
            companyId: scope.companyId,
            employeeId: employeeIdStr,
        };

        if (query.startDate && query.endDate) {
            filter.date = { $gte: query.startDate, $lte: query.endDate };
        }

        const records = await Attendance.find(filter)
            .sort({ date: -1 })
            .limit(60)
            .lean();

        return records.map((r: any) => ({
            id: r._id,
            date: r.date,
            status: r.status,
            firstCheckIn: r.actual?.firstCheckIn,
            lastCheckOut: r.actual?.lastCheckOut,
            workedMinutes: r.actual?.workedMinutes || 0,
            lateMinutes: r.metrics?.lateMinutes || 0,
            earlyLeaveMinutes: r.metrics?.earlyLeaveMinutes || 0,
            overtimeMinutes: r.metrics?.overtimeMinutes || 0,
            source: r.source,
        }));
    }

    /**
     * Get employee timesheets / time tracking
     */
    public static async getEmployeeTimesheets(
        scope: ManagerAccessScope,
        employeeIdStr: string,
        query: { startDate?: string; endDate?: string }
    ) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const filter: any = {
            companyId: scope.companyId,
            userId: employeeIdStr,
        };

        if (query.startDate && query.endDate) {
            filter.createdAt = {
                $gte: new Date(query.startDate),
                $lte: new Date(query.endDate),
            };
        }

        const trackings = await TimeTracking.find(filter)
            .populate('taskId', 'title taskNumber')
            .populate('projectId', 'name')
            .sort({ createdAt: -1 })
            .limit(50)
            .lean();

        return trackings.map((t: any) => ({
            id: t._id,
            task: t.taskId ? { id: t.taskId._id, title: t.taskId.title, number: t.taskId.taskNumber } : null,
            project: t.projectId ? { id: t.projectId._id, name: t.projectId.name } : null,
            state: t.state,
            totalDurationSeconds: t.totalDurationSeconds,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
        }));
    }

    /**
     * Get employee performance summary
     */
    public static async getEmployeePerformance(scope: ManagerAccessScope, employeeIdStr: string) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const ctx = await buildManagerAnalyticsContext(scope, { employeeId: employeeIdStr, period: 'last_30_days' });
        const [tasks, attendanceRecords, openEscalationsCount] = await Promise.all([
            loadScopedTasks(ctx),
            Attendance.find({ companyId: scope.companyId, employeeId: employeeIdStr })
                .sort({ date: -1 })
                .limit(30)
                .lean(),
            EscalationCase.countDocuments({
                companyId: scope.companyId,
                employeeId: employeeIdStr,
                status: { $in: [EscalationCaseStatus.PENDING, EscalationCaseStatus.ACKNOWLEDGED, EscalationCaseStatus.UNDER_REVIEW, EscalationCaseStatus.AWAITING_EMPLOYEE] },
            }),
        ]);

        const agg = aggregateTasks(tasks, ctx);
        const totalTasks = agg.total;
        const completedTasks = agg.completed;
        const overdueTasks = agg.overdue;

        let presentDays = 0;
        let lateDays = 0;
        let totalWorkedMinutes = 0;

        for (const a of attendanceRecords as any[]) {
            const worked = ['PRESENT', 'HALF_DAY', 'CHECKED_IN', 'CHECKED_OUT'].includes(a.status) || !!a.actual?.firstCheckIn;
            if (!worked) continue;
            presentDays++;
            if ((a.metrics?.lateMinutes ?? 0) > 0 || a.punchStatus === 'LATE') lateDays++;
            totalWorkedMinutes += a.actual?.workedMinutes || 0;
        }

        return {
            employeeId: employeeIdStr,
            taskMetrics: {
                totalTasks,
                completedTasks,
                pendingTasks: agg.open,
                overdueTasks,
                blockedTasks: agg.blocked,
                completionRate: agg.completionRate,
                completedLast30Days: agg.completedInPeriod,
                onTimeDeliveryRate: agg.onTimeRate,
            },
            attendanceMetrics: {
                evaluatedDays: attendanceRecords.length,
                presentDays,
                lateDays,
                totalWorkingHours: Math.round((totalWorkedMinutes / 60) * 10) / 10,
            },
            escalationsCount: openEscalationsCount,
        };
    }

    /**
     * Get employee escalations
     */
    public static async getEmployeeEscalations(scope: ManagerAccessScope, employeeIdStr: string) {
        await TeamAccessService.assertEmployeeAccess(scope.companyId.toString(), scope.managerId.toString(), employeeIdStr);

        const escalations = await EscalationCase.find({
            companyId: scope.companyId,
            employeeId: employeeIdStr,
        })
            .populate('assignedManager', 'name email avatar')
            .sort({ createdAt: -1 })
            .lean();

        return escalations.map((e: any) => ({
            id: e._id,
            category: e.category,
            escalationLevel: e.escalationLevel,
            status: e.status,
            occurrenceCount: e.occurrenceCount,
            assignedManager: e.assignedManager ? { id: e.assignedManager._id, name: e.assignedManager.name } : null,
            dueAt: e.dueAt,
            explanationText: e.employeeExplanation?.text || null,
            explanationSubmittedAt: e.employeeExplanation?.submittedAt || null,
            createdAt: e.createdAt,
        }));
    }
}
export default ManagerInspectionService;
