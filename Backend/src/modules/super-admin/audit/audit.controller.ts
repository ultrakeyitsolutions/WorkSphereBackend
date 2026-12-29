import { Request, Response } from 'express';
import { SuperAdminAuditService } from './audit.service';
import { getPaginationParams } from '../shared/pagination.util';
import { sendSuccess, sendError } from '../../../utils/response';
import { catchAsync } from '../../../utils/catchAsync';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { actorOf } from '../shared/parse-body';
import { AppError } from '../../../utils/AppError';

const filtersOf = (req: Request) => ({
    search: req.query.search as string,
    actorEmail: req.query.actorEmail as string,
    success: req.query.success as string,
    actorUserId: req.query.actorUserId as string,
    targetUserId: req.query.targetUserId as string,
    companyId: req.query.companyId as string,
    action: req.query.action as string,
    module: req.query.module as string,
    startDate: req.query.startDate as string,
    endDate: req.query.endDate as string,
});

export class SuperAdminAuditController {
    /** GET /audit/logs/export: the filtered log as a CSV file. */
    public static exportLogs = catchAsync(async (req: Request, res: Response) => {
        const filters = filtersOf(req);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
        try {
            const rows = await SuperAdminAuditService.exportCsv(filters, res);
            res.end();
            const used = Object.fromEntries(Object.entries(filters).filter(([, v]) => v));
            AuditLogService.log({ action: AuditAction.AUDIT_LOG_EXPORTED, actorId: actorOf(req), success: true, description: `Audit log exported (${rows} entries)`, metadata: { rows, filters: used }, req }).catch(() => {});
        } catch (err: any) {
            console.error('[AuditExport] failed:', err?.message);
            // Part of the file may be sent already: break the download off, so it can't pass for complete.
            res.destroy();
        }
    });

    public static async listLogs(req: Request, res: Response): Promise<Response> {
        try {
            const pagination = getPaginationParams(req);
            const filters = filtersOf(req);

            const result = await SuperAdminAuditService.listLogs(pagination, filters);
            return res.status(200).json({
                success: true,
                message: 'Audit logs retrieved successfully',
                data: {
                    logs: result.items,
                    pagination: result.pagination,
                },
            });
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to list audit logs', statusCode);
        }
    }

    public static async getLogById(req: Request, res: Response): Promise<Response> {
        try {
            const auditId = String(req.params.auditId);
            const log = await SuperAdminAuditService.getLogById(auditId);
            return sendSuccess(res, 'Audit log details retrieved successfully', log);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get audit log details', statusCode);
        }
    }
}
