import { Types } from 'mongoose';
import { User } from '../users/user.model';
import { Company } from '../super-admin/companies/company.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { DateRangeUtil } from './utils/date-range.util';
import { PerformanceRepository } from './repositories/performance.repository';
import { ProductivityService } from './services/productivity.service';
import { TimelineService } from './services/timeline.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { AppError } from '../../utils/AppError';
import { TokenPayload } from '../../utils/tokens';
import {
    DateRangeQuery,
    DailyTrendItemDto,
    PerformanceDailyResponse,
    PerformanceMeetingsResponse,
    PerformancePeriod,
    PerformanceSummaryResponse,
    PerformanceTasksResponse,
    PerformanceTimelineResponse,
} from './performance.types';

const ADMIN_ROLES = ['COMPANY_ADMIN', 'ADMIN'];

type PagedQuery = DateRangeQuery & { page?: number; limit?: number };

interface AccessContext {
    companyId: string;
    targetUser: any;
    membership: any;
    period: PerformancePeriod;
}

export class PerformanceService {
    /**
     * Authorises the request and resolves the company + period.
     *
     * Rules:
     *  - Data is always read from the requester's company (never the target's "home" company).
     *  - The target must belong to that company (CompanyMember or primary companyId); otherwise 404,
     *    so the existence of users in other organisations is not revealed.
     *  - Self: allowed. SUPER_ADMIN / COMPANY_ADMIN / Admin: allowed within the company.
     *  - Anyone else (managers): allowed only for employees in their active manager scope
     *    (teams, individual employees, projects, departments) via TeamAccessService.
     */
    public static async resolveAccess(
        requester: TokenPayload,
        targetUserId: string,
        query: DateRangeQuery,
        now: Date = new Date()
    ): Promise<AccessContext> {
        if (!Types.ObjectId.isValid(targetUserId)) {
            throw AppError.badRequest('Invalid user ID parameter');
        }

        const role = (requester.role || '').toUpperCase();
        const isSuperAdmin = role === 'SUPER_ADMIN';
        const isSelf = String(requester.userId) === targetUserId;

        const targetUser: any = await User.findById(targetUserId)
            .select('name email avatar avatarUrl companyId role createdAt')
            .populate('role', 'name')
            .lean();
        if (!targetUser) throw AppError.notFound('User not found');

        const companyId = requester.companyId
            ? String(requester.companyId)
            : isSuperAdmin && targetUser.companyId
                ? String(targetUser.companyId)
                : '';
        if (!companyId || !Types.ObjectId.isValid(companyId)) {
            throw AppError.forbidden('Missing organization context');
        }

        const membership: any = await CompanyMember.findOne({
            companyId: new Types.ObjectId(companyId),
            userId: new Types.ObjectId(targetUserId),
        })
            .populate('roleId', 'name')
            .populate('designationId', 'name')
            .lean();

        const belongs = !!membership || String(targetUser.companyId || '') === companyId;
        if (!belongs) throw AppError.notFound('User not found in this organization');

        if (!isSelf && !isSuperAdmin && !ADMIN_ROLES.includes(role)) {
            let allowed = false;
            try {
                allowed = await TeamAccessService.canAccessEmployee(companyId, String(requester.userId), targetUserId);
            } catch {
                allowed = false;
            }
            if (!allowed) {
                throw AppError.forbidden('You are not authorized to view performance details of this member');
            }
        }

        const company: any = await Company.findById(companyId).select('timezone').lean();
        const period = DateRangeUtil.resolvePeriod(query, company?.timezone, now);

        return { companyId, targetUser, membership, period };
    }

    public static async getPerformanceSummary(
        requester: TokenPayload,
        targetUserId: string,
        query: DateRangeQuery,
        now: Date = new Date()
    ): Promise<PerformanceSummaryResponse> {
        const { companyId, targetUser, membership, period } = await this.resolveAccess(requester, targetUserId, query, now);

        const [attendanceRes, trackingRes, taskRes, projectMetrics, meetingRes] = await Promise.all([
            PerformanceRepository.getAttendanceMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTimeTrackingMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTaskMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getProjectMetrics(companyId, targetUserId),
            PerformanceRepository.getMeetingMetrics(companyId, targetUserId, period),
        ]);

        const productivity = ProductivityService.calculateScore(
            attendanceRes.metrics,
            trackingRes.metrics,
            taskRes.metrics
        );

        AuditLogService.log({
            companyId: new Types.ObjectId(companyId),
            userId: new Types.ObjectId(String(requester.userId)),
            action: AuditAction.USER_PERFORMANCE_VIEW,
            module: 'PERFORMANCE',
            details: `Viewed performance review for user ${targetUser.name} (${targetUserId})`,
            metadata: { targetUserId, range: period.range, from: period.fromDate, to: period.toDate, score: productivity.score },
        } as any).catch(() => { });

        return {
            user: {
                id: String(targetUser._id),
                name: targetUser.name || '',
                email: targetUser.email,
                avatar: targetUser.avatarUrl || targetUser.avatar || null,
                role: membership?.roleId?.name || targetUser.role?.name || null,
                designation: membership?.designationId?.name || null,
                joinDate: membership?.joinedAt || targetUser.createdAt,
            },
            period: DateRangeUtil.toPeriodDto(period),
            productivity,
            attendance: attendanceRes.metrics,
            timeTracking: trackingRes.metrics,
            tasks: taskRes.metrics,
            projects: projectMetrics,
            meetings: meetingRes.metrics,
        };
    }

