import { Request, Response } from 'express';
import { SuperAdminSystemHealthService } from './system-health.service';
import { sendSuccess, sendError } from '../../../utils/response';
import { listServerErrors } from './server-error-log';
import { storageByCompany } from './storage-usage.service';

export class SuperAdminSystemHealthController {
    public static async getHealth(req: Request, res: Response): Promise<Response> {
        try {
            const data = await SuperAdminSystemHealthService.getHealth();
            return sendSuccess(res, 'System health retrieved successfully', data);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to retrieve system health', 500);
        }
    }

    public static async getMetrics(req: Request, res: Response): Promise<Response> {
        try {
            const data = await SuperAdminSystemHealthService.getMetrics();
            return sendSuccess(res, 'System metrics retrieved successfully', data);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to retrieve system metrics', 500);
        }
    }

    /** GET /api/superadmin/system-health/errors?hours=72&limit=50 */
    public static async getErrors(req: Request, res: Response): Promise<Response> {
        try {
            const hours = Math.min(14 * 24, Math.max(1, Number(req.query.hours) || 72));
            const limit = Number(req.query.limit) || 50;
            return sendSuccess(res, 'Recent server errors', await listServerErrors(limit, hours));
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to load server errors', 500);
        }
    }

    /** GET /api/superadmin/system-health/storage?limit=25 */
    public static async getStorage(req: Request, res: Response): Promise<Response> {
        try {
            return sendSuccess(res, 'Storage by company', await storageByCompany(Number(req.query.limit) || 25));
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to load storage usage', 500);
        }
    }
}
