import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { platformChatPolicySchema } from '../../chat/chat-policy';
import { actorOf, pageOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { CommunicationService } from './communication.service';

/** Mounted at /superadmin/communications. Add-ons for one company: /companies/:companyId/feature-overrides. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/overview', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Chat overview', await CommunicationService.overview());
}));
router.get('/companies', catchAsync(async (req, res) => {
    sendSuccess(res, 'Chat by company', await CommunicationService.companies({ ...pageOf(req.query, 50), search: typeof req.query.search === 'string' ? req.query.search.trim() : '' }));
}));
router.get('/companies/:companyId', catchAsync(async (req, res) => {
    sendSuccess(res, 'Company chat', await CommunicationService.company(String(req.params.companyId)));
}));
router.put('/companies/:companyId/policy', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Chat settings saved', await CommunicationService.updatePolicy(String(req.params.companyId), parseBody(platformChatPolicySchema, req.body), actorOf(req)));
}));

export default router;
