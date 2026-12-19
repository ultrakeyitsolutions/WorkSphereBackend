import { Types } from 'mongoose';
import { Project, ProjectTeamMember, ProjectInCharge } from '../../companyadmin/projects/project.model';
import { Task } from '../../tasks/task.model';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import { LeaveRequest } from '../../attendance/leave.model';
import { LeaveStatus } from '../../attendance/attendance.types';
import { TimesheetApproval } from '../../timesheet/timesheet-approval.model';
import { ResolvedDateRange, MemberDashboardOverviewData } from '../dashboard.types';
import { DashboardDateRangeService } from '../services/dashboard-date-range.service';
import {
    and,
    buildTaskContext,
    fetchTrackedSessions,
    liveProjectMatch,
    pct0,
    secondsToHours,
    TaskFilter,
} from '../utils/dashboard-metrics';

/**
 * Member (self) overview KPI cards. Only the signed-in user's own data.
 *
 *   projects.assignedTotal = live projects where they are team member, in-charge or creator
 *   tasks.total            = their tasks excluding cancelled
 *   tasks.completed / open / overdue / inProgress — utils/dashboard-metrics.ts definitions
 *   tasks.completionRate   = completed / total × 100
 *   periodMetrics.tasksCompleted = their tasks completed inside the period
 *   periodMetrics.tasksCreatedOrAssigned = their tasks created inside the period
 *   periodMetrics.tasksDue = their tasks due inside the period
 *   periodMetrics.trackedHours  = their task time-tracking started in the period (incl. running timer)
 *   periodMetrics.attendanceDays = days in the period with a check-in / present status
 */
export class MemberOverviewAnalytics {
    public static async getOverview(
        companyId: Types.ObjectId,
        userId: Types.ObjectId,
        dateRange: ResolvedDateRange,
        now = new Date()
    ): Promise<MemberDashboardOverviewData> {
        // "Today" in the member's / company's timezone, not the server's.
        const todayStr = DashboardDateRangeService.formatDateInTimezone(now, dateRange.timezone);
        const ctx = await buildTaskContext(companyId);
        const S = ctx.statuses;
        const mine = { ...ctx.taskBase, assignedToId: userId };

        const [
            projectIdsAsMember,
            projectIdsAsInCharge,
            total,
            completed,
            open,
            overdue,
            inProgress,
            cancelled,
            periodCompleted,
            periodCreated,
            periodDue,
            sessions,
            attendanceDays,
            todayAttendance,
            pendingLeaves,
            latestTimesheet,
        ] = await Promise.all([
            ProjectTeamMember.distinct('projectId', { userId }),
            ProjectInCharge.distinct('projectId', { userId }),
            Task.countDocuments(and(mine, TaskFilter.notCancelled(S))),
            Task.countDocuments(and(mine, TaskFilter.completed(S))),
            Task.countDocuments(and(mine, TaskFilter.open(S))),
            Task.countDocuments(and(mine, TaskFilter.overdue(S, now))),
            Task.countDocuments(and(mine, TaskFilter.open(S), { statusId: { $in: S.inProgressIds } })),
            Task.countDocuments({ ...mine, statusId: { $in: S.cancelledIds } }),
            Task.countDocuments(and(mine, TaskFilter.completedBetween(S, dateRange.startDate, dateRange.endDate))),
            Task.countDocuments({ ...mine, createdAt: { $gte: dateRange.startDate, $lte: dateRange.endDate } }),
            Task.countDocuments(and(mine, TaskFilter.notCancelled(S), TaskFilter.dueBetween(dateRange.startDate, dateRange.endDate))),
            fetchTrackedSessions(ctx, dateRange.startDate, dateRange.endDate, { userId }, now),
            Attendance.countDocuments({
                companyId,
                employeeId: userId,
                date: { $gte: dateRange.startDateStr, $lte: dateRange.endDateStr },
                $or: [
                    { 'actual.firstCheckIn': { $ne: null } },
                    {
                        status: {
                            $in: [
                                AttendanceStatus.PRESENT,
                                AttendanceStatus.HALF_DAY,
                                AttendanceStatus.CHECKED_IN,
                                AttendanceStatus.CHECKED_OUT,
                            ],
                        },
                    },
                ],
            }),
            Attendance.findOne({ companyId, employeeId: userId, date: todayStr }).lean(),
            LeaveRequest.countDocuments({ companyId, employeeId: userId, status: LeaveStatus.PENDING }),
            TimesheetApproval.findOne({ companyId, userId }).sort({ periodEnd: -1 }).lean(),
        ]);

        const candidateIds = new Set<string>([...projectIdsAsMember, ...projectIdsAsInCharge].map(String));
        const assignedTotal = await Project.countDocuments({
            ...liveProjectMatch(companyId),
            $or: [{ _id: { $in: [...candidateIds].map((id) => new Types.ObjectId(id)) } }, { createdById: userId }],
        });

        const isCheckedIn = todayAttendance
            ? todayAttendance.status === 'CHECKED_IN' ||
              (!!todayAttendance.actual?.firstCheckIn && !todayAttendance.actual?.lastCheckOut)
            : false;

        return {
            meta: {
                period: dateRange.period,
                startDate: dateRange.startDateStr,
                endDate: dateRange.endDateStr,
                timezone: dateRange.timezone,
                generatedAt: now.toISOString(),
                scope: 'SELF',
                isCompanyWide: false,
            },
            projects: { assignedTotal },
            tasks: {
                total,
                completed,
                open,
                overdue,
                inProgress,
                cancelled,
                completionRate: pct0(completed, total),
            },
            periodMetrics: {
                tasksCompleted: periodCompleted,
                tasksCreatedOrAssigned: periodCreated,
                tasksDue: periodDue,
                trackedHours: secondsToHours(sessions.reduce((a, s) => a + s.seconds, 0)),
                attendanceDays,
            },
            todayAttendance: {
                isCheckedIn,
                checkInTime: todayAttendance?.actual?.firstCheckIn
                    ? new Date(todayAttendance.actual.firstCheckIn).toISOString()
                    : null,
                status: todayAttendance?.status || null,
            },
            pendingLeaves,
            latestTimesheet: latestTimesheet
                ? {
                      periodStart: new Date(latestTimesheet.periodStart).toISOString(),
                      periodEnd: new Date(latestTimesheet.periodEnd).toISOString(),
                      status: latestTimesheet.status,
                  }
                : null,
        };
    }
}
