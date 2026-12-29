import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { CouponService, createCouponSchema, updateCouponSchema } from './coupon.service';

/** Mounted at /superadmin/coupons. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Coupons', await CouponService.list());
}));
router.post('/', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Coupon created', await CouponService.create(parseBody(createCouponSchema, req.body) as any, actorOf(req)), 201);
}));
router.patch('/:id', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Coupon saved', await CouponService.update(req.params.id, parseBody(updateCouponSchema, req.body), actorOf(req)));
}));
router.delete('/:id', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Coupon deleted', await CouponService.remove(req.params.id, actorOf(req)));
}));

export default router;
