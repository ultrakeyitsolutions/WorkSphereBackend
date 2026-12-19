import { Response } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { DetailedMonitoringService } from './detailed-monitoring.service';
import { DetailedDateRangePreset, DetailedReportType } from './detailed-monitoring.types';

function actor(req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.unauthorized('Please sign in again.');
    return { userId, companyId };
}

const qs = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : Array.isArray(v) ? (v[0] as string) : undefined);
const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const bool = (v: unknown) => (v === 'true' || v === true ? true : v === 'false' || v === false ? false : undefined);
const param = (req: AuthenticatedRequest, key: string) => (req.params as Record<string, string>)[key] ?? '';
const range = (req: AuthenticatedRequest) => ({
    dateRange: qs(req.query.dateRange) as DetailedDateRangePreset | undefined,
    startDate: qs(req.query.startDate),
    endDate: qs(req.query.endDate),
});

// GET /employees
export const getEmployeesDirectory = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const q = req.query;
    const result = await DetailedMonitoringService.getEmployeeDirectory(companyId, {
        search: qs(q.search),
        designationId: qs(q.designationId),
        departmentId: qs(q.departmentId),
        workStatus: qs(q.workStatus),
        presence: qs(q.presence) as 'ONLINE' | 'OFFLINE' | undefined,
        attendanceStatus: qs(q.attendanceStatus),
        projectId: qs(q.projectId),
        onlyWithAlerts: bool(q.onlyWithAlerts),
        sortBy: qs(q.sortBy),
        sortOrder: qs(q.sortOrder) as 'asc' | 'desc' | undefined,
        page: num(q.page),
        limit: num(q.pageSize) ?? num(q.limit),
    });
    return sendSuccess(res, 'People loaded.', result);
});

// GET /employees/:employeeId/profile
export const getEmployeeProfile = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    return sendSuccess(res, 'Profile loaded.', await DetailedMonitoringService.getEmployeeProfile(companyId, param(req, 'employeeId')));
});

// GET /employees/:employeeId/overview
export const getEmployeeOverview = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    return sendSuccess(res, 'Summary loaded.', await DetailedMonitoringService.getEmployeeOverview(companyId, param(req, 'employeeId'), range(req)));
});

// GET /employees/:employeeId/analytics (same data as overview, 30-day default)
export const getEmployeeAnalytics = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    return sendSuccess(res, 'Summary loaded.', await DetailedMonitoringService.getEmployeeAnalytics(companyId, param(req, 'employeeId'), range(req)));
});

// GET /employees/:employeeId/attendance
export const getEmployeeAttendance = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const data = await DetailedMonitoringService.getEmployeeAttendanceHistory(companyId, param(req, 'employeeId'), {
        ...range(req),
        month: qs(req.query.month),
        year: qs(req.query.year),
        page: num(req.query.page),
        limit: num(req.query.limit),
    });
    return sendSuccess(res, 'Attendance loaded.', data);
});

// GET /employees/:employeeId/projects
export const getEmployeeProjects = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const data = await DetailedMonitoringService.getEmployeeProjects(companyId, param(req, 'employeeId'), {
        status: qs(req.query.status),
        search: qs(req.query.search),
    });
    return sendSuccess(res, 'Projects loaded.', data);
});

// GET /employees/:employeeId/tasks
export const getEmployeeTasks = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const q = req.query;
    const data = await DetailedMonitoringService.getEmployeeTasks(companyId, param(req, 'employeeId'), {
        group: qs(q.group),
        status: qs(q.status),
        priority: qs(q.priority),
        projectId: qs(q.projectId),
        isBlocked: bool(q.isBlocked),
        isOverdue: bool(q.isOverdue),
        startDate: qs(q.startDate),
        endDate: qs(q.endDate),
        search: qs(q.search),
        sortBy: qs(q.sortBy),
        sortOrder: qs(q.sortOrder) as 'asc' | 'desc' | undefined,
        page: num(q.page),
        limit: num(q.limit),
    });
    return sendSuccess(res, 'Tasks loaded.', data);
});

// GET /employees/:employeeId/meetings
export const getEmployeeMeetings = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const q = req.query;
    const data = await DetailedMonitoringService.getEmployeeMeetings(companyId, param(req, 'employeeId'), {
        filter: qs(q.filter),
        status: qs(q.status),
        from: qs(q.from),
        to: qs(q.to),
        search: qs(q.search),
        page: num(q.page),
        limit: num(q.limit),
    });
    return sendSuccess(res, 'Meetings loaded.', data);
});

// GET /employees/:employeeId/timeline
export const getEmployeeTimeline = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const q = req.query;
    const data = await DetailedMonitoringService.getEmployeeTimeline(companyId, param(req, 'employeeId'), {
        category: qs(q.category),
        eventType: qs(q.eventType),
        projectId: qs(q.projectId),
        taskId: qs(q.taskId),
        from: qs(q.from),
        to: qs(q.to),
        cursor: qs(q.cursor),
        limit: num(q.limit),
    });
    return sendSuccess(res, 'Activity loaded.', data);
});

// GET /employees/:employeeId/alerts
export const getEmployeeAlerts = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const data = await DetailedMonitoringService.getEmployeeAlerts(companyId, param(req, 'employeeId'), {
        status: qs(req.query.status),
        severity: qs(req.query.severity),
        page: num(req.query.page),
        limit: num(req.query.limit),
    });
    return sendSuccess(res, 'Alerts loaded.', data);
});

// PATCH /alerts/:alertId/acknowledge
export const acknowledgeAlert = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, userId } = actor(req);
    const { note } = (req.body as { note?: string }) || {};
    const alert = await DetailedMonitoringService.updateAlert(companyId, param(req, 'alertId'), userId, 'acknowledge', note);
    return sendSuccess(res, 'Alert marked as seen.', alert);
});

// PATCH /alerts/:alertId/resolve
export const resolveAlert = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, userId } = actor(req);
    const { note, resolutionReason } = (req.body as { note?: string; resolutionReason?: string }) || {};
    const alert = await DetailedMonitoringService.updateAlert(companyId, param(req, 'alertId'), userId, 'resolve', note, resolutionReason);
    return sendSuccess(res, 'Alert resolved.', alert);
});

// GET /employees/:employeeId/export
export const exportEmployeeReport = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = actor(req);
    const report = await DetailedMonitoringService.exportEmployeeReport(companyId, param(req, 'employeeId'), {
        type: (qs(req.query.type) as DetailedReportType | 'WORKLOAD_SUMMARY') || 'SUMMARY',
        format: (qs(req.query.format) as 'csv' | 'json') || 'csv',
        ...range(req),
    });
    res.setHeader('Content-Type', report.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${report.filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(report.content);
});
