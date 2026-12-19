import { Response } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { LiveMonitoringService } from './services/live-monitoring.service';
import { MonitoringAlertService } from './services/monitoring-alert.service';

function getActor(req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.unauthorized('Please sign in again.');
    return { userId, companyId };
}

/** Query values arrive validated; strings stay strings, numbers were already clamped. */
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : Array.isArray(v) ? String(v[0]) : undefined);
const num = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

// GET /overview — headline numbers for "right now" (cached for a few seconds per company)
export const getOverview = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const overview = await LiveMonitoringService.getDashboardOverview(companyId, str(req.query.forceRefresh) === 'true');
    return sendSuccess(res, 'Live overview', overview);
});

// GET /employees — people with their live status
export const getEmployees = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const q = req.query;
    const result = await LiveMonitoringService.getLiveEmployees(companyId, {
        search: str(q.search),
        departmentId: str(q.departmentId),
        designation: str(q.designation),
        projectId: str(q.projectId),
        presence: str(q.presence) as 'ONLINE' | 'OFFLINE' | undefined,
        workStatus: str(q.workStatus),
        attention: str(q.attention),
        taskStatus: str(q.taskStatus),
        sortBy: str(q.sortBy) as any,
        sortOrder: str(q.sortOrder) as any,
        page: num(q.page),
        pageSize: num(q.pageSize) ?? num(q.limit),
    });
    return sendSuccess(res, 'Live people', result);
});

// GET /employees/:employeeId
export const getEmployeeById = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const employeeId = String((req.params as Record<string, string>).employeeId || '');
    const employee = await LiveMonitoringService.getEmployeeLiveDetail(companyId, employeeId);
    if (!employee) throw AppError.notFound("This person isn't an active member of your company.");
    return sendSuccess(res, 'Live person', employee);
});

// GET /activity — newest first, cursor paging
export const getActivityFeed = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const q = req.query;
    const result = await LiveMonitoringService.getActivityFeed(companyId, {
        cursor: str(q.cursor),
        limit: num(q.limit),
        category: str(q.category),
        eventType: str(q.eventType),
        employeeId: str(q.employeeId),
        projectId: str(q.projectId),
        from: str(q.from),
        to: str(q.to),
    });
    return sendSuccess(res, 'Activity', result);
});

// GET /projects — at-risk first
export const getProjects = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const q = req.query;
    const result = await LiveMonitoringService.getLiveProjects(companyId, {
        status: str(q.status),
        riskOnly: str(q.riskOnly) === 'true',
        search: str(q.search),
        page: num(q.page),
        pageSize: num(q.pageSize) ?? num(q.limit),
    });
    return sendSuccess(res, 'Projects', result);
});

// GET /attendance — today (live) or a past day
export const getAttendanceSnapshot = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const q = req.query;
    const result = await LiveMonitoringService.getAttendanceSnapshot(companyId, {
        date: str(q.date),
        departmentId: str(q.departmentId),
        status: str(q.status),
        page: num(q.page),
        pageSize: num(q.pageSize) ?? num(q.limit),
    });
    return sendSuccess(res, 'Attendance', result);
});

// GET /alerts — OPEN by default; counts for every tab
export const getAlerts = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const q = req.query;
    MonitoringAlertService.evaluateInBackground(companyId);
    const result = await MonitoringAlertService.getAlerts(companyId, {
        severity: str(q.severity),
        alertType: str(q.alertType),
        status: str(q.status),
        page: num(q.page),
        pageSize: num(q.pageSize) ?? num(q.limit),
    });
    return sendSuccess(res, 'Alerts', result);
});

// PATCH /alerts/:alertId/acknowledge
export const acknowledgeAlert = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, userId } = getActor(req);
    const alertId = String((req.params as Record<string, string>).alertId || '');
    const note = (req.body as { note?: string } | undefined)?.note;
    const alert = await MonitoringAlertService.applyAction(companyId, alertId, userId, 'acknowledge', note);
    return sendSuccess(res, 'Marked as seen', alert);
});

// PATCH /alerts/:alertId/resolve
export const resolveAlert = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, userId } = getActor(req);
    const alertId = String((req.params as Record<string, string>).alertId || '');
    const { note, resolutionReason } = (req.body as { note?: string; resolutionReason?: string }) || {};
    const alert = await MonitoringAlertService.applyAction(companyId, alertId, userId, 'resolve', note, resolutionReason);
    return sendSuccess(res, 'Alert resolved', alert);
});

// POST /alerts/evaluate — "Check now"
export const evaluateAlerts = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = getActor(req);
    const created = await MonitoringAlertService.evaluateAndGenerateAlerts(companyId);
    return sendSuccess(res, created.length ? `${created.length} new alert${created.length === 1 ? '' : 's'}` : 'No new problems found', {
        count: created.length,
        alerts: created,
    });
});
