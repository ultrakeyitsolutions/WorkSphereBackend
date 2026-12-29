/**
 * Detailed Monitoring: one employee's work, time, tasks, meetings, activity and alerts.
 *
 * Every number comes from recorded data. When there is nothing to measure a rate is
 * `null` (shown as "—"), never a made-up default.
 */
import { EmployeeWorkStatus, PresenceStatus, IMonitoringAlertDto } from '../live-monitoring/live-monitoring.types';

export type DetailedDateRangePreset =
    | 'TODAY'
    | 'YESTERDAY'
    | 'LAST_7_DAYS'
    | 'LAST_30_DAYS'
    | 'THIS_MONTH'
    | 'LAST_MONTH'
    | 'LAST_3_MONTHS'
    | 'EMPLOYMENT' // joining date → leaving date (or today while still employed)
    | 'CUSTOM';

export type DetailedReportType = 'SUMMARY' | 'ATTENDANCE' | 'TIME_TRACKING' | 'TASKS' | 'PROJECTS' | 'MEETINGS' | 'ACTIVITY';

export type TaskGroup = 'open' | 'in_progress' | 'review' | 'blocked' | 'overdue' | 'done' | 'all';

export interface IResolvedRange {
    preset: DetailedDateRangePreset;
    startDate: string;
    endDate: string;
    timezone: string;
    today: string;
    days: string[];
    start: Date;
    end: Date;
}

export interface IRangeDto {
    preset: DetailedDateRangePreset;
    startDate: string;
    endDate: string;
    timezone: string;
    days: number;
}

export interface IPersonRef {
    id: string;
    name: string;
    avatar: string | null;
}

export interface ICurrentTaskDto {
    id: string;
    title: string;
    taskNumber: string | null;
    status: string | null;
    projectId: string | null;
    projectName: string | null;
}

/** What the person is doing right now (company timezone "today"). */
export interface ILiveStateDto {
    presence: PresenceStatus;
    workStatus: EmployeeWorkStatus;
    attendanceStatus: string;
    checkInTime: string | null;
    checkOutTime: string | null;
    workedMinutesToday: number;
    breakMinutesToday: number;
    breakStartedAt: string | null;
    breakType: string | null;
    isLate: boolean;
    lateMinutes: number;
    currentTask: ICurrentTaskDto | null;
    timerStartedAt: string | null;
    lastSeenAt: string | null;
}

// ── Directory ────────────────────────────────────────────────────────────────

export interface IDirectoryItem extends ILiveStateDto {
    employeeId: string;
    name: string;
    email: string;
    avatar: string | null;
    designation: string | null;
    designationId: string | null;
    department: string | null;
    role: string | null;
    openAlerts: number;
}

export interface IDirectorySummary {
    total: number;
    online: number;
    checkedIn: number;
    working: number;
    onBreak: number;
    inMeeting: number;
    idle: number;
    checkedOut: number;
    notIn: number;
    onLeave: number;
    late: number;
    openAlerts: number;
}

export interface IDirectoryResponse {
    employees: IDirectoryItem[];
    total: number;
    page: number;
    limit: number;
    summary: IDirectorySummary;
    designations: { id: string; name: string }[];
    timezone: string;
    generatedAt: string;
}

// ── Profile ──────────────────────────────────────────────────────────────────

export interface IProfileDto {
    employeeId: string;
    name: string;
    email: string;
    avatar: string | null;
    phone: string | null;
    employeeCode: string | null;
    designation: string | null;
    department: string | null;
    role: string | null;
    memberType: string;
    memberStatus: string;
    joinedAt: string | null;
    /** Set once the person has left (status no longer ACTIVE). */
    leftAt: string | null;
    /** Whole time at the company, as calendar dates in the company timezone. */
    employment: { startDate: string; endDate: string; ongoing: boolean; days: number };
    managers: IPersonRef[];
    timezone: string;
    live: ILiveStateDto;
    openAlerts: number;
}

// ── Overview (summary + charts for a period) ─────────────────────────────────

export interface IDailyPointDto {
    date: string;
    status: string | null;
    workedMinutes: number;
    breakMinutes: number;
    trackedMinutes: number;
    overtimeMinutes: number;
    tasksCompleted: number;
}

export interface IAttendanceStatsDto {
    recordedDays: number;
    presentDays: number;
    absentDays: number;
    lateDays: number;
    halfDays: number;
    leaveDays: number;
    holidayDays: number;
    missingCheckouts: number;
    attendanceRate: number | null;
}

export interface IOverviewDto {
    employeeId: string;
    range: IRangeDto;
    time: {
        workedMinutes: number;
        scheduledMinutes: number;
        breakMinutes: number;
        overtimeMinutes: number;
        trackedMinutes: number;
        averageWorkedMinutesPerDay: number;
    };
    attendance: IAttendanceStatsDto;
    tasks: {
        open: number;
        inProgress: number;
        inReview: number;
        blocked: number;
        overdue: number;
        completedInPeriod: number;
        completedOnTime: number;
        onTimeRate: number | null;
    };
    projects: { active: number };
    meetings: { invited: number; attended: number; minutes: number };
    daily: IDailyPointDto[];
    projectTime: { projectId: string; projectName: string; trackedMinutes: number; percent: number }[];
    openAlerts: IMonitoringAlertDto[];
    recentActivity: ITimelineEntryDto[];
}

