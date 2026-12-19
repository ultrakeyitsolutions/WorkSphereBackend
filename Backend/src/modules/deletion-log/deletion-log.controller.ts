import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { DeletionLogService } from './deletion-log.service';

const ctx = (req: AuthenticatedRequest) => {
    const companyId = req.user?.companyId;
    const userId = req.user?.userId;
    if (!companyId || !userId) throw AppError.unauthorized('Company context required');
    return { companyId, userId };
};

/** GET /company/deletion-logs?type=PROJECT|TASK|MEMBER&page=&limit= */
export const listDeletionLogs = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId } = ctx(req);
    const result = await DeletionLogService.list(companyId, {
        type: typeof req.query.type === 'string' ? req.query.type : undefined,
        page: Number(req.query.page) || undefined,
        limit: Number(req.query.limit) || undefined,
    });
    return sendSuccess(res, 'Deleted items retrieved', result);
});

/** POST /company/deletion-logs/:logId/restore */
export const restoreDeletedItem = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, userId } = ctx(req);
    const result = await DeletionLogService.restore(companyId, String(req.params.logId), userId);
    return sendSuccess(res, 'Restored', result);
});
