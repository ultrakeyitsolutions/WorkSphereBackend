import { NextFunction, Response, Router } from 'express';
import { z } from 'zod';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import { validateRequest } from '../../middleware/validateRequest';
import { sendSuccess } from '../../utils/response';
import { WorkforceScopeService } from '../access-control/workforce-scope.service';
import { AuthenticatedRequest } from '../auth/auth.types';
import { ShiftChangeStatus } from './shift-change-request.model';
import { ShiftChangeRequestService } from './shift-change-request.service';
import { idSchema } from './shift.validator';

const router = Router();
const adminOnly = authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN');

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD');
const createSchema = z.object({
    body: z.object({
        shiftId: idSchema,
        fromDate: day,
        toDate: day,
        reason: z.string().trim().min(3, 'Please give a reason').max(500),
    }).refine((b) => b.toDate >= b.fromDate, { message: 'The end date cannot be before the start date', path: ['toDate'] }),
});
const listSchema = z.object({ query: z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional() }) });
const paramSchema = z.object({ params: z.object({ id: idSchema }) });
const reviewSchema = paramSchema.extend({ body: z.object({ note: z.string().trim().max(500).optional() }).optional().default({}) });

type Handler = (req: AuthenticatedRequest, companyId: string, userId: string) => Promise<unknown>;
const handle = (message: string, run: Handler, status = 200) => async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
        return sendSuccess(res, message, await run(req, req.user!.companyId as string, req.user!.userId), status);
    } catch (error) {
        return next(error);
    }
};

// POST   /api/v1/company/shift-requests            ask for another shift (yourself only)
// GET    /api/v1/company/shift-requests            your own; everyone's for admins
// DELETE /api/v1/company/shift-requests/:id        withdraw your pending request
// PATCH  /api/v1/company/shift-requests/:id/approve | /reject   (admins)
router.post('/', validateRequest(createSchema), handle('Shift change requested', (req, companyId, userId) =>
    ShiftChangeRequestService.create(companyId, userId, req.body), 201));
router.get('/', validateRequest(listSchema), handle('Shift change requests retrieved', async (req, companyId) =>
    ShiftChangeRequestService.list(companyId, await WorkforceScopeService.resolve(req.user!), req.query.status as ShiftChangeStatus | undefined)));
router.delete('/:id', validateRequest(paramSchema), handle('Shift change request cancelled', (req, companyId, userId) =>
    ShiftChangeRequestService.cancel(companyId, userId, req.params.id as string)));
router.patch('/:id/approve', adminOnly, validateRequest(reviewSchema), handle('Shift change approved', (req, companyId, userId) =>
    ShiftChangeRequestService.review(companyId, userId, req.params.id as string, true, req.body?.note)));
router.patch('/:id/reject', adminOnly, validateRequest(reviewSchema), handle('Shift change rejected', (req, companyId, userId) =>
    ShiftChangeRequestService.review(companyId, userId, req.params.id as string, false, req.body?.note)));

export default router;
