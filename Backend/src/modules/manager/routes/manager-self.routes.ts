/**
 * GET /manager-access/me — whether the signed-in person may open the Manager Workspace in
 * the company of this session, and with which permissions (PR 6.1).
 *
 * Outside the /manager routes on purpose: those refuse anyone without the module grant, and
 * the screens must be able to ask. The answer comes from the same decision the API applies
 * (evaluateManagerWorkspace), so menus, guards and redirects follow the server in every mode.
 * Only flags, a reason code, permission keys and counts are returned: no ids or names.
 * The body is managerAccessView, shared with the access snapshot (PR 11).
 */
import { Router, Response } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import { catchAsync } from '../../../utils/catchAsync';
import { sendError, sendSuccess } from '../../../utils/response';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { managerAccessView } from '../services/manager-access-view';

const router = Router();

router.get('/me', authenticate, catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId;
    const userId = req.user?.userId;
    if (!companyId || !userId) return sendError(res, 'Company context required', 400);
    return sendSuccess(res, 'Manager workspace access', await managerAccessView(companyId, userId, req.user?.role || ''));
}));

export default router;
