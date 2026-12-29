import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { FeatureOverrideService, overrideSchema } from './feature-override.service';

/** Mounted at /superadmin/companies/:companyId/feature-overrides. */
const router = Router({ mergeParams: true });
router.use(requireSuperAdmin);

router.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Company features', await FeatureOverrideService.list(String(req.params.companyId)));
}));
router.put('/:featureId', catchAsync(async (req: any, res) => {
    const input = parseBody(overrideSchema, req.body) as any;
    sendSuccess(res, 'Exception saved', await FeatureOverrideService.set(req.params.companyId, req.params.featureId, input, actorOf(req)));
}));
router.delete('/:featureId', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Exception removed', await FeatureOverrideService.remove(req.params.companyId, req.params.featureId, actorOf(req)));
}));

export default router;