    public static async getTimeline(
        requester: TokenPayload,
        targetUserId: string,
        query: PagedQuery,
        now: Date = new Date()
    ): Promise<PerformanceTimelineResponse> {
        const { companyId, targetUser, period } = await this.resolveAccess(requester, targetUserId, query, now);
        const page = Math.max(1, query.page || 1);
        const limit = Math.min(100, Math.max(1, query.limit || 25));

        const [attendanceRes, trackingRes, taskActivities, meetingRes] = await Promise.all([
            PerformanceRepository.getAttendanceMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTimeTrackingMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTaskActivities(companyId, targetUserId, period),
            PerformanceRepository.getMeetingMetrics(companyId, targetUserId, period),
        ]);

        const events = TimelineService.buildTimeline(
            attendanceRes.rawLogs,
            trackingRes.rawLogs,
            taskActivities,
            meetingRes.rawLogs,
            { from: period.from, to: period.effectiveTo, userId: targetUserId }
        );

        const total = events.length;
        return {
            user: { id: String(targetUser._id), name: targetUser.name || '' },
            period: DateRangeUtil.toPeriodDto(period),
            timeline: events.slice((page - 1) * limit, page * limit),
            pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
        };
    }

    public static async getTasks(
        requester: TokenPayload,
        targetUserId: string,
        query: PagedQuery,
        now: Date = new Date()
    ): Promise<PerformanceTasksResponse> {
        const { companyId, targetUser, period } = await this.resolveAccess(requester, targetUserId, query, now);

        const [taskRes, detailed] = await Promise.all([
            PerformanceRepository.getTaskMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getDetailedTasks(companyId, targetUserId, period, query.page, query.limit),
        ]);

        return {
            user: { id: String(targetUser._id), name: targetUser.name || '' },
            period: DateRangeUtil.toPeriodDto(period),
            metrics: taskRes.metrics,
            tasks: detailed.tasks,
            pagination: { page: detailed.page, limit: detailed.limit, total: detailed.total, pages: detailed.pages },
        };
    }

    public static async getMeetings(
        requester: TokenPayload,
        targetUserId: string,
        query: PagedQuery,
        now: Date = new Date()
    ): Promise<PerformanceMeetingsResponse> {
        const { companyId, targetUser, period } = await this.resolveAccess(requester, targetUserId, query, now);

        const [meetingRes, detailed] = await Promise.all([
            PerformanceRepository.getMeetingMetrics(companyId, targetUserId, period),
            PerformanceRepository.getDetailedMeetings(companyId, targetUserId, period, query.page, query.limit),
        ]);

        return {
            user: { id: String(targetUser._id), name: targetUser.name || '' },
            period: DateRangeUtil.toPeriodDto(period),
            metrics: meetingRes.metrics,
            meetings: detailed.meetings,
            pagination: { page: detailed.page, limit: detailed.limit, total: detailed.total, pages: detailed.pages },
        };
    }

    /**
     * One row per elapsed day of the period (period timezone). Each column sums exactly to the
     * matching summary total: checkedInMinutes → attendance.totalCheckedInMinutes,
     * trackedMinutes → timeTracking.workMinutes, completedTasksCount → tasks.completed,
     * meetingsCount → meetings.totalMeetings.
     */
    public static async getDailyTrends(
        requester: TokenPayload,
        targetUserId: string,
        query: DateRangeQuery,
        now: Date = new Date()
    ): Promise<PerformanceDailyResponse> {
        const { companyId, targetUser, period } = await this.resolveAccess(requester, targetUserId, query, now);

        const [attendanceRes, trackingRes, taskRes, meetingRes] = await Promise.all([
            PerformanceRepository.getAttendanceMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTimeTrackingMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getTaskMetrics(companyId, targetUserId, period, now),
            PerformanceRepository.getMeetingMetrics(companyId, targetUserId, period),
        ]);

        const attendanceByDay = new Map(attendanceRes.days.map((d) => [d.date, d.minutes]));
        const dailyTrends: DailyTrendItemDto[] = DateRangeUtil.elapsedDates(period).map((date) => ({
            date,
            checkedInMinutes: attendanceByDay.get(date) || 0,
            trackedMinutes: trackingRes.workMinutesByDay.get(date) || 0,
            completedTasksCount: taskRes.completedByDay.get(date) || 0,
            meetingsCount: meetingRes.meetingsByDay.get(date) || 0,
        }));

        return {
            user: { id: String(targetUser._id), name: targetUser.name || '' },
            period: DateRangeUtil.toPeriodDto(period),
            dailyTrends,
        };
    }
}
