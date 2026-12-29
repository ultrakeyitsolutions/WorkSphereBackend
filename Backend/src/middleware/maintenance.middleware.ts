import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { PlatformSettingsService } from '../modules/super-admin/platform-settings/platform-settings.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Still accepted while changes are paused: signing in and out, and payments that were already made. */
const ALWAYS_ALLOWED = [
    /\/auth\/(login|refresh|refresh-token|logout|logout-all|mfa\/verify|mfa\/recovery)\/?$/i,
    /\/auth\/sso\/(start|exchange|saml\/callback)\/?$/i,
    /\/impersonation\/stop\/?$/i,
    /\/payments\/webhooks\//i,
    /\/payments\/attempts\/[^/]+\/(verify|reconcile)\/?$/i,
];

function isSuperAdmin(req: Request): boolean {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return false;
    // Read without checking it: `authenticate` does that and answers 401 for an expired token, which
    // makes the app renew the sign-in. Refusing here instead would show the owner the notice.
    return (jwt.decode(header.slice(7).trim()) as { role?: string } | null)?.role === 'SUPER_ADMIN';
}

/**
 * Maintenance mode: everything can be read, nothing can be changed, except by super admins.
 * The X-Maintenance header tells open pages to show (or drop) the notice without polling.
 * Registered before the error logging, so paused requests do not count as server errors.
 */
export function maintenanceGuard(req: Request, res: Response, next: NextFunction) {
    const { enabled, message, until } = PlatformSettingsService.maintenance();
    if (!enabled) return next();
    res.setHeader('X-Maintenance', '1');
    const path = req.path;
    if (SAFE_METHODS.has(req.method) || ALWAYS_ALLOWED.some((r) => r.test(path)) || isSuperAdmin(req)) return next();
    return res.status(503).json({ success: false, code: 'MAINTENANCE_MODE', message, data: { until } });
}
