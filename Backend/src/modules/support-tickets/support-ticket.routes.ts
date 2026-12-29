import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../../middleware/auth.middleware';
import { authorizeRoles } from '../../middleware/authorization.middleware';
import { RedisRateLimitStore } from '../../middleware/redis-rate-limit.store';
import { AppError } from '../../utils/AppError';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { actorOf, parseBody } from '../super-admin/shared/parse-body';
import { requireSuperAdmin } from '../super-admin/shared/super-admin-guard';
import { platformRoleAllows, platformRoleOf } from '../super-admin/team/platform-access';
import { User } from '../users/user.model';
import { companyReplySchema, createTicketSchema, staffReplySchema, SupportTicketService, updateTicketSchema } from './support-ticket.service';

/** Mounted at /company/support-tickets. Company admins, also when the company's plan has run out. */
export const companySupportRoutes = Router();
const companyOf = (req: any): string => {
    if (!req.currentUser?.companyId) throw AppError.badRequest('Organization context is required');
    return String(req.currentUser.companyId);
};
const writeLimiter = rateLimit({
    store: new RedisRateLimitStore('support-ticket'), passOnStoreError: true, windowMs: 60 * 60 * 1000, limit: 60,
    keyGenerator: (req: any) => String(req.currentUser?.userId || 'unknown'), standardHeaders: 'draft-7', legacyHeaders: false,
    message: { success: false, message: 'Too many messages. Please try again later.' },
});
companySupportRoutes.use(authenticate, authorizeRoles('COMPANY_ADMIN', 'Admin'));
companySupportRoutes.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Support tickets', await SupportTicketService.listForCompany(companyOf(req), req.query));
}));
companySupportRoutes.post('/', writeLimiter, catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Ticket sent', await SupportTicketService.create(companyOf(req), req.currentUser.userId, parseBody(createTicketSchema, req.body) as any), 201);
}));
companySupportRoutes.get('/:id', catchAsync(async (req, res) => {
    sendSuccess(res, 'Support ticket', await SupportTicketService.getForCompany(companyOf(req), String(req.params.id)));
}));
companySupportRoutes.post('/:id/messages', writeLimiter, catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Reply sent', await SupportTicketService.replyFromCompany(companyOf(req), req.currentUser.userId, req.params.id, parseBody(companyReplySchema, req.body).message), 201);
}));
companySupportRoutes.post('/:id/close', catchAsync(async (req, res) => {
    sendSuccess(res, 'Ticket closed', await SupportTicketService.closeFromCompany(companyOf(req), String(req.params.id)));
}));

/** Mounted at /superadmin/support-tickets. */
export const platformSupportRoutes = Router();
platformSupportRoutes.use(requireSuperAdmin);
platformSupportRoutes.get('/', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Support tickets', await SupportTicketService.list(req.query, actorOf(req)));
}));
platformSupportRoutes.get('/assignees', catchAsync(async (_req, res) => {
    sendSuccess(res, 'People who answer tickets', await SupportTicketService.assignees());
}));
platformSupportRoutes.get('/:id', catchAsync(async (req: any, res) => {
    const ticket = await SupportTicketService.get(req.params.id);
    const me = await User.findById(actorOf(req)).select('platformRole').lean();
    if (platformRoleAllows(platformRoleOf(me as any), 'PATCH', req.originalUrl)) await SupportTicketService.markSeen(req.params.id);
    sendSuccess(res, 'Support ticket', ticket);
}));
platformSupportRoutes.post('/:id/messages', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Reply sent', await SupportTicketService.replyFromStaff(actorOf(req), req.params.id, parseBody(staffReplySchema, req.body) as any), 201);
}));
platformSupportRoutes.patch('/:id', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Ticket saved', await SupportTicketService.update(actorOf(req), req.params.id, parseBody(updateTicketSchema, req.body)));
}));
