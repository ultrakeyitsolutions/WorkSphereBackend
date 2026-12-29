/**
 * Detailed Monitoring — everything about one employee, built only from recorded data.
 *
 * Rules shared by every endpoint:
 *  - Every query is scoped to the company; the employee must be a member of it.
 *  - Days are calendar days in the company timezone (the key attendance uses).
 *  - Task states use the same status classification as the dashboards
 *    (status names, not a `status` field — tasks only have `statusId`).
 *  - Deleted / archived tasks and deleted projects never count.
 *  - Rates are null when there is nothing to measure.
 *  - No N+1 queries: lists are loaded in bulk and paged in the database where possible.
 */
import { Types } from 'mongoose';
import { buildSearchRegex } from '../../../utils/regex';
import { AppError } from '../../../utils/AppError';
import CompanyMember from '../invitations/company-member.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../projects/project.model';
import { ProjectStatus } from '../projects/project.types';
import { Task } from '../../tasks/task.model';
import { Attendance, AttendanceStatus } from '../../attendance/attendance.model';
import AttendanceEvent from '../../attendance/attendance-event.model';
import { AttendanceAdjustment } from '../../attendance/attendance-adjustment.model';
import { AttendanceEventType } from '../../attendance/attendance.types';
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { TimeTracking, TrackingState, IntervalType } from '../../task-tracking/time-tracking.model';
import { TaskActivity } from '../../task-activities/task-activity.model';
import { Meeting } from '../../meetings/models/meeting.model';
import { MeetingParticipant } from '../../meetings/models/meeting-participant.model';
import { MeetingStatus, ParticipantResponseStatus } from '../../meetings/meeting.types';
import { MonitoringActivity } from '../live-monitoring/models/monitoring-activity.model';
import { MonitoringAlert } from '../live-monitoring/models/monitoring-alert.model';
import { EmployeePresenceService } from '../live-monitoring/services/employee-presence.service';
import { MonitoringAlertService } from '../live-monitoring/services/monitoring-alert.service';
import { AlertStatus, IEmployeePresenceRecord, IMonitoringAlertDto } from '../live-monitoring/live-monitoring.types';
import {
    TaskStatusSets,
    TaskFilter,
    and,
    resolveTaskStatusSets,
    isTaskCancelled,
    isTaskCompleted,
    taskCompletedAt,
    taskDueAt,
} from '../../dashboard/utils/dashboard-metrics';
import {
    DetailedDateRangePreset,
    DetailedReportType,
    IAlertsResponse,
    IAttendanceDayDto,
    IAttendanceResponse,
    IAttendanceStatsDto,
    IDirectoryItem,
    IDirectoryResponse,
    IDirectorySummary,
    ILiveStateDto,
    IMeetingDto,
    IMeetingsResponse,
    IOverviewDto,
    IPersonRef,
    IProfileDto,
    IProjectDto,
    IProjectsResponse,
    IRangeDto,
    IResolvedRange,
    ITaskDto,
    ITasksResponse,
    ITimelineEntryDto,
    ITimelineResponse,
    IWorkSessionDto,
    TaskGroup,
    TaskStatusGroup,
} from './detailed-monitoring.types';
import { MS_PER_MIN, decodeCursor, encodeCursor, endOfDay, minutesToHours, ratio, resolveRange, startOfDay, sumBreakMinutes, timeInZone, toCsv } from './detailed-monitoring.utils';

type Id = Types.ObjectId;
const oid = (v: string | Id) => (typeof v === 'string' ? new Types.ObjectId(v) : v);
const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : null);
const ACTIVE_TRACKING = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];
const PRESENT_STATUSES = new Set<string>([AttendanceStatus.PRESENT, AttendanceStatus.CHECKED_IN, AttendanceStatus.CHECKED_OUT]);
const OPEN_ALERT = [AlertStatus.ACTIVE, AlertStatus.ACKNOWLEDGED];
const clampPage = (p?: number) => Math.max(1, Math.floor(p || 1));
const clampLimit = (l: number | undefined, def: number, max = 100) => Math.min(max, Math.max(1, Math.floor(l || def)));

interface Ctx {
    companyId: Id;
    employeeId: Id;
    employeeIdStr: string;
    tz: string;
    member: any;
    /** Joining date → leaving date (or today while still employed), in the company timezone. */
    employment: { startDate: string; endDate: string; ongoing: boolean; joinedAt: Date | null; leftAt: Date | null };
}

/** Longest period an export may cover (exports are not limited to a year). */
const EXPORT_MAX_DAYS = 366 * 40;
/** Safety ceiling for activity rows in one export (well under Excel's 1,048,576-row limit). */
const EXPORT_MAX_ACTIVITY_ROWS = 250_000;

/** Works out the employment window from the membership row. */
const employmentOf = (member: any, tz: string, now: Date) => {
    const joinedAt: Date | null = member.joinedAt ? new Date(member.joinedAt) : member.userId?.createdAt ? new Date(member.userId.createdAt) : null;
    const ongoing = (member.status || 'ACTIVE') === 'ACTIVE';
    // Older inactive rows have no leftAt yet: the last change to the row is the best evidence of when they left.
    const leftAt: Date | null = ongoing ? null : member.leftAt ? new Date(member.leftAt) : member.updatedAt ? new Date(member.updatedAt) : null;
    const today = TimezoneUtils.formatDateInTimezone(now, tz);
    let startDate = joinedAt ? TimezoneUtils.formatDateInTimezone(joinedAt, tz) : today;
    let endDate = leftAt ? TimezoneUtils.formatDateInTimezone(leftAt, tz) : today;
    if (endDate > today) endDate = today;
    if (startDate > endDate) startDate = endDate;
    return { startDate, endDate, ongoing, joinedAt, leftAt };
};

/** Worked seconds of a timer session, including a WORK interval that is still running. */
const sessionSeconds = (d: any, now: Date) => {
    let s = d.workedSeconds || 0;
    if (ACTIVE_TRACKING.includes(d.state)) {
        const running = (d.intervals || []).find((i: any) => i.type === IntervalType.WORK && !i.endedAt);
        if (running?.startedAt) s += Math.max(0, Math.floor((now.getTime() - new Date(running.startedAt).getTime()) / 1000));
    }
    return s;
};

const isRunningSession = (d: any) =>
    d.state === TrackingState.TRACKING && (d.intervals || []).some((i: any) => i.type === IntervalType.WORK && !i.endedAt);

const estimateMinutes = (t: any) => (t.estimatedTime?.hours || 0) * 60 + (t.estimatedTime?.minutes || 0);

const statusGroup = (t: any, S: TaskStatusSets): TaskStatusGroup => {
    if (isTaskCancelled(t, S)) return 'cancelled';
    if (isTaskCompleted(t, S)) return 'done';
    const sid = t.statusId ? String(t.statusId?._id ?? t.statusId) : '';
    const has = (ids: Id[]) => !!sid && ids.some((x) => String(x) === sid);
    if (has(S.blockedIds)) return 'blocked';
    if (has(S.reviewIds)) return 'review';
    if (has(S.inProgressIds)) return 'in_progress';
    return 'open';
};

const isPresentDay = (a: any) => PRESENT_STATUSES.has(a.status) || (a.status === AttendanceStatus.PENDING && !!a.actual?.firstCheckIn);
const isLateDay = (a: any) => a.punchStatus === 'LATE' || (a.metrics?.lateMinutes || 0) > 0;

const toRangeDto = (r: IResolvedRange): IRangeDto => ({
    preset: r.preset,
    startDate: r.startDate,
    endDate: r.endDate,
    timezone: r.timezone,
    days: r.days.length,
});

const emptyLive = (): ILiveStateDto => ({
    presence: 'OFFLINE',
    workStatus: 'OFFLINE',
    attendanceStatus: 'NOT_CHECKED_IN',
    checkInTime: null,
    checkOutTime: null,
    workedMinutesToday: 0,
    breakMinutesToday: 0,
    breakStartedAt: null,
    breakType: null,
    isLate: false,
    lateMinutes: 0,
    currentTask: null,
    timerStartedAt: null,
    lastSeenAt: null,
});

const liveFromPresence = (p?: IEmployeePresenceRecord | null): ILiveStateDto => {
    if (!p) return emptyLive();
    const t = p.currentTask;
    return {
        presence: p.presenceStatus,
        workStatus: p.workStatus,
        attendanceStatus: p.attendanceStatus || 'NOT_CHECKED_IN',
        checkInTime: iso(p.checkInTime as any),
        checkOutTime: iso(p.checkOutTime as any),
        workedMinutesToday: p.workDurationMinutes || 0,
        breakMinutesToday: p.breakMinutesToday || 0,
        breakStartedAt: p.breakStartedAt ?? null,
        breakType: p.breakType ?? null,
        isLate: !!p.isLate,
        lateMinutes: p.lateMinutes || 0,
        currentTask: t
            ? {
                  id: String(t.taskId || t.id),
                  title: t.taskTitle || t.title || 'Task',
                  taskNumber: t.taskNumber || null,
                  status: t.taskStatus || t.status || null,
                  projectId: t.projectId || null,
                  projectName: t.projectName && t.projectName !== '—' ? t.projectName : null,
              }
            : null,
        timerStartedAt: p.timerStartedAt ?? null,
        lastSeenAt: iso(p.lastSeenAt as any),
    };
};

