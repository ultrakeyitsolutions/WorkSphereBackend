import { Request, Response } from 'express';
import { sendError, sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { AnnouncementService, createAnnouncementSchema } from './announcement.service';

const SAVED: Record<string, string> = { DRAFT: 'Draft saved', SCHEDULED: 'Announcement planned' };

export class AnnouncementController {
    /** GET /api/superadmin/announcements?page=&limit= */
    static async list(req: Request, res: Response) {
        try {
            const page = Number(req.query.page) || 1;
            const limit = Number(req.query.limit) || 20;
            return sendSuccess(res, 'Announcements', await AnnouncementService.list(page, limit));
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to load announcements', 500);
        }
    }

    /** POST /api/superadmin/announcements */
    static async create(req: Request, res: Response) {
        const parsed = createAnnouncementSchema.safeParse(req.body);
        if (!parsed.success) {
            const first = parsed.error.issues[0];
            return sendError(res, first?.message || 'Invalid announcement', 400, parsed.error.issues);
        }
        try {
            const actorUserId = (req as any).user?.userId || '';
            const doc = await AnnouncementService.create(parsed.data, actorUserId);
            return sendSuccess(res, SAVED[doc.status] ?? 'Announcement is being sent', { id: String(doc._id), status: doc.status }, 201);
        } catch (error: any) {
            const status = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to send announcement', status);
        }
    }
}
