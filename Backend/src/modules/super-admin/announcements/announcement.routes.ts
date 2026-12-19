import { Router } from 'express';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { AnnouncementController } from './announcement.controller';

const router = Router();
router.use(requireSuperAdmin);

router.get('/', AnnouncementController.list);
router.post('/', AnnouncementController.create);

export default router;
