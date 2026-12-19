/**
 * Sentry — error tracking + API performance.
 *
 * Must be imported FIRST in server.ts (before express, mongoose or any app
 * module) so Sentry can instrument them as they load. Keep this file free of
 * app imports.
 *
 * Off when SENTRY_DSN is empty: the app runs exactly as before.
 */
import dotenv from 'dotenv';
import * as Sentry from '@sentry/node';

dotenv.config();

const dsn = process.env.SENTRY_DSN?.trim();
const environment = process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development';
const isProduction = environment === 'production';
const isTest = process.env.NODE_ENV === 'test' || !!process.env.VITEST;

const sampleRate = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
};

/**
 * Errors that are the user's fault, not a bug: these never become Sentry issues.
 * (Kept in step with resolveError in middleware/error.middleware.ts, without importing it.)
 */
const isClientError = (error: any): boolean => {
    const status = Number(error?.statusCode || error?.status);
    if (status >= 400 && status < 500) return true;
    if (['CastError', 'ValidationError', 'JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError', 'MulterError', 'ZodError'].includes(error?.name)) return true;
    if (error?.code === 11000 || error?.code === 11001) return true;
    return error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large';
};

if (dsn && !isTest) {
    Sentry.init({
        dsn,
        environment,
        // SENTRY_RELEASE is set by the deploy (e.g. the git commit); npm start provides the package version.
        release: process.env.SENTRY_RELEASE || (process.env.npm_package_version ? `worksphere-backend@${process.env.npm_package_version}` : undefined),

        // Performance: every API request becomes a transaction with its MongoDB / Mongoose queries as spans.
        tracesSampleRate: sampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE, isProduction ? 0.2 : 1.0),

        // Never send request/response bodies, cookies, query strings, IPs or credential headers.
        // (User id/role/companyId are set by hand in utils/monitoring.ts.)
        dataCollection: {
            userInfo: false,
            cookies: false,
            httpBodies: [],
            urlQueryParams: false,
            httpHeaders: {
                request: { allow: ['content-type', 'content-length', 'user-agent', 'accept', 'origin', 'referer', 'x-tenant-slug', 'x-workspace'] },
                response: { allow: ['content-type', 'content-length'] },
            },
        },

        integrations: [
            // Captures errors passed to next(err) / thrown in routes — only real server faults (5xx).
            Sentry.expressIntegration({ shouldHandleError: (error: any) => !isClientError(error) }),
        ],

        ignoreErrors: [
            'ECONNRESET', // client closed the connection
            'Request aborted',
            'request aborted',
        ],

        beforeSend(event) {
            // Only id / role / companyId leave the server.
            if (event.user) {
                const { id, role, companyId } = event.user as any;
                event.user = { id, ...(role ? { role } : {}), ...(companyId ? { companyId } : {}) } as any;
            }
            if (event.request) {
                delete event.request.cookies;
                delete event.request.data;
                if (event.request.headers) {
                    for (const h of Object.keys(event.request.headers)) {
                        if (/authorization|cookie|token|signature|api[-_]?key/i.test(h)) delete event.request.headers[h];
                    }
                }
                if (typeof event.request.url === 'string') {
                    event.request.url = event.request.url.replace(/([?&](token|code|otp)=)[^&]*/gi, '$1[REDACTED]');
                }
                if (event.request.query_string) delete event.request.query_string;
            }
            return event;
        },

        // Uptime checks and CORS preflights would drown out real traffic in Performance.
        ignoreSpans: [/^(GET|HEAD) \/health\b/, /^OPTIONS /],
    });
}

export { Sentry };
