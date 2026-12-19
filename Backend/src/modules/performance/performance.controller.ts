import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { AppError } from '../../utils/AppError';
import { PerformanceService } from './performance.service';

type Loader = (req: AuthenticatedRequest) => Promise<unknown>;

/**
 * Wraps a loader with consistent auth + error handling.
 * Known errors (AppError) keep their status; anything else is a 500 with a generic message.
 */
const handle = (fallbackMessage: string, load: Loader) => async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    try {
        const data = await load(req);
        return res.status(200).json({ success: true, data });
    } catch (err: any) {
        const status = err instanceof AppError || typeof err?.statusCode === 'number' ? err.statusCode : 500;
        if (status >= 500) console.error(`[performance] ${fallbackMessage}:`, err);
        return res.status(status).json({
            success: false,
            message: status >= 500 ? fallbackMessage : err.message,
        });
    }
};

const target = (req: AuthenticatedRequest) => String(req.params.userId);
const q = (req: AuthenticatedRequest) => req.query as any;

/** GET /api/v1/company/users/:userId/performance */
export const getPerformanceSummary = handle('Failed to fetch performance summary', (req) =>
    PerformanceService.getPerformanceSummary(req.user!, target(req), q(req))
);

/** GET /api/v1/company/users/:userId/performance/timeline */
export const getPerformanceTimeline = handle('Failed to fetch performance timeline', (req) =>
    PerformanceService.getTimeline(req.user!, target(req), q(req))
);

/** GET /api/v1/company/users/:userId/performance/tasks */
export const getPerformanceTasks = handle('Failed to fetch performance task breakdown', (req) =>
    PerformanceService.getTasks(req.user!, target(req), q(req))
);

/** GET /api/v1/company/users/:userId/performance/meetings */
export const getPerformanceMeetings = handle('Failed to fetch performance meeting breakdown', (req) =>
    PerformanceService.getMeetings(req.user!, target(req), q(req))
);

/** GET /api/v1/company/users/:userId/performance/daily */
export const getPerformanceDaily = handle('Failed to fetch performance daily trends', (req) =>
    PerformanceService.getDailyTrends(req.user!, target(req), q(req))
);
