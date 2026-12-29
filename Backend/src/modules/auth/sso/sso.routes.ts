import { NextFunction, Request, Response, Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { authenticate } from '../../../middleware/auth.middleware';
import { blockImpersonatedOperations } from '../../../middleware/impersonation.middleware';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit.store';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { requireOwnAdmin, requirePlanFeature, SSO } from '../../integrations/integration-features';
import { AppError } from '../../../utils/AppError';
import { actorOf, parseBody } from '../../super-admin/shared/parse-body';
import { AuthService } from '../auth.service';
import { domainSchema, ssoExchangeSchema, SsoService, ssoSettingsSchema, ssoStartSchema } from './sso.service';

const limiter = (name: string, limit: number) => rateLimit({
    store: new RedisRateLimitStore(name), passOnStoreError: true, windowMs: 15 * 60 * 1000, limit,
    keyGenerator: (req) => ipKeyGenerator(req.ip || '127.0.0.1'), standardHeaders: 'draft-7', legacyHeaders: false,
    // A whole office signs in from one address, so only failures count.
    skipSuccessfulRequests: true,
    message: { success: false, message: 'Too many attempts. Please wait 15 minutes and try again.' },
});

/** Mounted at /auth/sso. No sign-in. */
export const ssoRoutes = Router();
ssoRoutes.post('/start', limiter('sso-start', 30), catchAsync(async (req, res) => {
    sendSuccess(res, 'Go to the company login', await SsoService.start(parseBody(ssoStartSchema, req.body).email, req));
}));
ssoRoutes.post('/exchange', limiter('sso-exchange', 30), catchAsync(async (req, res) => {
    const { code, verifier } = parseBody(ssoExchangeSchema, req.body);
    const { userId, companyId } = await SsoService.redeem(code, verifier);
    sendSuccess(res, 'Login successful', await AuthService.loginWithSso(userId, companyId, req));
}));
const goTo = (res: Response, url: string) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(303, url);
};
ssoRoutes.get('/oidc/callback', catchAsync(async (req, res) => {
    goTo(res, await SsoService.callback('OIDC', { state: req.query.state, code: req.query.code, error: req.query.error }, req));
}));
ssoRoutes.post('/saml/callback', catchAsync(async (req, res) => {
    goTo(res, await SsoService.callback('SAML', { state: req.body?.RelayState, response: req.body?.SAMLResponse }, req));
}));

/** Mounted at /company/sso. The company's admins, not someone who is signed in as them. */
export const companySsoRoutes = Router();
const companyOf = (req: any): string => {
    if (!req.user?.companyId) throw AppError.badRequest('Organization context is required');
    return String(req.user.companyId);
};
companySsoRoutes.use(authenticate, requireOwnAdmin);
companySsoRoutes.use((req: Request, res: Response, next: NextFunction) => (req.method === 'GET' ? next() : (blockImpersonatedOperations() as any)(req, res, next)));
companySsoRoutes.use(requirePlanFeature(SSO, "Your plan doesn't include single sign-on. Upgrade to use your company login."));
companySsoRoutes.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Single sign-on', await SsoService.settings(companyOf(req)));
}));
companySsoRoutes.put('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Single sign-on saved', await SsoService.save(companyOf(req), actorOf(req), parseBody(ssoSettingsSchema, req.body) as any, req));
}));
companySsoRoutes.post('/domains', catchAsync(async (req, res) => {
    sendSuccess(res, 'Domain added', await SsoService.addDomain(companyOf(req), actorOf(req), (parseBody(domainSchema, req.body) as any).domain, req), 201);
}));
companySsoRoutes.post('/domains/:name/verify', catchAsync(async (req, res) => {
    sendSuccess(res, 'Domain proven', await SsoService.verifyDomain(companyOf(req), actorOf(req), String(req.params.name).toLowerCase(), req));
}));
companySsoRoutes.delete('/domains/:name', catchAsync(async (req, res) => {
    sendSuccess(res, 'Domain removed', await SsoService.removeDomain(companyOf(req), actorOf(req), String(req.params.name).toLowerCase(), req));
}));
