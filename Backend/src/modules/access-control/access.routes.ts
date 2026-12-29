/**
 * GET /access/capabilities?keys=a,b (PR 8H): what the signed-in person may do now, for buttons
 * that have no resource list to carry a flag (quick meetings, calendar settings, the Manager
 * Workspace, reviews). The answers come from the same decisions the endpoints apply
 * (AccessControlService), in the current mode of each rule.
 *
 * Only `allowed`, a reason code and a plain message per key: no policy names, layers, ids or
 * internal details (toPublicDecision). Unknown keys are ignored. Works in every mode of rule
 * access-engine: it is a read of existing decisions and changes nothing.
 */
import { Router, Response } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { catchAsync } from '../../utils/catchAsync';
import { sendError, sendSuccess } from '../../utils/response';
import { AuthenticatedRequest } from '../auth/auth.types';
import { AccessControlService } from './access-control.service';
import { FeatureAvailabilityService } from '../entitlements/feature-availability.service';
import { withRequestReuse } from './access-context';
import { MemberPermissionService } from './member-permission.service';
import { SWITCH_ACTIONS } from '../organization/permissions/access-switches.service';

const router = Router();
const MAX_KEYS = 20;

router.get('/capabilities', authenticate, catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) return sendError(res, 'Company context required', 400);
    const keys = String(req.query.keys || '').split(',').map((key) => key.trim()).filter(Boolean);
    if (keys.length > MAX_KEYS) return sendError(res, `At most ${MAX_KEYS} capabilities at a time`, 400);
    const capabilities = await AccessControlService.getCapabilities({ userId, companyId: String(companyId), role: String(req.user?.role || '') }, keys);
    return sendSuccess(res, 'Capabilities', { capabilities });
}));

/**
 * GET /access/features (PR 10K): for the signed-in member, each module and company feature:
 * available or not, a state and a plain message ("disabled by your Company Admin",
 * "unavailable under your company's current subscription"…). No plan, price, dates or usage;
 * `canManageBilling` says whether upgrade navigation may be shown.
 */
router.get('/features', authenticate, catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) return sendError(res, 'Company context required', 400);
    // PR 11A: each lookup read once in this request (decisions unchanged).
    const view = await withRequestReuse(() => FeatureAvailabilityService.forMember(String(companyId), String(userId), String(req.user?.role || '')));
    return sendSuccess(res, 'Feature availability', view);
}));

/**
 * GET /access/switched-off: the actions of Settings → Permissions → Grant Access that are Off for
 * the signed-in person, so that every screen hides their buttons. The endpoints still decide.
 */
router.get('/switched-off', authenticate, catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user?.userId || !req.user.companyId) return sendError(res, 'Company context required', 400);
    const keys = SWITCH_ACTIONS.filter((a) => !a.unit).map((a) => a.key);
    return sendSuccess(res, 'Switched off', { off: await withRequestReuse(() => MemberPermissionService.switchedOffAmong(req.user, keys)) });
}));

export default router;
