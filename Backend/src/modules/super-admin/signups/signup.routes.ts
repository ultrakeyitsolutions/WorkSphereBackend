import { Router } from 'express';
import { z } from 'zod';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { SignupService } from './signup.service';

const rejectSchema = z.object({ reason: z.string().trim().max(500, 'Use at most 500 characters').default('') }).strict();

/** Mounted at /superadmin/signups: companies waiting for approval. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Waiting signups', await SignupService.waiting());
}));
router.post('/:id/approve', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Signup approved', await SignupService.approve(req.params.id, actorOf(req)));
}));
router.post('/:id/reject', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Signup declined', await SignupService.reject(req.params.id, actorOf(req), parseBody(rejectSchema, req.body ?? {}).reason!));
}));

export default router;
