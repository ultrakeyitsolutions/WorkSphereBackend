import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { JobMonitorService } from './job-monitor.service';

/** Mounted at /superadmin/jobs. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Background jobs', await JobMonitorService.list());
}));
router.post('/:key/run', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'The job starts within a few seconds', await JobMonitorService.request(String(req.params.key), actorOf(req)));
}));

export default router;
