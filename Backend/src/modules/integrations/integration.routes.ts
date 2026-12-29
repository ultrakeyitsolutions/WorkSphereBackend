import { NextFunction, Request, Response, Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { env } from '../../config/env';
import { authenticate } from '../../middleware/auth.middleware';
import { blockImpersonatedOperations } from '../../middleware/impersonation.middleware';
import { RedisRateLimitStore } from '../../middleware/redis-rate-limit.store';
import { EntitlementService } from '../../services/entitlement.service';
import { AppError } from '../../utils/AppError';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { actorOf, parseBody } from '../super-admin/shared/parse-body';
import { ApiCaller, ApiKeyService, apiKeySchema } from './api-key.service';
import { ExternalData } from './external-data';
import { API_ACCESS, requireOwnAdmin, requirePlanFeature } from './integration-features';
import { API_SCOPES, ApiScope, WEBHOOK_EVENTS } from './integration.models';
import { WebhookDeliveryService, webhookSchema } from './webhook-delivery.service';

/** Mounted at /company/integrations. Company admins themselves: a key or secret must not go to someone who is signed in as them. */
export const companyIntegrationRoutes = Router();
const companyOf = (req: any): string => {
    if (!req.user?.companyId) throw AppError.badRequest('Organization context is required');
    return String(req.user.companyId);
};
companyIntegrationRoutes.use(authenticate, requireOwnAdmin);
companyIntegrationRoutes.use((req: Request, res: Response, next: NextFunction) => (req.method === 'GET' ? next() : (blockImpersonatedOperations() as any)(req, res, next)));
companyIntegrationRoutes.use(requirePlanFeature(API_ACCESS, "Your plan doesn't include API keys and webhooks. Upgrade to connect other tools."));

companyIntegrationRoutes.get('/', catchAsync(async (req, res) => {
    const companyId = companyOf(req);
    const [included, keys, webhooks] = await Promise.all([EntitlementService.hasFeature(companyId, API_ACCESS), ApiKeyService.list(companyId), WebhookDeliveryService.list(companyId)]);
    sendSuccess(res, 'Integrations', { included, apiUrl: `${env.API_PUBLIC_URL}/ext/v1`, scopes: API_SCOPES, events: WEBHOOK_EVENTS, keys, webhooks });
}));
companyIntegrationRoutes.post('/api-keys', catchAsync(async (req, res) => {
    sendSuccess(res, 'API key created', await ApiKeyService.create(companyOf(req), actorOf(req), parseBody(apiKeySchema, req.body) as any, req), 201);
}));
companyIntegrationRoutes.delete('/api-keys/:id', catchAsync(async (req, res) => {
    await ApiKeyService.revoke(companyOf(req), actorOf(req), req.params.id, req);
    sendSuccess(res, 'API key revoked', null);
}));
const testLimiter = rateLimit({
    store: new RedisRateLimitStore('webhook-test'), passOnStoreError: true, windowMs: 60 * 60 * 1000, limit: 60,
    keyGenerator: (req: any) => String(req.user?.userId || 'unknown'), standardHeaders: 'draft-7', legacyHeaders: false,
    message: { success: false, message: 'Too many tests. Please try again later.' },
});
companyIntegrationRoutes.post('/webhooks', catchAsync(async (req, res) => {
    sendSuccess(res, 'Webhook added', await WebhookDeliveryService.create(companyOf(req), actorOf(req), parseBody(webhookSchema, req.body) as any, req), 201);
}));
companyIntegrationRoutes.put('/webhooks/:id', catchAsync(async (req, res) => {
    sendSuccess(res, 'Webhook saved', await WebhookDeliveryService.update(companyOf(req), actorOf(req), req.params.id, parseBody(webhookSchema, req.body) as any, req));
}));
companyIntegrationRoutes.delete('/webhooks/:id', catchAsync(async (req, res) => {
    await WebhookDeliveryService.remove(companyOf(req), actorOf(req), req.params.id, req);
    sendSuccess(res, 'Webhook deleted', null);
}));
companyIntegrationRoutes.post('/webhooks/:id/secret', catchAsync(async (req, res) => {
    sendSuccess(res, 'New secret created', await WebhookDeliveryService.replaceSecret(companyOf(req), actorOf(req), req.params.id, req));
}));
companyIntegrationRoutes.post('/webhooks/:id/test', testLimiter, catchAsync(async (req, res) => {
    sendSuccess(res, 'Test sent', await WebhookDeliveryService.test(companyOf(req), req.params.id));
}));
companyIntegrationRoutes.get('/webhooks/:id/deliveries', catchAsync(async (req, res) => {
    sendSuccess(res, 'Messages', await WebhookDeliveryService.deliveries(companyOf(req), req.params.id, req.query));
}));
companyIntegrationRoutes.post('/webhooks/deliveries/:id/resend', testLimiter, catchAsync(async (req, res) => {
    await WebhookDeliveryService.resend(companyOf(req), req.params.id);
    sendSuccess(res, 'It will be sent again', null);
}));

/** Mounted at /ext/v1. For other tools, with an API key. Read only. */
export const externalApiRoutes = Router();
const failedKeyLimiter = rateLimit({
    store: new RedisRateLimitStore('ext-auth'), passOnStoreError: true, windowMs: 15 * 60 * 1000, limit: 100,
    // Only calls with a wrong key count; a valid key has its own allowance below.
    skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    keyGenerator: (req) => ipKeyGenerator(req.ip || '127.0.0.1'), standardHeaders: false, legacyHeaders: false,
    message: { success: false, message: 'Too many requests without a valid API key. Please try again later.' },
});
const keyLimiter = rateLimit({
    store: new RedisRateLimitStore('ext-key'), passOnStoreError: true, windowMs: 60 * 1000, limit: 120,
    keyGenerator: (req: any) => req.apiCaller.keyId, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { success: false, message: 'This API key can make 120 requests a minute. Please slow down.' },
});
const callerOf = (req: any): ApiCaller => req.apiCaller;
externalApiRoutes.use(failedKeyLimiter, catchAsync(async (req: any, _res: Response, next: NextFunction) => {
    req.apiCaller = await ApiKeyService.authenticate(/^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '', req.ip);
    next();
}), keyLimiter);
const scope = (needed: ApiScope) => (req: any, _res: Response, next: NextFunction) =>
    next(callerOf(req).scopes.includes(needed) ? undefined : new AppError(`This API key doesn't have the permission ${needed}`, 403, { code: 'MISSING_SCOPE' }));

externalApiRoutes.get('/company', catchAsync(async (req, res) => {
    const caller = callerOf(req);
    sendSuccess(res, 'Company', { id: caller.companyId, name: caller.companyName, scopes: caller.scopes });
}));
externalApiRoutes.get('/members', scope('members:read'), catchAsync(async (req, res) => {
    sendSuccess(res, 'Members', await ExternalData.members(callerOf(req).companyId, req.query));
}));
externalApiRoutes.get('/projects', scope('projects:read'), catchAsync(async (req, res) => {
    sendSuccess(res, 'Projects', await ExternalData.projects(callerOf(req).companyId, req.query));
}));
externalApiRoutes.get('/projects/:id', scope('projects:read'), catchAsync(async (req, res) => {
    sendSuccess(res, 'Project', await ExternalData.project(callerOf(req).companyId, req.params.id));
}));
externalApiRoutes.get('/tasks', scope('tasks:read'), catchAsync(async (req, res) => {
    sendSuccess(res, 'Tasks', await ExternalData.tasks(callerOf(req).companyId, req.query));
}));
externalApiRoutes.get('/tasks/:id', scope('tasks:read'), catchAsync(async (req, res) => {
    sendSuccess(res, 'Task', await ExternalData.task(callerOf(req).companyId, req.params.id));
}));
