import { Response } from 'express';
import { ManagerRequest } from '../middleware/manager-access.middleware';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { ManagerReportService } from '../services/manager-report.service';
import type { ReportFile, ReportFormat } from '../services/report-file';
import { ReportAccessService } from '../services/report-access.service';

export const getTeamPerformanceReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getTeamPerformanceReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getEmployeePerformanceReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getEmployeePerformanceReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getProjectPerformanceReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getProjectPerformanceReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getTaskManagementReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getTaskManagementReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getAttendanceTimesheetReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getAttendanceTimesheetReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getWorkloadDistributionReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getWorkloadDistributionReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getEscalationReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getEscalationReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getTeamActivityReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getTeamActivityReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getDeadlineDeliveryReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getDeadlineDeliveryReport(scope, req.query as any);
    return res.status(200).json(result);
});

export const getManagementSummaryReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const result = await ManagerReportService.getManagementSummaryReport(scope, req.query as any);
    return res.status(200).json(result);
});

/** ?format=xlsx: a formatted workbook (web); otherwise CSV (mobile app and older clients). */
export const reportFormat = (raw: unknown): ReportFormat => (raw === 'xlsx' ? 'xlsx' : 'csv');

/** Sends a report as a download. */
export const sendReportFile = (res: Response, file: ReportFile) => {
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/[^\w.-]/g, '_')}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(file.content);
};

/** GET /manager/reports: what this manager may view and download. */
export const listReports = catchAsync(async (req: ManagerRequest, res: Response) =>
    sendSuccess(res, 'Reports', { reports: await ReportAccessService.list(req.user as any, req.managerScope!) }));

export const exportReport = catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const reportType = String(req.query.reportType || 'TEAM_PERFORMANCE');
    const result = await ManagerReportService.exportReport(scope, reportType, req.query as any, {
        authorized: req.reportGranted === true, format: reportFormat(req.query.format),
    });
    return sendReportFile(res, result);
});
