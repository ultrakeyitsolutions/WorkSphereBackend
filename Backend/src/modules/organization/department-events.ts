/**
 * Real-time notice after a department change (ORG 2G): `company:departments_updated` to the
 * company's room, sent only after the transaction committed. It carries ids and the action,
 * never names or people, and only tells open screens to ask again (each screen re-reads with
 * its own authorization). Losing it is harmless: screens also refresh on focus and staleness.
 */
import { logger } from '../../config/logger';
import { invalidateOrganizationAnalytics } from './analytics/org-analytics.cache';

export const DEPARTMENTS_UPDATED_EVENT = 'company:departments_updated' as const;

export function emitDepartmentsUpdated(companyId: string, payload: { departmentId: string; action: string; affectedIds?: string[]; affectedUserIds?: string[] }): void {
    invalidateOrganizationAnalytics(companyId); // ORG 12C
    // Loaded lazily: the socket server imports much of the app (no import cycle from here).
    import('../../sockets/socket-server.js')
        .then(({ getSocketServer }) => {
            getSocketServer()?.to(`company:${companyId}`).emit(DEPARTMENTS_UPDATED_EVENT, {
                departmentId: payload.departmentId, action: payload.action, affectedIds: payload.affectedIds ?? [], at: new Date().toISOString(),
            });
        })
        .catch((error) => logger.warn({ err: error }, '[Departments] realtime notice not sent'));
    // ORG 5: department status, structure and leadership feed organization permission policies.
    // ORG 6I: TEAM_CHANGED always comes with a team notice that already tells the affected people.
    if (payload.action === 'TEAM_CHANGED') return;
    import('./permissions/org-permission-engine.js')
        // ORG 7J: membership changes name the people affected: only they refresh (no company-wide refresh).
        .then(({ notifyOrganizationAccessChanged }) => notifyOrganizationAccessChanged(companyId, `DEPARTMENT_${payload.action}`, payload.affectedUserIds ?? null))
        .catch(() => undefined);
}
