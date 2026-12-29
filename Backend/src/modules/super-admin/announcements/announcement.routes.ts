import { Router } from 'express';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf, parseBody } from '../shared/parse-body';
import { AnnouncementService, createAnnouncementSchema } from './announcement.service';
import { AnnouncementController } from './announcement.controller';

const router = Router();
router.use(requireSuperAdmin);

router.get('/', AnnouncementController.list);
router.post('/', AnnouncementController.create);
/** Drafts and planned ones only. */
router.put('/:id', catchAsync(async (req, res) => {
    const doc = await AnnouncementService.update(String(req.params.id), parseBody(createAnnouncementSchema, req.body) as any, actorOf(req));
    sendSuccess(res, 'Announcement saved', { id: String(doc._id), status: doc.status });
}));
router.delete('/:id', catchAsync(async (req, res) => {
    await AnnouncementService.remove(String(req.params.id), actorOf(req));
    sendSuccess(res, 'Announcement deleted', null);
}));

export default router;
