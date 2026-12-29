import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { WebhookEventsService } from './webhook-events.service';

/** Mounted at /superadmin/webhook-events. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Payment events', await WebhookEventsService.list(req.query));
}));
router.get('/:id', catchAsync(async (req, res) => {
    sendSuccess(res, 'Payment event', await WebhookEventsService.get(String(req.params.id)));
}));
router.post('/:id/retry', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Payment event tried again', await WebhookEventsService.retry(String(req.params.id), actorOf(req)));
}));

export default router;
