export type PerformanceRangePreset =
    | 'today'
    | 'yesterday'
    | 'this_week'
    | 'last_week'
    | 'this_month'
    | 'last_month'
    | 'custom';

export interface DateRangeQuery {
    range?: PerformanceRangePreset;
    /** YYYY-MM-DD (custom range only) */
    from?: string;
    /** YYYY-MM-DD (custom range only, inclusive) */
    to?: string;
    /** IANA timezone, e.g. "Asia/Kolkata" */
    timezone?: string;
}

export interface PerformancePeriod {
    range: PerformanceRangePreset;
    /** Start of `fromDate` in `timezone` */
    from: Date;
    /** End of `toDate` (23:59:59.999) in `timezone` */
    to: Date;
    /** min(to, now): activity is only measured up to this instant */
    effectiveTo: Date;
    /** Inclusive calendar dates of the period in `timezone` */
    fromDate: string;
    toDate: string;
    /** Today's calendar date in `timezone` */
    todayDate: string;
    timezone: string;
}

export interface UserSummaryDto {
    id: string;
    name: string;
    email: string;
    avatar: string | null;
    role: string | null;
    designation: string | null;
    joinDate?: Date;
}

/**
 * Attendance for the period, based on the attendance module's own records.
 * Only days up to today are considered.
 */
export interface AttendanceMetricsDto {
    /** Calendar days in the period up to today */
    totalDaysInRange: number;
    /** Days the employee was expected to work: excludes week-offs, holidays and full-day leave */
    expectedWorkingDays: number;
    /** Days with a check-in (includes half days) */
    checkedInDays: number;
    halfDays: number;
    absentDays: number;
    leaveDays: number;
    holidayDays: number;
    weekOffDays: number;
    /** Sum of worked minutes recorded by attendance (live for today's open check-in) */
    totalCheckedInMinutes: number;
    /** totalCheckedInMinutes / checkedInDays, rounded */
    averageCheckedInMinutesPerDay: number;
    /** checkedInDays / expectedWorkingDays (0-100, capped), null when no working days */
    attendanceRatePercentage: number | null;
}

/** Task time tracking, measured from WORK / BREAK / HOLD intervals clipped to the period. */
export interface TimeTrackingMetricsDto {
    /** work + break + hold */
    totalTrackedMinutes: number;
    workMinutes: number;
    breakMinutes: number;
    holdMinutes: number;
    /** WORK time with overlapping timers counted once */
    netProductiveMinutes: number;
    /** Days with any WORK time */
    trackedDays: number;
    /** workMinutes / trackedDays, rounded */
    avgDailyTrackedMinutes: number;
}

/**
 * Tasks assigned to the user that were open at some point in the period
 * (created on/before the period end and not completed before the period start).
 * Cancelled tasks are excluded.
 */
export interface TaskMetricsDto {
    totalAssigned: number;
    /** Completed within the period */
    completed: number;
    /** Open at period end with an in-progress status */
    inProgress: number;
    /** Open at period end, any other status */
    pending: number;
    /** Open at period end and due before min(period end, now) */
    overdue: number;
    /** completed / totalAssigned (0-100), null when nothing assigned */
    completionRatePercentage: number | null;
}

export interface ProjectMetricsDto {
    /** Current project memberships (not period-based) */
    totalProjects: number;
    activeProjects: number;
    completedProjects: number;
}

/** Meetings starting in the period that the user organized or was invited to (declined excluded). */
export interface MeetingMetricsDto {
    totalMeetings: number;
    /** Duration of organized + accepted meetings */
    totalMeetingMinutes: number;
    organizedCount: number;
    /** Invitations the user accepted */
    attendedCount: number;
    /** Invitations still pending or tentative */
    awaitingResponseCount: number;
}

export type ProductivityRating = 'EXCELLENT' | 'GOOD' | 'AVERAGE' | 'NEEDS_IMPROVEMENT' | 'NO_DATA';

export interface ProductivityScoreDto {
    /** 0-100, null when no component has data */
    score: number | null;
    rating: ProductivityRating;
    /** Each component 0-100, null when it has no data for the period */
    breakdown: {
        productionScore: number | null;
        taskScore: number | null;
        attendanceScore: number | null;
        focusScore: number | null;
    };
    /** Weights actually applied (re-normalised over components that have data; sums to 1) */
    appliedWeights: {
        production: number;
        task: number;
        attendance: number;
        focus: number;
    };
}

export interface TimelineEventDto {
    timestamp: Date;
    type: 'ATTENDANCE' | 'TRACKING' | 'TASK_ACTIVITY' | 'MEETING';
    title: string;
    description: string;
    category: string;
    metadata?: Record<string, any>;
}

export interface DailyTrendItemDto {
    date: string; // YYYY-MM-DD in period timezone
    checkedInMinutes: number;
    /** WORK minutes on that day; the column sums exactly to timeTracking.workMinutes */
    trackedMinutes: number;
    completedTasksCount: number;
    meetingsCount: number;
}

export interface PeriodDto {
    range: string;
    from: string;
    to: string;
    fromDate: string;
    toDate: string;
    timezone: string;
}

export interface PerformanceSummaryResponse {
    user: UserSummaryDto;
    period: PeriodDto;
    productivity: ProductivityScoreDto;
    attendance: AttendanceMetricsDto;
    timeTracking: TimeTrackingMetricsDto;
    tasks: TaskMetricsDto;
    projects: ProjectMetricsDto;
    meetings: MeetingMetricsDto;
}

export interface PaginationDto {
    page: number;
    limit: number;
    total: number;
    pages: number;
}

export interface PerformanceTimelineResponse {
    user: { id: string; name: string };
    period: PeriodDto;
    timeline: TimelineEventDto[];
    pagination: PaginationDto;
}

export interface PerformanceTasksResponse {
    user: { id: string; name: string };
    period: PeriodDto;
    metrics: TaskMetricsDto;
    tasks: any[];
    pagination: PaginationDto;
}

export interface PerformanceMeetingsResponse {
    user: { id: string; name: string };
    period: PeriodDto;
    metrics: MeetingMetricsDto;
    meetings: any[];
    pagination: PaginationDto;
}

export interface PerformanceDailyResponse {
    user: { id: string; name: string };
    period: PeriodDto;
    dailyTrends: DailyTrendItemDto[];
}
