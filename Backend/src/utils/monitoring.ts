/**
 * Small, safe wrappers around Sentry for app code.
 * Every function is a no-op when Sentry is not configured (no SENTRY_DSN), and
 * none of them can throw into a request.
 */
import * as Sentry from '@sentry/node';

/** Tag this request's Sentry data with the signed-in user: id, role and company only. */
export const setMonitoringUser = (user: { userId?: any; role?: any; companyId?: any } | undefined | null): void => {
    try {
        if (!user?.userId || !Sentry.isInitialized()) return;
        const role = typeof user.role === 'string' ? user.role : user.role?.name;
        const companyId = user.companyId ? String(user.companyId) : undefined;
        Sentry.setUser({ id: String(user.userId), ...(role ? { role } : {}), ...(companyId ? { companyId } : {}) } as any);
        if (companyId) Sentry.setTag('companyId', companyId);
        if (role) Sentry.setTag('role', role);
    } catch {
        /* monitoring must never break a request */
    }
};

/**
 * Report a 5xx response that a controller produced itself (caught the error and
 * called res.status(500)), which Sentry's Express integration cannot see.
 */
export const reportServerErrorResponse = (
    req: { method?: string; route?: { path?: string }; baseUrl?: string; originalUrl?: string },
    status: number,
    message: string
): void => {
    try {
        if (!Sentry.isInitialized()) return;
        const route = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : String(req.originalUrl || '').split('?')[0];
        Sentry.withScope((scope) => {
            scope.setTag('handled_by', 'controller');
            scope.setTag('status_code', String(status));
            scope.setTag('route', route);
            // Group by route, not by message text (which often contains ids).
            scope.setFingerprint(['server-error-response', req.method || '', route]);
            Sentry.captureException(new Error(message || `HTTP ${status}`));
        });
    } catch {
        /* ignore */
    }
};