const alertDto = (a: any): IMonitoringAlertDto => ({
    id: String(a._id),
    companyId: String(a.companyId),
    alertType: a.alertType,
    severity: a.severity,
    title: a.title,
    summary: a.summary,
    resourceType: a.resourceType,
    resourceId: a.resourceId ? String(a.resourceId) : undefined,
    status: a.status,
    acknowledgedBy: a.acknowledgedById?._id ? { id: String(a.acknowledgedById._id), name: a.acknowledgedById.name || 'Admin' } : null,
    acknowledgedAt: a.acknowledgedAt || null,
    resolvedBy: a.resolvedById?._id ? { id: String(a.resolvedById._id), name: a.resolvedById.name || 'Admin' } : null,
    resolvedAt: a.resolvedAt || null,
    createdAt: a.createdAt,
    metadata: a.metadata || {},
});

const timelineDto = (a: any, employeeIdStr: string): ITimelineEntryDto => ({
    id: String(a._id),
    eventType: a.eventType,
    summary: a.summary,
    occurredAt: new Date(a.occurredAt).toISOString(),
    actorName: a.actorName || 'System',
    isSelf: !!a.actorId && String(a.actorId) === employeeIdStr,
    project: a.projectId ? { id: String(a.projectId), name: a.projectName || 'Project' } : null,
    task: a.taskId ? { id: String(a.taskId), title: a.taskTitle || 'Task' } : null,
});

/** Timeline categories → event type prefixes. */
const TIMELINE_CATEGORIES: Record<string, RegExp> = {
    task: /^task\./,
    attendance: /^(attendance|break)\./,
    meeting: /^meeting\./,
    project: /^project\./,
    presence: /^(presence|employee)\./,
    alert: /^alert\./,
};

export class DetailedMonitoringService {
    // ── Shared context ────────────────────────────────────────────────────────

    /** Loads the member (with user / designation / role) and the company timezone. 404 when not a member. */
    private static async context(companyId: string, employeeId: string): Promise<Ctx> {
        if (!Types.ObjectId.isValid(employeeId)) throw AppError.notFound("We couldn't find this person.");
        const [member, tz] = await Promise.all([
            CompanyMember.findOne({ companyId: oid(companyId), userId: oid(employeeId) })
                .populate('userId', 'name email avatar phoneNumber createdAt')
                .populate('designationId', 'name department')
                .populate('roleId', 'name')
                .lean(),
            TimezoneUtils.getCompanyTimezone(companyId),
        ]);
        if (!member || !(member as any).userId) throw AppError.notFound("This person isn't a member of your company.");
        return {
            companyId: oid(companyId),
            employeeId: oid(employeeId),
            employeeIdStr: employeeId,
            tz,
            member,
            employment: employmentOf(member, tz, new Date()),
        };
    }

    /** Task filter for "tasks assigned to this person" (same scope rules as dashboards). */
    private static async taskScope(ctx: Ctx) {
        const [S, liveProjectIds] = await Promise.all([
            resolveTaskStatusSets(ctx.companyId),
            Project.find({ companyId: ctx.companyId, deletedAt: null }).distinct('_id') as Promise<Id[]>,
        ]);
        const base = {
            companyId: ctx.companyId,
            assignedToId: ctx.employeeId,
            projectId: { $in: liveProjectIds },
            isArchived: { $ne: true },
            isActive: { $ne: false },
            deletedAt: null,
        };
        return { S, base };
    }

    /** Company projects this person is on (team member or lead). */
    private static async memberProjects(ctx: Ctx) {
        const [teamIds, leadIds] = await Promise.all([
            ProjectTeamMember.find({ userId: ctx.employeeId }).distinct('projectId') as Promise<Id[]>,
            ProjectInCharge.find({ userId: ctx.employeeId }).distinct('projectId') as Promise<Id[]>,
        ]);
        const all = [...teamIds, ...leadIds];
        if (!all.length) return { projects: [] as any[], leadSet: new Set<string>() };
        const projects = await Project.find({ _id: { $in: all }, companyId: ctx.companyId, deletedAt: null })
            .select('name status priority startDate endDate')
            .sort({ updatedAt: -1 })
            .lean();
        return { projects, leadSet: new Set(leadIds.map(String)) };
    }

    /** Alerts about this person, or about tasks assigned to them. */
    private static async alertFilter(ctx: Ctx, taskIds?: Id[]): Promise<Record<string, any>> {
        const ids =
            taskIds ??
            ((await Task.find({ companyId: ctx.companyId, assignedToId: ctx.employeeId, deletedAt: null }).distinct('_id')) as Id[]);
        return {
            companyId: ctx.companyId,
            $or: [
                { resourceId: ctx.employeeId },
                { 'metadata.employeeId': ctx.employeeIdStr },
                ...(ids.length ? [{ resourceType: 'TASK', resourceId: { $in: ids } }] : []),
            ],
        };
    }

    private static async rangeFor(ctx: Ctx, preset?: DetailedDateRangePreset, startDate?: string, endDate?: string, maxDays?: number) {
        return resolveRange(ctx.tz, preset, startDate, endDate, new Date(), { employment: ctx.employment, maxDays });
    }

    /** Managers = leads of the projects this person works on (excluding themselves). */
    private static async managersOf(ctx: Ctx, projectIds: Id[]): Promise<IPersonRef[]> {
        if (!projectIds.length) return [];
        const leads = await ProjectInCharge.find({ projectId: { $in: projectIds }, userId: { $ne: ctx.employeeId } })
            .populate('userId', 'name avatar')
            .lean();
        const count = new Map<string, { ref: IPersonRef; n: number }>();
        for (const l of leads as any[]) {
            const u = l.userId;
            if (!u?._id) continue;
            const k = String(u._id);
            const cur = count.get(k) || { ref: { id: k, name: u.name || 'Unknown', avatar: u.avatar || null }, n: 0 };
            cur.n++;
            count.set(k, cur);
        }
        return [...count.values()].sort((a, b) => b.n - a.n).slice(0, 3).map((x) => x.ref);
    }

    // ── 1. Directory ──────────────────────────────────────────────────────────

