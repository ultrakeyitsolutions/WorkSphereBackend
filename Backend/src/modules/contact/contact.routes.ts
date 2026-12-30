import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { RedisRateLimitStore } from '../../middleware/redis-rate-limit.store';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { actorOf, parseBody } from '../super-admin/shared/parse-body';
import { requireSuperAdmin } from '../super-admin/shared/super-admin-guard';
import { platformRoleAllows, platformRoleOf } from '../super-admin/team/platform-access';
import { User } from '../users/user.model';
import { contactFormSchema, contactReplySchema, ContactService, contactUpdateSchema } from './contact.service';

/** Mounted at /public/contact. No sign-in, so few messages per address. */
export const publicContactRoutes = Router();
const formLimiter = rateLimit({
    store: new RedisRateLimitStore('contact-form'), passOnStoreError: true, windowMs: 60 * 60 * 1000, limit: 8,
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { success: false, message: 'You have sent several messages already. Please try again in an hour.' },
});
publicContactRoutes.post('/', formLimiter, catchAsync(async (req, res) => {
    await ContactService.create(parseBody(contactFormSchema, req.body) as any);
    sendSuccess(res, 'Message sent', null, 201);
}));

/** Mounted at /superadmin/contact-messages. */
export const platformContactRoutes = Router();
platformContactRoutes.use(requireSuperAdmin);
platformContactRoutes.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Contact messages', await ContactService.list(req.query));
}));
platformContactRoutes.get('/:id', catchAsync(async (req: any, res) => {
    const message = await ContactService.get(req.params.id);
    // Read-only staff can look without taking the message off the unread list.
    const me = await User.findById(actorOf(req)).select('platformRole').lean();
    if (platformRoleAllows(platformRoleOf(me as any), 'PATCH', req.originalUrl)) await ContactService.markSeen(req.params.id);
    sendSuccess(res, 'Contact message', message);
}));
platformContactRoutes.post('/:id/replies', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Answer sent', await ContactService.reply(actorOf(req), req.params.id, parseBody(contactReplySchema, req.body).message), 201);
}));
platformContactRoutes.patch('/:id', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Message saved', await ContactService.update(req.params.id, parseBody(contactUpdateSchema, req.body)));
}));
platformContactRoutes.delete('/:id', catchAsync(async (req: any, res) => {
    await ContactService.remove(actorOf(req), req.params.id);
    sendSuccess(res, 'Message deleted', null);
}));
