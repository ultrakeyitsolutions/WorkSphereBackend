import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { catchAsync } from '../../../utils/catchAsync';
import { AppError } from '../../../utils/AppError';
import { sendSuccess } from '../../../utils/response';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { PLATFORM_ROLES } from './platform-access';
import { PlatformTeamService } from './team.service';

/** Mounted at /superadmin/team. Owners only: no other staff role lists it in platform-access.ts. */
const router = Router();
router.use(requireSuperAdmin);

const role = z.enum(PLATFORM_ROLES);
const addSchema = z.object({ name: z.string().trim().min(2, 'Enter a name').max(100), email: z.string().trim().email('Enter a valid email'), platformRole: role });
const updateSchema = z
    .object({ platformRole: role.optional(), isActive: z.boolean().optional() })
    .refine((v) => (v.platformRole === undefined) !== (v.isActive === undefined), 'Change either the role or the status');

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
    const result = schema.safeParse(body);
    if (!result.success) throw AppError.badRequest(result.error.issues.map((i) => i.message).join('. '));
    return result.data;
}
const ids = (req: any) => {
    if (!Types.ObjectId.isValid(req.params.memberId)) throw AppError.notFound('Team member not found');
    return [String(req.params.memberId), String(req.user.userId)] as const;
};

router.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Platform team', await PlatformTeamService.list());
}));
router.post('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Team member added', await PlatformTeamService.add(parse(addSchema, req.body), (req as any).user.userId), 201);
}));
router.patch('/:memberId', catchAsync(async (req, res) => {
    const [memberId, actorId] = ids(req);
    const input = parse(updateSchema, req.body);
    const member = input.platformRole
        ? await PlatformTeamService.changeRole(memberId, input.platformRole, actorId)
        : await PlatformTeamService.setActive(memberId, input.isActive!, actorId);
    sendSuccess(res, 'Team member updated', member);
}));
router.post('/:memberId/reset-access', catchAsync(async (req, res) => {
    sendSuccess(res, 'Access reset', await PlatformTeamService.resetAccess(...ids(req)));
}));

export default router;
