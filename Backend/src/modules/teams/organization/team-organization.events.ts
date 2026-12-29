/**
 * Real-time notice after an organization team change (ORG 4K): `company:teams_updated` to the
 * company's room, sent after the transaction committed. Ids and the action only (no names or
 * people); open screens re-read with their own authorization. Losing it is harmless.
 */
import { logger } from '../../../config/logger';
import { invalidateOrganizationAnalytics } from '../../organization/analytics/org-analytics.cache';

export const TEAMS_UPDATED_EVENT = 'company:teams_updated' as const;

/**
 * @param payload.affectedIds user ids whose relationships changed
 * @param payload.targeted ORG 6I: true when `affectedIds` names everyone whose organization access
 *        can change (people changes, transfers): only they refresh their permissions. Otherwise
 *        (status, structure) the whole company refreshes, as before.
 */
export function emitTeamsUpdated(companyId: string, payload: { teamId: string; action: string; affectedIds?: string[]; targeted?: boolean }): void {
    invalidateOrganizationAnalytics(companyId); // ORG 12C
    import('../../../sockets/socket-server.js')
        .then(({ getSocketServer }) => {
            getSocketServer()?.to(`company:${companyId}`).emit(TEAMS_UPDATED_EVENT, {
                teamId: payload.teamId, action: payload.action, affectedCount: payload.affectedIds?.length ?? 0, at: new Date().toISOString(),
            });
        })
        .catch((error) => logger.warn({ err: error }, '[Teams] realtime notice not sent'));
    // ORG 5: team status, positions and people feed organization permission policies.
    // ORG 6I: a targeted change that names nobody (a new empty team) changes nobody's access.
    if (payload.targeted && !payload.affectedIds?.length) return;
    import('../../organization/permissions/org-permission-engine.js')
        .then(({ notifyOrganizationAccessChanged }) => notifyOrganizationAccessChanged(companyId, `TEAM_${payload.action}`, payload.targeted ? payload.affectedIds ?? [] : null))
        .catch(() => undefined);
}
