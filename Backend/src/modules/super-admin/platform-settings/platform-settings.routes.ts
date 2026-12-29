import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { User } from '../../users/user.model';
import { plainIp } from '../../../utils/ip-rules';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import {
    billingSettingsSchema, dataSettingsSchema, generalSettingsSchema, ipRulesSchema, mailSettingsSchema, maintenanceSchema, PlatformSettingsService,
    securitySettingsSchema, signupSettingsSchema, subscriptionSettingsSchema,
} from './platform-settings.service';

/** Mounted at /superadmin/platform-settings. Who may use which route: team/platform-access.ts. */
const router = Router();
router.use(requireSuperAdmin);


router.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Platform settings', { ...(await PlatformSettingsService.get()), yourIp: plainIp(req.ip) });
}));
router.put('/billing', catchAsync(async (req, res) => {
    sendSuccess(res, 'Billing settings saved', await PlatformSettingsService.saveBilling(parseBody(billingSettingsSchema, req.body), actorOf(req)));
}));
router.put('/general', catchAsync(async (req, res) => {
    sendSuccess(res, 'Settings saved', await PlatformSettingsService.saveGeneral(parseBody(generalSettingsSchema, req.body), actorOf(req)));
}));
router.put('/maintenance', catchAsync(async (req, res) => {
    sendSuccess(res, 'Maintenance mode saved', await PlatformSettingsService.saveMaintenance(parseBody(maintenanceSchema, req.body) as any, actorOf(req)));
}));

router.put('/signup', catchAsync(async (req, res) => {
    sendSuccess(res, 'Signup settings saved', await PlatformSettingsService.saveSignup(parseBody(signupSettingsSchema, req.body), actorOf(req)));
}));
router.put('/security', catchAsync(async (req, res) => {
    sendSuccess(res, 'Security settings saved', await PlatformSettingsService.saveSecurity(parseBody(securitySettingsSchema, req.body), actorOf(req)));
}));
router.put('/subscriptions', catchAsync(async (req, res) => {
    sendSuccess(res, 'Subscription rules saved', await PlatformSettingsService.saveSubscriptions(parseBody(subscriptionSettingsSchema, req.body), actorOf(req)));
}));
router.put('/data', catchAsync(async (req, res) => {
    sendSuccess(res, 'Settings saved', await PlatformSettingsService.saveData(parseBody(dataSettingsSchema, req.body), actorOf(req)));
}));
router.put('/mail', catchAsync(async (req, res) => {
    sendSuccess(res, 'Mail server saved', await PlatformSettingsService.saveMail(parseBody(mailSettingsSchema, req.body) as any, actorOf(req)));
}));
router.delete('/mail', catchAsync(async (req, res) => {
    sendSuccess(res, 'Mail settings of the server are used again', await PlatformSettingsService.resetMail(actorOf(req)));
}));
/** Sends a test with the settings in the form, to the person who asks. */
router.post('/mail/test', catchAsync(async (req, res) => {
    const me = await User.findById(actorOf(req)).select('email').lean();
    if (!me?.email) throw AppError.badRequest('Your account has no email address.');
    await PlatformSettingsService.testMail(parseBody(mailSettingsSchema, req.body) as any, me.email);
    sendSuccess(res, `Test email sent to ${me.email}`, null);
}));
router.put('/ip-rules', catchAsync(async (req, res) => {
    const ip = plainIp(req.ip);
    const saved = await PlatformSettingsService.saveIpRules(parseBody(ipRulesSchema, req.body) as any, actorOf(req), ip);
    sendSuccess(res, 'IP rules saved', { ...saved, yourIp: ip });
}));

export default router;
