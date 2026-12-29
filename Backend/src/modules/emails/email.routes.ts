import { Router } from 'express';
import { AppError } from '../../utils/AppError';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { deliverMail } from '../companyadmin/settings/company-mail-delivery.service';
import { actorOf, parseBody } from '../super-admin/shared/parse-body';
import { requireSuperAdmin } from '../super-admin/shared/super-admin-guard';
import { User } from '../users/user.model';
import { EmailService, templateSchema } from './email.service';

/** Mounted at /superadmin/emails. */
const router = Router();
router.use(requireSuperAdmin);

router.get('/log', catchAsync(async (req, res) => {
    sendSuccess(res, 'Sent emails', await EmailService.log(req.query));
}));
router.get('/templates', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Email texts', await EmailService.templates());
}));
router.put('/templates/:key', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Email saved', await EmailService.save(String(req.params.key), parseBody(templateSchema, req.body), actorOf(req)));
}));
router.delete('/templates/:key', catchAsync(async (req: any, res) => {
    sendSuccess(res, 'Built-in text restored', await EmailService.reset(String(req.params.key), actorOf(req)));
}));
router.post('/templates/:key/preview', catchAsync(async (req, res) => {
    sendSuccess(res, 'Preview', EmailService.preview(String(req.params.key), parseBody(templateSchema, req.body)));
}));
/** Sends the text in the editor, with example values, to the person who asks. */
router.post('/templates/:key/test', catchAsync(async (req: any, res) => {
    const mail = EmailService.preview(String(req.params.key), parseBody(templateSchema, req.body));
    const me = await User.findById(actorOf(req)).select('email').lean();
    if (!me?.email) throw AppError.badRequest('Your account has no email address.');
    try {
        await deliverMail({ to: me.email, category: 'test', subject: `[Test] ${mail.subject}`, html: mail.html, text: mail.text });
    } catch (err: any) {
        throw new AppError(`The mail server did not accept the email: ${String(err?.message || 'unknown error').slice(0, 200)}`, 502);
    }
    sendSuccess(res, `Test email sent to ${me.email}`, null);
}));

export default router;