// ── Attendance ───────────────────────────────────────────────────────────────

export interface IWorkSessionDto {
    id: string;
    startedAt: string;
    endedAt: string | null;
    minutes: number;
    isRunning: boolean;
    taskId: string | null;
    taskTitle: string | null;
    taskNumber: string | null;
    projectName: string | null;
}

export interface IAttendanceDayDto {
    attendanceId: string;
    date: string;
    status: string;
    checkInTime: string | null;
    checkOutTime: string | null;
    scheduledMinutes: number;
    workedMinutes: number;
    breakMinutes: number;
    breakCount: number;
    lateMinutes: number;
    earlyLeaveMinutes: number;
    overtimeMinutes: number;
    isLate: boolean;
    isMissingCheckOut: boolean;
    isEdited: boolean;
    shift: { name: string; startTime: string | null; endTime: string | null } | null;
    leave: { leaveType: string; durationType: string } | null;
    holidayName: string | null;
    adjustments: { id: string; status: string; reason: string; createdAt: string; reviewedBy: string | null; rejectionReason: string | null }[];
    sessions: IWorkSessionDto[];
    trackedMinutes: number;
}

export interface IAttendanceResponse {
    range: IRangeDto;
    records: IAttendanceDayDto[];
    summary: IAttendanceStatsDto & {
        workedMinutes: number;
        scheduledMinutes: number;
        breakMinutes: number;
        overtimeMinutes: number;
        lateMinutes: number;
        trackedMinutes: number;
        averageWorkedMinutesPerDay: number;
    };
    total: number;
    page: number;
    limit: number;
}

// ── Projects ─────────────────────────────────────────────────────────────────

export interface IProjectDto {
    projectId: string;
    name: string;
    status: string;
    priority: string | null;
    startDate: string | null;
    endDate: string | null;
    role: 'LEAD' | 'MEMBER';
    leads: IPersonRef[];
    tasks: { total: number; done: number; open: number; overdue: number; blocked: number };
    progress: number | null;
    trackedMinutes: number;
    estimatedMinutes: number;
    lastWorkedAt: string | null;
}

export interface IProjectsResponse {
    projects: IProjectDto[];
    total: number;
    counts: { all: number; active: number; onHold: number; completed: number; closed: number };
}

// ── Tasks ────────────────────────────────────────────────────────────────────

export type TaskStatusGroup = 'open' | 'in_progress' | 'review' | 'blocked' | 'done' | 'cancelled';

export interface ITaskDto {
    taskId: string;
    taskNumber: string | null;
    title: string;
    project: { id: string; name: string };
    sprint: string | null;
    status: { name: string; color: string; group: TaskStatusGroup };
    priority: string;
    dueDate: string | null;
    completedDate: string | null;
    createdAt: string | null;
    isOverdue: boolean;
    daysOverdue: number;
    progress: number;
    estimatedMinutes: number;
    trackedMinutes: number;
    checklist: { total: number; done: number };
    isReopened: boolean;
    reopenReason: string | null;
    recentActivity: { type: string; text: string; by: string; at: string }[];
}

export interface ITasksResponse {
    tasks: ITaskDto[];
    total: number;
    page: number;
    limit: number;
    counts: Record<TaskGroup, number>;
}

// ── Meetings ─────────────────────────────────────────────────────────────────

export interface IMeetingDto {
    meetingId: string;
    title: string;
    meetingType: string | null;
    status: string;
    organizer: IPersonRef | null;
    isOrganizer: boolean;
    project: string | null;
    scheduledStartAt: string | null;
    scheduledEndAt: string | null;
    plannedMinutes: number;
    response: string;
    joinedAt: string | null;
    leftAt: string | null;
    attendedMinutes: number | null;
    attended: boolean;
    declineReason: string | null;
}

export interface IMeetingsResponse {
    meetings: IMeetingDto[];
    total: number;
    page: number;
    limit: number;
    counts: { all: number; upcoming: number; attended: number; missed: number; declined: number };
}

// ── Timeline ─────────────────────────────────────────────────────────────────

export interface ITimelineEntryDto {
    id: string;
    eventType: string;
    summary: string;
    occurredAt: string;
    actorName: string;
    isSelf: boolean;
    project: { id: string; name: string } | null;
    task: { id: string; title: string } | null;
}

export interface ITimelineResponse {
    items: ITimelineEntryDto[];
    nextCursor: string | null;
    hasMore: boolean;
}

// ── Alerts ───────────────────────────────────────────────────────────────────

export interface IAlertsResponse {
    alerts: IMonitoringAlertDto[];
    total: number;
    page: number;
    limit: number;
    counts: { all: number; active: number; acknowledged: number; resolved: number };
}