    public static async getEmployeeDirectory(
        companyId: string,
        params: {
            search?: string;
            designationId?: string;
            departmentId?: string;
            workStatus?: string;
            presence?: 'ONLINE' | 'OFFLINE';
            attendanceStatus?: string;
            projectId?: string;
            onlyWithAlerts?: boolean;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
            page?: number;
            limit?: number;
            pageSize?: number;
        } = {}
    ): Promise<IDirectoryResponse> {
        const companyObjId = oid(companyId);
        const [presence, members, tz] = await Promise.all([
            EmployeePresenceService.resolveCompanyEmployeesPresence(companyId),
            CompanyMember.find({ companyId: companyObjId, status: 'ACTIVE' })
                .select('userId designationId roleId')
                .populate('designationId', 'name')
                .populate('roleId', 'name')
                .lean(),
            TimezoneUtils.getCompanyTimezone(companyId),
        ]);

        const memberByUser = new Map<string, any>();
        for (const m of members as any[]) if (m.userId) memberByUser.set(String(m.userId), m);

        const userIds = presence.map((p) => oid(p.employeeId));
        const alertCounts = userIds.length
            ? await MonitoringAlert.aggregate([
                  { $match: { companyId: companyObjId, status: { $in: OPEN_ALERT }, resourceId: { $in: userIds } } },
                  { $group: { _id: '$resourceId', n: { $sum: 1 } } },
              ])
            : [];
        const alertsByUser = new Map<string, number>(alertCounts.map((a: any) => [String(a._id), a.n]));

        let rows: IDirectoryItem[] = presence.map((p) => {
            const m = memberByUser.get(p.employeeId);
            return {
                employeeId: p.employeeId,
                name: p.name || 'Unknown',
                email: p.email || '',
                avatar: p.avatar || null,
                designation: m?.designationId?.name || p.designation || null,
                designationId: m?.designationId?._id ? String(m.designationId._id) : null,
                department: p.department || null,
                role: m?.roleId?.name || null,
                openAlerts: alertsByUser.get(p.employeeId) || 0,
                ...liveFromPresence(p),
            };
        });

        // Company-wide counts (before filters) so the summary never changes with paging.
        const summary: IDirectorySummary = {
            total: rows.length,
            online: rows.filter((r) => r.presence === 'ONLINE').length,
            checkedIn: rows.filter((r) => !!r.checkInTime && !r.checkOutTime).length,
            working: rows.filter((r) => r.workStatus === 'WORKING').length,
            onBreak: rows.filter((r) => r.workStatus === 'ON_BREAK').length,
            inMeeting: rows.filter((r) => r.workStatus === 'IN_MEETING').length,
            idle: rows.filter((r) => r.workStatus === 'IDLE').length,
            checkedOut: rows.filter((r) => r.workStatus === 'CHECKED_OUT').length,
            notIn: rows.filter((r) => r.workStatus === 'OFFLINE').length,
            onLeave: rows.filter((r) => r.workStatus === 'ON_LEAVE').length,
            late: rows.filter((r) => r.isLate).length,
            openAlerts: rows.reduce((s, r) => s + r.openAlerts, 0),
        };

        const designationMap = new Map<string, string>();
        for (const r of rows) if (r.designationId && r.designation) designationMap.set(r.designationId, r.designation);

        // Filters
        const q = params.search?.trim().toLowerCase();
        if (q) {
            rows = rows.filter((r) =>
                [r.name, r.email, r.designation, r.department, r.role, r.currentTask?.title].some((v) => v && v.toLowerCase().includes(q))
            );
        }
        const designationId = params.designationId || params.departmentId;
        if (designationId) rows = rows.filter((r) => r.designationId === designationId);
        if (params.workStatus) {
            const ws = params.workStatus === 'NOT_RECORDED' ? 'OFFLINE' : params.workStatus;
            rows = ws === 'CHECKED_IN' ? rows.filter((r) => !!r.checkInTime && !r.checkOutTime) : rows.filter((r) => r.workStatus === ws);
        }
        if (params.presence) rows = rows.filter((r) => r.presence === params.presence);
        if (params.attendanceStatus === 'LATE') rows = rows.filter((r) => r.isLate);
        else if (params.attendanceStatus) rows = rows.filter((r) => r.attendanceStatus === params.attendanceStatus);
        if (params.projectId) rows = rows.filter((r) => r.currentTask?.projectId === params.projectId);
        if (params.onlyWithAlerts) rows = rows.filter((r) => r.openAlerts > 0);

        // Sorting
        const dir = params.sortOrder === 'asc' ? 1 : -1;
        const STATUS_ORDER: Record<string, number> = { WORKING: 0, IN_MEETING: 1, ON_BREAK: 2, IDLE: 3, CHECKED_OUT: 4, ON_LEAVE: 5, OFFLINE: 6 };
        const time = (s: string | null) => (s ? new Date(s).getTime() : 0);
        switch (params.sortBy) {
            case 'name':
                rows.sort((a, b) => a.name.localeCompare(b.name) * (params.sortOrder === 'desc' ? -1 : 1));
                break;
            case 'status':
                rows.sort((a, b) => (STATUS_ORDER[a.workStatus] ?? 9) - (STATUS_ORDER[b.workStatus] ?? 9) || a.name.localeCompare(b.name));
                break;
            case 'alerts':
                rows.sort((a, b) => (b.openAlerts - a.openAlerts) * (dir === -1 ? 1 : -1) || a.name.localeCompare(b.name));
                break;
            case 'worked':
                rows.sort((a, b) => (b.workedMinutesToday - a.workedMinutesToday) * (dir === -1 ? 1 : -1) || a.name.localeCompare(b.name));
                break;
            case 'checkIn':
                rows.sort((a, b) => (time(a.checkInTime) || Infinity) - (time(b.checkInTime) || Infinity) || a.name.localeCompare(b.name));
                break;
            default:
                // Most recent activity first: who is working now, then last seen.
                rows.sort(
                    (a, b) =>
                        (STATUS_ORDER[a.workStatus] ?? 9) - (STATUS_ORDER[b.workStatus] ?? 9) ||
                        time(b.lastSeenAt) - time(a.lastSeenAt) ||
                        a.name.localeCompare(b.name)
                );
        }

        const total = rows.length;
        const limit = clampLimit(params.pageSize || params.limit, 24);
        const lastPage = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(clampPage(params.page), lastPage);
        return {
            employees: rows.slice((page - 1) * limit, page * limit),
            total,
            page,
            limit,
            summary,
            designations: [...designationMap.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
            timezone: tz,
            generatedAt: new Date().toISOString(),
        };
    }

    // ── 2. Profile ────────────────────────────────────────────────────────────

    public static async getEmployeeProfile(companyId: string, employeeId: string): Promise<IProfileDto> {
        const ctx = await this.context(companyId, employeeId);
        const m = ctx.member;
        const user = m.userId;

        const [presence, { projects }, taskIds] = await Promise.all([
            EmployeePresenceService.resolveCompanyEmployeesPresence(companyId),
            this.memberProjects(ctx),
            Task.find({ companyId: ctx.companyId, assignedToId: ctx.employeeId, deletedAt: null }).distinct('_id') as Promise<Id[]>,
        ]);
        const activeProjectIds = projects
            .filter((p: any) => ![ProjectStatus.ARCHIVED, ProjectStatus.CANCELLED, ProjectStatus.COMPLETED].includes(p.status))
            .map((p: any) => p._id);
        const [managers, openAlerts] = await Promise.all([
            this.managersOf(ctx, activeProjectIds.length ? activeProjectIds : projects.map((p: any) => p._id)),
            MonitoringAlert.countDocuments({ ...(await this.alertFilter(ctx, taskIds)), status: { $in: OPEN_ALERT } }),
        ]);

        return {
            employeeId,
            name: user.name || 'Unknown',
            email: user.email || '',
            avatar: user.avatar || null,
            phone: user.phoneNumber || null,
            employeeCode: m.biometricId || null,
            designation: m.designationId?.name || null,
            department: m.designationId?.department || null,
            role: m.roleId?.name || null,
            memberType: m.memberType || 'EMPLOYEE',
            memberStatus: m.status || 'ACTIVE',
            joinedAt: iso(ctx.employment.joinedAt),
            leftAt: iso(ctx.employment.leftAt),
            employment: {
                startDate: ctx.employment.startDate,
                endDate: ctx.employment.endDate,
                ongoing: ctx.employment.ongoing,
                days:
                    Math.round(
                        (Date.parse(`${ctx.employment.endDate}T00:00:00Z`) - Date.parse(`${ctx.employment.startDate}T00:00:00Z`)) / 86_400_000
                    ) + 1,
            },
            managers,
            timezone: ctx.tz,
            live: liveFromPresence(presence.find((p) => p.employeeId === employeeId)),
            openAlerts,
        };
    }

    // ── 3. Overview (period summary + charts) ─────────────────────────────────

    public static async getEmployeeOverview(
        companyId: string,
        employeeId: string,
        params: { dateRange?: DetailedDateRangePreset; startDate?: string; endDate?: string; all?: boolean } = {}
    ): Promise<IOverviewDto> {
        const ctx = await this.context(companyId, employeeId);
        const range = await this.rangeFor(ctx, params.dateRange, params.startDate, params.endDate, params.all ? EXPORT_MAX_DAYS : undefined);
        const now = new Date();
        const { S, base } = await this.taskScope(ctx);

        const [attendance, sessions, openTasks, completedTasks, meetings, { projects }, taskIds, recent] = await Promise.all([
            this.loadAttendanceDays(ctx, range, now),
            TimeTracking.find({ companyId: ctx.companyId, userId: ctx.employeeId, startedAt: { $gte: range.start, $lte: range.end } })
                .select('projectId startedAt workedSeconds state intervals')
                .populate('projectId', 'name')
                .lean(),
            Task.find(and(base, TaskFilter.open(S))).select('statusId dueDate deliveryDate').lean(),
            Task.find(and(base, TaskFilter.completedBetween(S, range.start, range.end)))
                .select('statusId completedDate updatedAt dueDate deliveryDate')
                .lean(),
            this.loadMeetings(ctx, { from: range.start, to: range.end }),
            this.memberProjects(ctx),
            Task.find({ companyId: ctx.companyId, assignedToId: ctx.employeeId, deletedAt: null }).distinct('_id') as Promise<Id[]>,
            MonitoringActivity.find({ companyId: ctx.companyId, $or: [{ employeeId: ctx.employeeId }, { actorId: ctx.employeeId }] })
                .sort({ occurredAt: -1, _id: -1 })
                .limit(6)
                .lean(),
        ]);
        const alerts = await MonitoringAlert.find({ ...(await this.alertFilter(ctx, taskIds)), status: { $in: OPEN_ALERT } })
            .sort({ createdAt: -1 })
            .limit(5)
            .lean();

        // Task counts
        let inProgress = 0, inReview = 0, blocked = 0, overdue = 0;
        for (const t of openTasks as any[]) {
            const g = statusGroup(t, S);
            if (g === 'in_progress') inProgress++;
            if (g === 'review') inReview++;
            if (g === 'blocked') blocked++;
            const due = taskDueAt(t);
            if (due && due < now) overdue++;
        }
        let completedOnTime = 0, completedWithDue = 0;
        const completedByDay = new Map<string, number>();
        for (const t of completedTasks as any[]) {
            const at = taskCompletedAt(t, S);
            if (!at) continue;
            const day = TimezoneUtils.formatDateInTimezone(at, ctx.tz);
            completedByDay.set(day, (completedByDay.get(day) || 0) + 1);
            const due = taskDueAt(t);
            if (due) {
                completedWithDue++;
                if (day <= TimezoneUtils.formatDateInTimezone(due, ctx.tz)) completedOnTime++;
            }
        }

        // Tracked time per day & project
        const trackedByDay = new Map<string, number>();
        const byProject = new Map<string, { name: string; seconds: number }>();
        let trackedSeconds = 0;
        for (const s of sessions as any[]) {
            const secs = sessionSeconds(s, now);
            trackedSeconds += secs;
            const day = TimezoneUtils.formatDateInTimezone(new Date(s.startedAt), ctx.tz);
            trackedByDay.set(day, (trackedByDay.get(day) || 0) + secs);
            const pid = s.projectId?._id ? String(s.projectId._id) : 'none';
            const cur = byProject.get(pid) || { name: s.projectId?.name || 'No project', seconds: 0 };
            cur.seconds += secs;
            byProject.set(pid, cur);
        }

        const dayMap = new Map(attendance.days.map((d) => [d.date, d]));
        const daily = range.days.map((date) => {
            const a = dayMap.get(date);
            return {
                date,
                status: a?.status ?? null,
                workedMinutes: a?.workedMinutes ?? 0,
                breakMinutes: a?.breakMinutes ?? 0,
                overtimeMinutes: a?.overtimeMinutes ?? 0,
                trackedMinutes: Math.round((trackedByDay.get(date) || 0) / 60),
                tasksCompleted: completedByDay.get(date) || 0,
            };
        });

        const projectTime = [...byProject.entries()]
            .map(([projectId, v]) => ({
                projectId,
                projectName: v.name,
                trackedMinutes: Math.round(v.seconds / 60),
                percent: trackedSeconds > 0 ? Math.round((v.seconds / trackedSeconds) * 100) : 0,
            }))
            .filter((p) => p.trackedMinutes > 0)
            .sort((a, b) => b.trackedMinutes - a.trackedMinutes);

        const activeProjects = projects.filter((p: any) => p.status === ProjectStatus.ACTIVE || p.status === ProjectStatus.ON_HOLD).length;

        return {
            employeeId,
            range: toRangeDto(range),
            time: {
                workedMinutes: attendance.totals.workedMinutes,
                scheduledMinutes: attendance.totals.scheduledMinutes,
                breakMinutes: attendance.totals.breakMinutes,
                overtimeMinutes: attendance.totals.overtimeMinutes,
                trackedMinutes: Math.round(trackedSeconds / 60),
                averageWorkedMinutesPerDay: attendance.totals.averageWorkedMinutesPerDay,
            },
            attendance: attendance.stats,
            tasks: {
                open: openTasks.length,
                inProgress,
                inReview,
                blocked,
                overdue,
                completedInPeriod: completedTasks.length,
                completedOnTime,
                onTimeRate: ratio(completedOnTime, completedWithDue),
            },
            projects: { active: activeProjects },
            meetings: {
                invited: meetings.items.length,
                attended: meetings.items.filter((x) => x.attended).length,
                minutes: meetings.items.reduce((s, x) => s + (x.attendedMinutes || 0), 0),
            },
            daily,
            projectTime,
            openAlerts: alerts.map(alertDto),
            recentActivity: recent.map((a) => timelineDto(a, employeeId)),
        };
    }

    /** Alias kept for the /analytics endpoint and older clients. */
    public static async getEmployeeAnalytics(
        companyId: string,
        employeeId: string,
        params: { dateRange?: DetailedDateRangePreset; startDate?: string; endDate?: string } = {}
    ) {
        return this.getEmployeeOverview(companyId, employeeId, { ...params, dateRange: params.dateRange || 'LAST_30_DAYS' });
    }

    // ── 4. Attendance ─────────────────────────────────────────────────────────

    /** Attendance rows for a range with real break time (from break events) and live worked time for an open day. */
    private static async loadAttendanceDays(ctx: Ctx, range: IResolvedRange, now: Date, withDetails = false) {
        const query = Attendance.find({
            companyId: ctx.companyId,
            employeeId: ctx.employeeId,
            date: { $gte: range.startDate, $lte: range.endDate },
        }).sort({ date: -1 });
        if (withDetails) query.populate('shiftId', 'name startTime endTime');
        const docs = await query.lean();

        const ids = (docs as any[]).map((d) => d._id);
        const events = ids.length
            ? await AttendanceEvent.find({
                  attendanceId: { $in: ids },
                  type: { $in: [AttendanceEventType.BREAK_START, AttendanceEventType.BREAK_END] },
              })
                  .select('attendanceId type timestamp')
                  .lean()
            : [];
        const eventsByAttendance = new Map<string, any[]>();
        for (const e of events as any[]) {
            const k = String(e.attendanceId);
            if (!eventsByAttendance.has(k)) eventsByAttendance.set(k, []);
            eventsByAttendance.get(k)!.push(e);
        }

        const days = (docs as any[]).map((a) => {
            const checkIn = a.actual?.firstCheckIn ? new Date(a.actual.firstCheckIn) : null;
            const checkOut = a.actual?.lastCheckOut ? new Date(a.actual.lastCheckOut) : null;
            const isOpenNow = !!checkIn && !checkOut && a.date >= TimezoneUtils.addDaysToDateString(range.today, -1);
            const brk = sumBreakMinutes(eventsByAttendance.get(String(a._id)) || [], checkOut ?? (isOpenNow ? now : null));
            let workedMinutes = a.actual?.workedMinutes || 0;
            if (!workedMinutes && checkIn && checkOut) {
                workedMinutes = Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / MS_PER_MIN) - brk.minutes);
            }
            if (isOpenNow) workedMinutes = Math.max(0, Math.round((now.getTime() - checkIn!.getTime()) / MS_PER_MIN) - brk.minutes);
            return {
                doc: a,
                date: a.date as string,
                status: (isPresentDay(a) ? AttendanceStatus.PRESENT : a.status) as string,
                rawStatus: a.status as string,
                checkIn,
                checkOut,
                scheduledMinutes: a.scheduled?.workingMinutes ?? 0,
                workedMinutes,
                breakMinutes: brk.minutes,
                breakCount: brk.count,
                lateMinutes: a.metrics?.lateMinutes || 0,
                earlyLeaveMinutes: a.metrics?.earlyLeaveMinutes || 0,
                overtimeMinutes: a.metrics?.overtimeMinutes || 0,
                isLate: isLateDay(a),
                isMissingCheckOut: !!checkIn && !checkOut && !isOpenNow,
                isOpenNow,
            };
        });

