import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import hpp from 'hpp';
import { apiRateLimiter } from './middleware/rate-limit.middleware';
import pinoHttp from 'pino-http';
import routes from './routes';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import { friendlyErrorResponses } from './middleware/friendly-error-response.middleware';
import { captureServerErrors } from './modules/super-admin/system-health/server-error-log';
import { trustProxySetting } from './utils/client-ip';
import { env } from './config/env';
import { logger } from './config/logger';
import { healthHandler } from './utils/health';
import { resolveTenantContext } from './middleware/tenant.middleware';
import { corsOriginCallback } from './utils/cors-origin.util';
import { sanitizeInput } from './middleware/sanitize-input.middleware';
import { maintenanceGuard } from './middleware/maintenance.middleware';
import { PlatformSettingsService } from './modules/super-admin/platform-settings/platform-settings.service';
import { accessContextMiddleware } from './modules/access-control/access-context';

const app = express();

/** Tokens in URLs (file links) must never reach the logs. */
const redactUrlToken = (url?: string) =>
    typeof url === 'string' ? url.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]') : url;

// Trust reverse proxy (Nginx / Hostinger / Vercel) for correct client IP detection in rate limiting
app.set('trust proxy', trustProxySetting);

// Security Middlewares
app.use(
    helmet({
        crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
);
app.use(hpp());

// Logging
// Request logs (stdout + Better Stack): one line per request with method, route,
// status, response time (ms), userId and companyId. Never headers, bodies or tokens.
const routeOf = (req: any): string =>
    req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : String(redactUrlToken(req.originalUrl || req.url) || '').split('?')[0];
app.use(pinoHttp({
    logger,
    // Uptime monitors hit /health every minute: not worth a log line each time.
    autoLogging: { ignore: (req: any) => req.url === '/health' || req.url === '/api/health' || req.method === 'OPTIONS' },
    customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    customSuccessMessage: (req: any, res) => `${req.method} ${routeOf(req)} ${res.statusCode}`,
    customErrorMessage: (req: any, res) => `${req.method} ${routeOf(req)} ${res.statusCode}`,
    customProps: (req: any) => ({
        route: routeOf(req),
        userId: req.user?.userId ? String(req.user.userId) : undefined,
        companyId: req.user?.companyId ? String(req.user.companyId) : undefined,
    }),
    serializers: {
        req: (req: any) => ({ method: req.method, url: String(redactUrlToken(req.url) || '').split('?')[0] }),
        res: (res: any) => ({ statusCode: res.statusCode }),
    },
}));

// CORS Configuration — shared with Socket.IO (see utils/cors-origin.util.ts)
const corsOptions: cors.CorsOptions = {
    origin: corsOriginCallback,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'idempotency-key',
        'X-Requested-With',
        'Accept',
        'Origin',
        'x-razorpay-signature',
        'x-tenant-slug',
        'x-workspace',
        'x-tenant-id',
        'Range',
        'range',
        // Sentry distributed tracing: links a slow click in the browser to this API call
        'sentry-trace',
        'baggage',
    ],
    exposedHeaders: [
        'Content-Range',
        'Accept-Ranges',
        'Content-Length',
        'Content-Type',
        'Content-Disposition',
        'X-Maintenance',
    ],
    optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));

// Blocked addresses (Super Admin → Settings) get nothing but the health check
app.use((req, res, next) => {
    if (req.path === '/health' || !PlatformSettingsService.ipBlocked(req.ip)) return next();
    res.status(403).json({ success: false, code: 'IP_BLOCKED', message: 'Access from your network is blocked.' });
});

// Maintenance mode: changes are paused, reading goes on
app.use(maintenanceGuard);

// Every error response gets a user-friendly message; raw system errors and
// stack traces never reach the client. Registered before the body parsers so
// their errors are covered, and before captureServerErrors so the Super Admin
// error log still records the original message.
app.use(friendlyErrorResponses);

// Body parsers`
app.use(
    express.json({
        verify: (req: any, _res, buf) => {
            req.rawBody = buf;
        },
    })
);
app.use(express.urlencoded({ extended: true }));

// Strip `$`-prefixed keys from bodies (MongoDB operator injection)
app.use(sanitizeInput);

// Rate Limiting (Enabled in Production)
if (env.NODE_ENV === 'production') {
    app.use(apiRateLimiter);
}

// Root health check endpoint
app.get('/health', healthHandler);

// Maintenance notice, also for the sign-in page
app.get(['/api/public/platform-status', '/api/v1/public/platform-status'], (_req, res) => {
    res.json({ success: true, message: 'Platform status', data: { maintenance: PlatformSettingsService.maintenance(), appName: env.APP_NAME || null, supportEmail: env.SUPPORT_EMAIL || null, graceDays: env.SUBSCRIPTION_GRACE_DAYS } });
});

// Mounted Routes
// Tenant resolution from the request host ({slug}.<platform>) runs before every
// route: unknown subdomains → 404, suspended companies → 403 (inert until
// TENANT_SUBDOMAINS_ENABLED=true).
// Record 5xx responses for Super Admin → System Health → Recent errors
app.use(captureServerErrors);
// One authorization context per request (PR 8J): lookups reused within the request while rule
// access-engine is on; nothing is kept between requests.
app.use(accessContextMiddleware);
app.use('/api', resolveTenantContext, routes);
// Older clients still call /public/api (same routes). Set PUBLIC_API_ALIAS=false
// once none do, so only /api has to be covered by proxy/WAF rules.
if (process.env.PUBLIC_API_ALIAS !== 'false') {
    app.use('/public/api', resolveTenantContext, routes);
}

// Error Handling
app.use(notFoundHandler);
app.use(errorHandler);

export { app };
export default app;
