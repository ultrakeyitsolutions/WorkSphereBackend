/**
 * The ten reports: their names, the manager permission each needs in Manager Workspace, and the two
 * On / Off switches (view, download) that Settings → Permissions → Grant Access has for each.
 */
import { MANAGER_PERMISSIONS } from './manager.constants';

export const REPORT_TYPES = {
    TEAM_PERFORMANCE: { label: 'Team Productivity', aliases: ['team_performance', 'team-performance'], permission: MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW },
    EMPLOYEE_PERFORMANCE: { label: 'Individual Performance', aliases: ['employee_performance', 'employee-performance'], permission: MANAGER_PERMISSIONS.REPORTS_EMPLOYEE_VIEW },
    PROJECT_PERFORMANCE: { label: 'Project Progress', aliases: ['project_performance', 'project-performance'], permission: MANAGER_PERMISSIONS.PROJECTS_VIEW },
    TASK_MANAGEMENT: { label: 'Task Management', aliases: ['tasks', 'task_management'], permission: MANAGER_PERMISSIONS.TASKS_VIEW },
    ATTENDANCE_TIMESHEET: { label: 'Attendance & Timesheet', aliases: ['attendance_timesheet', 'attendance-timesheet', 'attendance'], permission: MANAGER_PERMISSIONS.REPORTS_ATTENDANCE_VIEW },
    WORKLOAD_DISTRIBUTION: { label: 'Workload Distribution', aliases: ['workload', 'workload_distribution'], permission: MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW },
    ESCALATION_COMPLIANCE: { label: 'Escalation & Compliance', aliases: ['escalations', 'escalation_compliance'], permission: MANAGER_PERMISSIONS.ESCALATIONS_VIEW },
    TEAM_ACTIVITY: { label: 'Team Activity Audit', aliases: ['activity', 'team_activity'], permission: MANAGER_PERMISSIONS.TEAMS_VIEW },
    DEADLINE_DELIVERY: { label: 'Deadline & Delivery', aliases: ['deadlines', 'deadline_delivery'], permission: MANAGER_PERMISSIONS.TASKS_VIEW },
    MANAGEMENT_SUMMARY: { label: 'Executive Summary', aliases: ['summary', 'management_summary', 'executive_summary'], permission: MANAGER_PERMISSIONS.DASHBOARD_VIEW },
} as const;

export type ReportTypeKey = keyof typeof REPORT_TYPES;
export type ReportAction = 'VIEW' | 'EXPORT';
export const REPORT_TYPE_KEYS = Object.keys(REPORT_TYPES) as ReportTypeKey[];

/** The switch of one report, e.g. REPORT_TEAM_PERFORMANCE_VIEW. */
export const reportPermission = (type: ReportTypeKey, action: ReportAction): string => `REPORT_${type}_${action}`;

export const REPORT_SWITCHES = (['VIEW', 'EXPORT'] as const).flatMap((action) => REPORT_TYPE_KEYS.map((type) => ({
    key: reportPermission(type, action), type, action, label: `${action === 'VIEW' ? 'View' : 'Download'} ${REPORT_TYPES[type].label}`,
})));

/** What a manager may do with a report while its switch is not set: their manager permissions decide. */
export const managerMay = (held: ReadonlySet<string>, type: ReportTypeKey, action: ReportAction): boolean =>
    held.has(REPORT_TYPES[type].permission) && (action === 'VIEW' || held.has(MANAGER_PERMISSIONS.REPORTS_EXPORT));

/** Accepts canonical (TEAM_PERFORMANCE) and UI (team_performance / tasks / summary) names. */
export const normalizeReportType = (raw: string | undefined | null): ReportTypeKey | null => {
    const value = String(raw || '').trim();
    if (!value) return null;
    const upper = value.toUpperCase().replace(/-/g, '_');
    if (Object.prototype.hasOwnProperty.call(REPORT_TYPES, upper)) return upper as ReportTypeKey;
    const lower = value.toLowerCase();
    return REPORT_TYPE_KEYS.find((key) => (REPORT_TYPES[key].aliases as readonly string[]).includes(lower)) ?? null;
};