        const stats: IAttendanceStatsDto = {
            recordedDays: days.length,
            presentDays: days.filter((d) => isPresentDay(d.doc)).length,
            absentDays: days.filter((d) => d.rawStatus === AttendanceStatus.ABSENT).length,
            lateDays: days.filter((d) => d.isLate).length,
            halfDays: days.filter((d) => d.rawStatus === AttendanceStatus.HALF_DAY).length,
            leaveDays: days.filter((d) => d.rawStatus === AttendanceStatus.LEAVE).length,
            holidayDays: days.filter((d) => d.rawStatus === AttendanceStatus.HOLIDAY || d.rawStatus === AttendanceStatus.WEEK_OFF).length,
            missingCheckouts: days.filter((d) => d.isMissingCheckOut).length,
            attendanceRate: null,
        };
        const workingDays = stats.presentDays + stats.halfDays + stats.absentDays;
        stats.attendanceRate = ratio(stats.presentDays + stats.halfDays * 0.5, workingDays);

        const worked = days.reduce((s, d) => s + d.workedMinutes, 0);
        const daysWorked = days.filter((d) => d.workedMinutes > 0).length;
        const totals = {
            workedMinutes: worked,
            scheduledMinutes: days.filter((d) => isPresentDay(d.doc) || d.rawStatus === AttendanceStatus.HALF_DAY).reduce((s, d) => s + d.scheduledMinutes, 0),
            breakMinutes: days.reduce((s, d) => s + d.breakMinutes, 0),
            overtimeMinutes: days.reduce((s, d) => s + d.overtimeMinutes, 0),
            lateMinutes: days.reduce((s, d) => s + d.lateMinutes, 0),
            averageWorkedMinutesPerDay: daysWorked ? Math.round(worked / daysWorked) : 0,
        };
        return { days, stats, totals };
    }

    public static async getEmployeeAttendanceHistory(
        companyId: string,
        employeeId: string,
        params: {
            dateRange?: DetailedDateRangePreset;
            startDate?: string;
            endDate?: string;
            month?: string;
            year?: string;
            page?: number;
            limit?: number;
            /** Internal (exports): return every record and allow ranges longer than a year. */
            all?: boolean;
        } = {}
    ): Promise<IAttendanceResponse> {
        const ctx = await this.context(companyId, employeeId);
        let { startDate, endDate } = params;
        if (!startDate && params.month && params.year) {
            const y = Number(params.year);
            const mo = Number(params.month);
            if (y > 1999 && mo >= 1 && mo <= 12) {
                startDate = `${y}-${String(mo).padStart(2, '0')}-01`;
                const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
                endDate = `${y}-${String(mo).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
            }
        }
        const range = await this.rangeFor(
            ctx,
            startDate && endDate ? 'CUSTOM' : params.dateRange || 'LAST_30_DAYS',
            startDate,
            endDate,
            params.all ? EXPORT_MAX_DAYS : undefined
        );
        const now = new Date();

        const [att, adjustments, sessions] = await Promise.all([
            this.loadAttendanceDays(ctx, range, now, true),
            AttendanceAdjustment.find({
                companyId: ctx.companyId,
                employeeId: ctx.employeeId,
                date: { $gte: range.startDate, $lte: range.endDate },
            })
                .populate('approvedBy', 'name')
                .sort({ createdAt: -1 })
                .lean(),
            TimeTracking.find({ companyId: ctx.companyId, userId: ctx.employeeId, startedAt: { $gte: range.start, $lte: range.end } })
                .select('taskId projectId startedAt endedAt workedSeconds state intervals')
                .populate('taskId', 'title taskNumber')
                .populate('projectId', 'name')
                .sort({ startedAt: 1 })
                .lean(),
        ]);

        const adjByDate = new Map<string, IAttendanceDayDto['adjustments']>();
        for (const a of adjustments as any[]) {
            const list = adjByDate.get(a.date) || [];
            list.push({
                id: String(a._id),
                status: a.status,
                reason: a.reason || '',
                createdAt: iso(a.createdAt) || '',
                reviewedBy: a.approvedBy?.name || null,
                rejectionReason: a.rejectionReason || null,
            });
            adjByDate.set(a.date, list);
        }

        const sessionsByDate = new Map<string, IWorkSessionDto[]>();
        let trackedTotal = 0;
        for (const s of sessions as any[]) {
            const date = TimezoneUtils.formatDateInTimezone(new Date(s.startedAt), ctx.tz);
            const minutes = Math.round(sessionSeconds(s, now) / 60);
            trackedTotal += minutes;
            const list = sessionsByDate.get(date) || [];
            list.push({
                id: String(s._id),
                startedAt: new Date(s.startedAt).toISOString(),
                endedAt: iso(s.endedAt),
                minutes,
                isRunning: isRunningSession(s),
                taskId: s.taskId?._id ? String(s.taskId._id) : null,
                taskTitle: s.taskId?.title || null,
                taskNumber: s.taskId?.taskNumber || null,
                projectName: s.projectId?.name || null,
            });
            sessionsByDate.set(date, list);
        }

        const records: IAttendanceDayDto[] = att.days.map((d) => {
            const a = d.doc;
            const daySessions = sessionsByDate.get(d.date) || [];
            return {
                attendanceId: String(a._id),
                date: d.date,
                status: d.isOpenNow ? 'CHECKED_IN' : d.status,
                checkInTime: iso(d.checkIn),
                checkOutTime: iso(d.checkOut),
                scheduledMinutes: d.scheduledMinutes,
                workedMinutes: d.workedMinutes,
                breakMinutes: d.breakMinutes,
                breakCount: d.breakCount,
                lateMinutes: d.lateMinutes,
                earlyLeaveMinutes: d.earlyLeaveMinutes,
                overtimeMinutes: d.overtimeMinutes,
                isLate: d.isLate,
                isMissingCheckOut: d.isMissingCheckOut,
                isEdited: a.source === 'ADJUSTMENT',
                shift: a.shiftId?.name
                    ? { name: a.shiftId.name, startTime: a.shiftId.startTime || null, endTime: a.shiftId.endTime || null }
                    : a.scheduled?.shiftName
                      ? { name: a.scheduled.shiftName, startTime: timeInZone(a.scheduled.startTime, ctx.tz) || null, endTime: timeInZone(a.scheduled.endTime, ctx.tz) || null }
                      : null,
                leave: a.leave?.leaveType ? { leaveType: a.leave.leaveType, durationType: a.leave.durationType || 'FULL_DAY' } : null,
                holidayName: a.holiday?.holidayName || null,
                adjustments: adjByDate.get(d.date) || [],
                sessions: daySessions,
                trackedMinutes: daySessions.reduce((s, x) => s + x.minutes, 0),
            };
        });

        const total = records.length;
        const limit = params.all ? Math.max(1, total) : clampLimit(params.limit, 31, 400);
        const page = clampPage(params.page);
        return {
            range: toRangeDto(range),
            records: records.slice((page - 1) * limit, page * limit),
            summary: { ...att.stats, ...att.totals, trackedMinutes: trackedTotal },
            total,
            page,
            limit,
        };
    }

    // ── 5. Projects ───────────────────────────────────────────────────────────

    public static async getEmployeeProjects(
        companyId: string,
        employeeId: string,
        params: { status?: string; search?: string; page?: number; limit?: number } = {}
    ): Promise<IProjectsResponse> {
        const ctx = await this.context(companyId, employeeId);
        const { projects, leadSet } = await this.memberProjects(ctx);
        const empty: IProjectsResponse = { projects: [], total: 0, counts: { all: 0, active: 0, onHold: 0, completed: 0, closed: 0 } };
        if (!projects.length) return empty;

        const ids = projects.map((p: any) => p._id);
        const now = new Date();
        const [S, tasks, tracked, leads] = await Promise.all([
            resolveTaskStatusSets(ctx.companyId),
            Task.find({ companyId: ctx.companyId, assignedToId: ctx.employeeId, projectId: { $in: ids }, isArchived: { $ne: true }, deletedAt: null })
                .select('projectId statusId completedDate dueDate deliveryDate estimatedTime')
                .lean(),
            TimeTracking.aggregate([
                { $match: { companyId: ctx.companyId, userId: ctx.employeeId, projectId: { $in: ids } } },
                { $group: { _id: '$projectId', seconds: { $sum: '$workedSeconds' }, last: { $max: '$startedAt' } } },
            ]),
            ProjectInCharge.find({ projectId: { $in: ids } }).populate('userId', 'name avatar').lean(),
        ]);

        const stats = new Map<string, { total: number; done: number; open: number; overdue: number; blocked: number; est: number }>();
        for (const t of tasks as any[]) {
            const k = String(t.projectId);
            const s = stats.get(k) || { total: 0, done: 0, open: 0, overdue: 0, blocked: 0, est: 0 };
            const g = statusGroup(t, S);
            if (g === 'cancelled') continue;
            s.total++;
            s.est += estimateMinutes(t);
            if (g === 'done') s.done++;
            else {
                s.open++;
                if (g === 'blocked') s.blocked++;
                const due = taskDueAt(t);
                if (due && due < now) s.overdue++;
            }
            stats.set(k, s);
        }
        const trackedMap = new Map<string, { seconds: number; last: Date | null }>(tracked.map((t: any) => [String(t._id), { seconds: t.seconds || 0, last: t.last || null }]));
        const leadsMap = new Map<string, IPersonRef[]>();
        for (const l of leads as any[]) {
            if (!l.userId?._id) continue;
            const k = String(l.projectId);
            const list = leadsMap.get(k) || [];
            list.push({ id: String(l.userId._id), name: l.userId.name || 'Unknown', avatar: l.userId.avatar || null });
            leadsMap.set(k, list);
        }

        const all: IProjectDto[] = projects.map((p: any) => {
            const k = String(p._id);
            const s = stats.get(k) || { total: 0, done: 0, open: 0, overdue: 0, blocked: 0, est: 0 };
            const tr = trackedMap.get(k);
            return {
                projectId: k,
                name: p.name,
                status: p.status,
                priority: p.priority || null,
                startDate: iso(p.startDate),
                endDate: iso(p.endDate),
                role: leadSet.has(k) ? 'LEAD' : 'MEMBER',
                leads: leadsMap.get(k) || [],
                tasks: { total: s.total, done: s.done, open: s.open, overdue: s.overdue, blocked: s.blocked },
                progress: ratio(s.done, s.total),
                trackedMinutes: Math.round((tr?.seconds || 0) / 60),
                estimatedMinutes: s.est,
                lastWorkedAt: iso(tr?.last),
            };
        });

        const bucket = (st: string) =>
            st === ProjectStatus.ACTIVE ? 'active' : st === ProjectStatus.ON_HOLD ? 'onHold' : st === ProjectStatus.COMPLETED ? 'completed' : 'closed';
        const counts = { all: all.length, active: 0, onHold: 0, completed: 0, closed: 0 };
        for (const p of all) counts[bucket(p.status) as keyof typeof counts]++;

        let list = all;
        const filter = (params.status || 'all').toLowerCase();
        const STATUS_ALIASES: Record<string, string> = { active: 'active', on_hold: 'onHold', onhold: 'onHold', completed: 'completed', closed: 'closed', archived: 'closed', cancelled: 'closed' };
        if (filter !== 'all' && STATUS_ALIASES[filter]) list = list.filter((p) => bucket(p.status) === STATUS_ALIASES[filter]);
        const q = params.search?.trim().toLowerCase();
        if (q) list = list.filter((p) => p.name.toLowerCase().includes(q));

        return { projects: list, total: list.length, counts };
    }

    // ── 6. Tasks ──────────────────────────────────────────────────────────────

    public static async getEmployeeTasks(
        companyId: string,
        employeeId: string,
        params: {
            group?: TaskGroup | string;
            status?: string;
            priority?: string;
            projectId?: string;
            isBlocked?: boolean;
            isOverdue?: boolean;
            startDate?: string;
            endDate?: string;
            search?: string;
            sortBy?: string;
            sortOrder?: 'asc' | 'desc';
            page?: number;
            limit?: number;
        } = {}
    ): Promise<ITasksResponse> {
        const ctx = await this.context(companyId, employeeId);
        const { S, base } = await this.taskScope(ctx);
        const now = new Date();

        const groupFilter = (g: TaskGroup) => {
            switch (g) {
                case 'open':
                    return TaskFilter.open(S);
                case 'in_progress':
                    return and(TaskFilter.open(S), { statusId: { $in: S.inProgressIds } });
                case 'review':
                    return and(TaskFilter.open(S), { statusId: { $in: S.reviewIds } });
                case 'blocked':
                    return and(TaskFilter.open(S), { statusId: { $in: S.blockedIds } });
                case 'overdue':
                    return TaskFilter.overdue(S, now);
                case 'done':
                    return TaskFilter.completed(S);
                default:
                    return null;
            }
        };

        // Old flags still work: isBlocked / isOverdue / status=COMPLETED.
        let group = (params.group || 'open') as TaskGroup;
        if (params.isOverdue) group = 'overdue';
        else if (params.isBlocked) group = 'blocked';
        else if (params.status && /^(completed|done)$/i.test(params.status)) group = 'done';

        const extra: Record<string, unknown>[] = [];
        if (params.projectId && Types.ObjectId.isValid(params.projectId)) extra.push({ projectId: oid(params.projectId) });
        if (params.priority) extra.push({ priority: String(params.priority).toUpperCase() });
        if (params.search?.trim()) {
            const rx = buildSearchRegex(params.search.trim());
            extra.push({ $or: [{ title: rx }, { taskNumber: rx }] });
        }
        if (params.startDate || params.endDate) {
            const created: Record<string, Date> = {};
            if (params.startDate) created.$gte = startOfDay(params.startDate, ctx.tz);
            if (params.endDate) created.$lte = endOfDay(params.endDate, ctx.tz);
            extra.push({ createdAt: created });
        }
        const scoped = and(base, ...extra);

        const GROUPS: TaskGroup[] = ['all', 'open', 'in_progress', 'review', 'blocked', 'overdue', 'done'];
        const SORTS: Record<string, Record<string, 1 | -1>> = {
            updated: { updatedAt: -1 },
            updatedAt: { updatedAt: -1 },
            due: { dueDate: 1, deliveryDate: 1 },
            deliveryDate: { dueDate: 1, deliveryDate: 1 },
            created: { createdAt: -1 },
            createdAt: { createdAt: -1 },
            completed: { completedDate: -1, updatedAt: -1 },
        };
        let sort = SORTS[params.sortBy || ''] || (group === 'done' ? SORTS.completed : group === 'overdue' ? SORTS.due : SORTS.updated);
        if (params.sortOrder === 'asc' && sort === SORTS.updated) sort = { updatedAt: 1 };

        const limit = clampLimit(params.limit, 20);
        const page = clampPage(params.page);
        const filter = and(scoped, groupFilter(group));

        const [docs, ...countValues] = await Promise.all([
            Task.find(filter)
                .select('title taskNumber projectId sprintId statusId priority dueDate deliveryDate completedDate createdAt updatedAt progress estimatedTime checklist isReopen reopenReason')
                .populate('projectId', 'name')
                .populate('sprintId', 'name')
                .sort({ ...sort, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            ...GROUPS.map((g) => Task.countDocuments(and(scoped, groupFilter(g)))),
        ]);
        const counts = Object.fromEntries(GROUPS.map((g, i) => [g, countValues[i] as number])) as Record<TaskGroup, number>;

        const pageIds = (docs as any[]).map((t) => t._id);
        const [trackingDocs, activity] = pageIds.length
            ? await Promise.all([
                  TimeTracking.find({ taskId: { $in: pageIds }, userId: ctx.employeeId }).select('taskId workedSeconds state intervals').lean(),
                  TaskActivity.aggregate([
                      { $match: { taskId: { $in: pageIds }, parentId: null } },
                      { $sort: { createdAt: -1 } },
                      { $group: { _id: '$taskId', items: { $push: { type: '$type', content: '$content', userId: '$userId', createdAt: '$createdAt' } } } },
                      { $project: { items: { $slice: ['$items', 3] } } },
                      { $unwind: '$items' },
                      { $lookup: { from: 'users', localField: 'items.userId', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1 } }] } },
                      { $project: { taskId: '$_id', type: '$items.type', content: '$items.content', createdAt: '$items.createdAt', by: { $arrayElemAt: ['$u.name', 0] } } },
                  ]),
              ])
            : [[], []];

        const trackedByTask = new Map<string, number>();
        for (const t of trackingDocs as any[]) trackedByTask.set(String(t.taskId), (trackedByTask.get(String(t.taskId)) || 0) + sessionSeconds(t, now));
        const activityByTask = new Map<string, ITaskDto['recentActivity']>();
        for (const a of activity as any[]) {
            const k = String(a.taskId);
            const list = activityByTask.get(k) || [];
            list.push({ type: a.type, text: a.content || '', by: a.by || 'Someone', at: iso(a.createdAt) || '' });
            activityByTask.set(k, list);
        }

        const tasks: ITaskDto[] = (docs as any[]).map((t) => {
            const g = statusGroup(t, S);
            const due = taskDueAt(t);
            const isOverdue = (g !== 'done' && g !== 'cancelled') && !!due && due < now;
            const st = t.statusId ? S.nameById.get(String(t.statusId)) : undefined;
            const checklist = t.checklist || [];
            return {
                taskId: String(t._id),
                taskNumber: t.taskNumber || null,
                title: t.title,
                project: { id: t.projectId?._id ? String(t.projectId._id) : '', name: t.projectId?.name || 'No project' },
                sprint: t.sprintId?.name || null,
                status: { name: st?.name || (g === 'done' ? 'Done' : 'Open'), color: st?.color || '#6B7280', group: g },
                priority: t.priority || 'MEDIUM',
                dueDate: iso(due),
                completedDate: iso(taskCompletedAt(t, S)),
                createdAt: iso(t.createdAt),
                isOverdue,
                daysOverdue: isOverdue ? Math.max(1, Math.floor((now.getTime() - due!.getTime()) / 86_400_000)) : 0,
                progress: g === 'done' ? 100 : Math.max(0, Math.min(100, t.progress || 0)),
                estimatedMinutes: estimateMinutes(t),
                trackedMinutes: Math.round((trackedByTask.get(String(t._id)) || 0) / 60),
                checklist: { total: checklist.length, done: checklist.filter((c: any) => c.isCompleted).length },
                isReopened: !!t.isReopen,
                reopenReason: t.reopenReason || null,
                recentActivity: activityByTask.get(String(t._id)) || [],
            };
        });

        return { tasks, total: counts[group] ?? tasks.length, page, limit, counts };
    }

    // ── 7. Meetings ───────────────────────────────────────────────────────────

    /** Meetings this person was invited to or organised (optionally inside a time window). */
    private static async loadMeetings(ctx: Ctx, opts: { from?: Date; to?: Date; search?: string } = {}) {
        const participations = await MeetingParticipant.find({ companyId: ctx.companyId, userId: ctx.employeeId })
            .select('meetingId responseStatus joinedAt leftAt declineReason')
            .lean();
        const partByMeeting = new Map<string, any>((participations as any[]).map((p) => [String(p.meetingId), p]));

        const filter: Record<string, unknown> = {
            companyId: ctx.companyId,
            status: { $ne: MeetingStatus.DRAFT },
            $or: [{ _id: { $in: [...partByMeeting.keys()].map(oid) } }, { organizerId: ctx.employeeId }],
        };
        if (opts.from || opts.to) {
            const when: Record<string, Date> = {};
            if (opts.from) when.$gte = opts.from;
            if (opts.to) when.$lte = opts.to;
            filter.scheduledStartAt = when;
        }
        if (opts.search?.trim()) filter.title = buildSearchRegex(opts.search.trim());

        const meetings = await Meeting.find(filter)
            .select('title meetingType status organizerId projectId scheduledStartAt scheduledEndAt durationMinutes completedAt')
            .populate('organizerId', 'name avatar')
            .populate('projectId', 'name')
            .sort({ scheduledStartAt: -1 })
            .lean();

        const now = new Date();
        const items: IMeetingDto[] = (meetings as any[]).map((m) => {
            const p = partByMeeting.get(String(m._id));
            const isOrganizer = String(m.organizerId?._id ?? m.organizerId) === ctx.employeeIdStr;
            const joinedAt = p?.joinedAt ? new Date(p.joinedAt) : null;
            const leftAt = p?.leftAt ? new Date(p.leftAt) : null;
            let attendedMinutes: number | null = null;
            if (joinedAt) {
                const until = leftAt ?? (m.completedAt ? new Date(m.completedAt) : m.status === MeetingStatus.IN_PROGRESS ? now : null);
                if (until) attendedMinutes = Math.max(0, Math.round((until.getTime() - joinedAt.getTime()) / MS_PER_MIN));
            }
            return {
                meetingId: String(m._id),
                title: m.title,
                meetingType: m.meetingType || null,
                status: m.status,
                organizer: m.organizerId?._id ? { id: String(m.organizerId._id), name: m.organizerId.name || 'Unknown', avatar: m.organizerId.avatar || null } : null,
                isOrganizer,
                project: m.projectId?.name || null,
                scheduledStartAt: iso(m.scheduledStartAt),
                scheduledEndAt: iso(m.scheduledEndAt),
                plannedMinutes: m.durationMinutes || 0,
                response: isOrganizer && !p ? 'ORGANIZER' : p?.responseStatus || ParticipantResponseStatus.PENDING,
                joinedAt: iso(joinedAt),
                leftAt: iso(leftAt),
                attendedMinutes,
                attended: !!joinedAt,
                declineReason: p?.declineReason || null,
            };
        });
        return { items, now };
    }

    private static meetingBucket(m: IMeetingDto, now: Date): 'upcoming' | 'attended' | 'missed' | 'declined' | 'cancelled' {
        if (m.status === MeetingStatus.CANCELLED || m.status === MeetingStatus.REJECTED) return 'cancelled';
        if (m.attended) return 'attended';
        if (m.response === ParticipantResponseStatus.DECLINED) return 'declined';
        const start = m.scheduledStartAt ? new Date(m.scheduledStartAt) : null;
        const ended =
            m.status === MeetingStatus.COMPLETED ||
            m.status === MeetingStatus.EXPIRED ||
            (m.scheduledEndAt ? new Date(m.scheduledEndAt) < now : !!start && start < now);
        return ended ? 'missed' : 'upcoming';
    }

    public static async getEmployeeMeetings(
        companyId: string,
        employeeId: string,
        params: { filter?: string; status?: string; from?: string; to?: string; search?: string; page?: number; limit?: number } = {}
    ): Promise<IMeetingsResponse> {
        const ctx = await this.context(companyId, employeeId);
        const ymd = /^\d{4}-\d{2}-\d{2}$/;
        const from = params.from ? (ymd.test(params.from) ? startOfDay(params.from, ctx.tz) : new Date(params.from)) : undefined;
        const to = params.to ? (ymd.test(params.to) ? endOfDay(params.to, ctx.tz) : new Date(params.to)) : undefined;
        const { items, now } = await this.loadMeetings(ctx, {
            from: from && !Number.isNaN(from.getTime()) ? from : undefined,
            to: to && !Number.isNaN(to.getTime()) ? to : undefined,
            search: params.search,
        });

        const counts = { all: items.length, upcoming: 0, attended: 0, missed: 0, declined: 0 };
        const buckets = items.map((m) => this.meetingBucket(m, now));
        for (const b of buckets) if (b in counts) counts[b as keyof typeof counts]++;

        const want = (params.filter || 'all').toLowerCase();
        let list = want === 'all' ? items : items.filter((_, i) => buckets[i] === want);
        if (params.status) list = list.filter((m) => m.status === params.status);
        // Upcoming reads best soonest-first
        if (want === 'upcoming') list = [...list].reverse();

        const limit = clampLimit(params.limit, 20);
        const page = clampPage(params.page);
        return { meetings: list.slice((page - 1) * limit, page * limit), total: list.length, page, limit, counts };
    }

    // ── 8. Activity timeline ──────────────────────────────────────────────────

    public static async getEmployeeTimeline(
        companyId: string,
        employeeId: string,
        params: { category?: string; eventType?: string; projectId?: string; taskId?: string; from?: string; to?: string; cursor?: string; limit?: number } = {}
    ): Promise<ITimelineResponse> {
        const ctx = await this.context(companyId, employeeId);
        const limit = clampLimit(params.limit, 30);
        const parts: Record<string, unknown>[] = [
            { companyId: ctx.companyId },
            { $or: [{ employeeId: ctx.employeeId }, { actorId: ctx.employeeId }] },
        ];
        const cat = params.category && TIMELINE_CATEGORIES[params.category];
        if (cat) parts.push({ eventType: cat });
        else if (params.eventType) parts.push({ eventType: params.eventType });
        if (params.projectId && Types.ObjectId.isValid(params.projectId)) parts.push({ projectId: oid(params.projectId) });
        if (params.taskId && Types.ObjectId.isValid(params.taskId)) parts.push({ taskId: oid(params.taskId) });
        const ymd = /^\d{4}-\d{2}-\d{2}$/;
        if (params.from || params.to) {
            const when: Record<string, Date> = {};
            if (params.from) when.$gte = ymd.test(params.from) ? startOfDay(params.from, ctx.tz) : new Date(params.from);
            if (params.to) when.$lte = ymd.test(params.to) ? endOfDay(params.to, ctx.tz) : new Date(params.to);
            parts.push({ occurredAt: when });
        }
        const cursor = decodeCursor(params.cursor);
        if (cursor) {
            parts.push({ $or: [{ occurredAt: { $lt: cursor.at } }, { occurredAt: cursor.at, _id: { $lt: oid(cursor.id) } }] });
        }

        const docs = await MonitoringActivity.find({ $and: parts })
            .sort({ occurredAt: -1, _id: -1 })
            .limit(limit + 1)
            .lean();
        const hasMore = docs.length > limit;
        const page = hasMore ? docs.slice(0, limit) : docs;
        const last: any = page[page.length - 1];
        return {
            items: page.map((a) => timelineDto(a, employeeId)),
            nextCursor: hasMore && last ? encodeCursor(new Date(last.occurredAt), String(last._id)) : null,
            hasMore,
        };
    }

    // ── 9. Alerts ─────────────────────────────────────────────────────────────

    public static async getEmployeeAlerts(
        companyId: string,
        employeeId: string,
        params: { status?: string; severity?: string; page?: number; limit?: number } = {}
    ): Promise<IAlertsResponse> {
        const ctx = await this.context(companyId, employeeId);
        const base = await this.alertFilter(ctx);
        const filter: Record<string, unknown> = { ...base };
        const status = (params.status || 'OPEN').toUpperCase();
        if (status === 'OPEN') filter.status = { $in: OPEN_ALERT };
        else if (status !== 'ALL') filter.status = status;
        if (params.severity) filter.severity = params.severity;

        const limit = clampLimit(params.limit, 20);
        const page = clampPage(params.page);
        const [alerts, total, grouped] = await Promise.all([
            MonitoringAlert.find(filter)
                .populate('acknowledgedById', 'name')
                .populate('resolvedById', 'name')
                .sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            MonitoringAlert.countDocuments(filter),
            MonitoringAlert.aggregate([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
        ]);
        const by = new Map<string, number>(grouped.map((g: any) => [g._id, g.n]));
        const counts = {
            all: [...by.values()].reduce((a, b) => a + b, 0),
            active: by.get(AlertStatus.ACTIVE) || 0,
            acknowledged: by.get(AlertStatus.ACKNOWLEDGED) || 0,
            resolved: (by.get(AlertStatus.RESOLVED) || 0) + (by.get(AlertStatus.DISMISSED) || 0),
        };
        return { alerts: alerts.map(alertDto), total, page, limit, counts };
    }

    /** Acknowledge / resolve with clear rules: only open alerts change; resolved ones are final. */
    public static async updateAlert(
        companyId: string,
        alertId: string,
        actorId: string,
        action: 'acknowledge' | 'resolve',
        note?: string,
        resolutionReason?: string
    ): Promise<IMonitoringAlertDto> {
        return MonitoringAlertService.applyAction(companyId, alertId, actorId, action, note, resolutionReason);
    }

    /**
     * Every activity entry in [from, to], newest first, read in large batches with a
     * keyset cursor (no skip), so multi-year exports stay fast.
     */
    private static async collectActivity(ctx: Ctx, from: Date, to: Date): Promise<ITimelineEntryDto[]> {
        const out: ITimelineEntryDto[] = [];
        const base = {
            companyId: ctx.companyId,
            $or: [{ employeeId: ctx.employeeId }, { actorId: ctx.employeeId }],
            occurredAt: { $gte: from, $lte: to },
        };
        const BATCH = 2000;
        let after: { at: Date; id: Id } | null = null;
        while (out.length < EXPORT_MAX_ACTIVITY_ROWS) {
            const filter: Record<string, unknown> = after
                ? { $and: [base, { $or: [{ occurredAt: { $lt: after.at } }, { occurredAt: after.at, _id: { $lt: after.id } }] }] }
                : base;
            const docs: any[] = await MonitoringActivity.find(filter).sort({ occurredAt: -1, _id: -1 }).limit(BATCH).lean();
            for (const d of docs) out.push(timelineDto(d, ctx.employeeIdStr));
            if (docs.length < BATCH) break;
            const last = docs[docs.length - 1];
            after = { at: new Date(last.occurredAt), id: last._id };
        }
        return out.slice(0, EXPORT_MAX_ACTIVITY_ROWS);
    }

    // ── 10. Export ────────────────────────────────────────────────────────────

    public static async exportEmployeeReport(
        companyId: string,
        employeeId: string,
        params: { type: DetailedReportType | 'WORKLOAD_SUMMARY'; format?: 'csv' | 'json'; dateRange?: DetailedDateRangePreset; startDate?: string; endDate?: string }
    ): Promise<{ content: string; filename: string; contentType: string }> {
        const ctx = await this.context(companyId, employeeId);
        const range = await this.rangeFor(
            ctx,
            params.startDate && params.endDate ? 'CUSTOM' : params.dateRange || 'LAST_30_DAYS',
            params.startDate,
            params.endDate,
            EXPORT_MAX_DAYS
        );
        // Sub-reports reuse the exact resolved dates (and may exceed a year).
        const custom = { dateRange: 'CUSTOM' as const, startDate: range.startDate, endDate: range.endDate, all: true };
        const name: string = ctx.member.userId?.name || 'Employee';
        const safeName = name.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'Employee';
        const type = params.type === 'WORKLOAD_SUMMARY' ? 'SUMMARY' : params.type;
        const t = (d: string | null) => (d ? timeInZone(d, ctx.tz) : '');
        const day = (d: string | null) => (d ? TimezoneUtils.formatDateInTimezone(new Date(d), ctx.tz) : '');

        let headers: string[] = [];
        let rows: unknown[][] = [];
        let json: unknown;

        switch (type) {
            case 'ATTENDANCE': {
                const res = await this.getEmployeeAttendanceHistory(companyId, employeeId, custom);
                headers = ['Date', 'Status', 'Check in', 'Check out', 'Worked (h)', 'Break (h)', 'Scheduled (h)', 'Late (min)', 'Left early (min)', 'Overtime (h)', 'Missing check-out', 'Edited by admin', 'Shift', 'Leave', 'Holiday'];
                rows = res.records.map((r) => [
                    r.date, r.status, t(r.checkInTime), t(r.checkOutTime), minutesToHours(r.workedMinutes), minutesToHours(r.breakMinutes),
                    minutesToHours(r.scheduledMinutes), r.lateMinutes, r.earlyLeaveMinutes, minutesToHours(r.overtimeMinutes),
                    r.isMissingCheckOut ? 'Yes' : 'No', r.isEdited ? 'Yes' : 'No', r.shift?.name || '', r.leave?.leaveType || '', r.holidayName || '',
                ]);
                json = res;
                break;
            }
            case 'TIME_TRACKING': {
                const res = await this.getEmployeeAttendanceHistory(companyId, employeeId, custom);
                headers = ['Date', 'Started', 'Ended', 'Minutes', 'Task number', 'Task', 'Project', 'Still running'];
                rows = res.records.flatMap((r) =>
                    r.sessions.map((s) => [r.date, t(s.startedAt), t(s.endedAt), s.minutes, s.taskNumber || '', s.taskTitle || '', s.projectName || '', s.isRunning ? 'Yes' : 'No'])
                );
                json = res.records.map((r) => ({ date: r.date, sessions: r.sessions }));
                break;
            }
            case 'TASKS': {
                const all: ITaskDto[] = [];
                for (let page = 1; page <= 50; page++) {
                    const res = await this.getEmployeeTasks(companyId, employeeId, { group: 'all', page, limit: 100, sortBy: 'updated' });
                    all.push(...res.tasks);
                    if (res.tasks.length < 100) break;
                }
                headers = ['Task number', 'Title', 'Project', 'Status', 'Priority', 'Due date', 'Completed on', 'Overdue', 'Progress (%)', 'Estimated (h)', 'Tracked (h)'];
                rows = all.map((x) => [
                    x.taskNumber || '', x.title, x.project.name, x.status.name, x.priority, day(x.dueDate), day(x.completedDate),
                    x.isOverdue ? 'Yes' : 'No', x.progress, minutesToHours(x.estimatedMinutes), minutesToHours(x.trackedMinutes),
                ]);
                json = all;
                break;
            }
            case 'PROJECTS': {
                const res = await this.getEmployeeProjects(companyId, employeeId);
                headers = ['Project', 'Status', 'Role', 'Leads', 'Tasks', 'Done', 'Open', 'Overdue', 'Blocked', 'Progress (%)', 'Tracked (h)'];
                rows = res.projects.map((p) => [
                    p.name, p.status, p.role === 'LEAD' ? 'Lead' : 'Member', p.leads.map((l) => l.name).join('; '), p.tasks.total, p.tasks.done,
                    p.tasks.open, p.tasks.overdue, p.tasks.blocked, p.progress ?? '', minutesToHours(p.trackedMinutes),
                ]);
                json = res.projects;
                break;
            }
            case 'MEETINGS': {
                const { items, now } = await this.loadMeetings(ctx, { from: range.start, to: range.end });
                headers = ['Date', 'Start', 'Title', 'Organizer', 'Project', 'Response', 'Result', 'Planned (min)', 'Attended (min)'];
                rows = items.map((m) => [
                    day(m.scheduledStartAt), t(m.scheduledStartAt), m.title, m.organizer?.name || '', m.project || '', m.response,
                    this.meetingBucket(m, now), m.plannedMinutes, m.attendedMinutes ?? '',
                ]);
                json = items;
                break;
            }
            case 'ACTIVITY': {
                const all = await this.collectActivity(ctx, range.start, range.end);
                headers = ['Date', 'Time', 'Event', 'What happened', 'By', 'Project', 'Task'];
                rows = all.map((a) => [day(a.occurredAt), t(a.occurredAt), a.eventType, a.summary, a.actorName, a.project?.name || '', a.task?.title || '']);
                json = all;
                break;
            }
            case 'SUMMARY':
            default: {
                const o = await this.getEmployeeOverview(companyId, employeeId, custom);
                const h = minutesToHours;
                headers = ['What', 'Value'];
                rows = [
                    ['Employee', name],
                    ['Email', ctx.member.userId?.email || ''],
                    ['Designation', ctx.member.designationId?.name || ''],
                    ['Period', `${o.range.startDate} to ${o.range.endDate}`],
                    ['Joined on', ctx.employment.startDate],
                    ['Left on', ctx.employment.ongoing ? 'Still employed' : ctx.employment.endDate],
                    ['Timezone', ctx.tz],
                    ['Hours worked', h(o.time.workedMinutes)],
                    ['Hours scheduled', h(o.time.scheduledMinutes)],
                    ['Hours on task timers', h(o.time.trackedMinutes)],
                    ['Break hours', h(o.time.breakMinutes)],
                    ['Overtime hours', h(o.time.overtimeMinutes)],
                    ['Average hours per working day', h(o.time.averageWorkedMinutesPerDay)],
                    ['Days present', o.attendance.presentDays],
                    ['Days absent', o.attendance.absentDays],
                    ['Days late', o.attendance.lateDays],
                    ['Half days', o.attendance.halfDays],
                    ['Leave days', o.attendance.leaveDays],
                    ['Missing check-outs', o.attendance.missingCheckouts],
                    ['Attendance rate (%)', o.attendance.attendanceRate ?? ''],
                    ['Tasks completed in period', o.tasks.completedInPeriod],
                    ['Completed on time (%)', o.tasks.onTimeRate ?? ''],
                    ['Open tasks now', o.tasks.open],
                    ['Overdue tasks now', o.tasks.overdue],
                    ['Blocked tasks now', o.tasks.blocked],
                    ['Meetings invited', o.meetings.invited],
                    ['Meetings attended', o.meetings.attended],
                    ['Open alerts', o.openAlerts.length],
                ];
                json = o;
            }
        }

        const stamp = `${range.startDate}_to_${range.endDate}`;
        const label = type.charAt(0) + type.slice(1).toLowerCase().replace(/_/g, '-');
        if (params.format === 'json') {
            return { content: JSON.stringify(json, null, 2), filename: `${safeName}_${label}_${stamp}.json`, contentType: 'application/json; charset=utf-8' };
        }
        return { content: toCsv(headers, rows), filename: `${safeName}_${label}_${stamp}.csv`, contentType: 'text/csv; charset=utf-8' };
    }
}

export default DetailedMonitoringService;
