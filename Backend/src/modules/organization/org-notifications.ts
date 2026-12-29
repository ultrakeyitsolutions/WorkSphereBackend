/**
 * Notifications and realtime notices of ORG 8 (delegations) and ORG 9 (approvals), through the
 * existing NotificationEventBus (in-app, push and email preferences apply as for every type).
 *
 *   - Only while the owning rule is ENFORCED for the company: off and shadow never notify.
 *   - Only explicit recipients (eligible people the caller resolved); the actor is never told about
 *     their own action (excludeActor).
 *   - `eventId` is the idempotency key: NotificationService skips a recipient who already has a
 *     notification with it, so a retried job or request never notifies twice.
 *   - ORG_NOTIFICATIONS_DISABLED=true switches every one of them off (development, staging).
 */
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { getRuleMode } from '../access-control/access-rules';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import type { NotificationType } from '../notifications/notification.types';

export type OrgNotificationRule = 'organization-delegation' | 'organization-approvals';

export interface OrgNotification {
    type: NotificationType;
    companyId: string;
    recipientUserIds: Array<string | null | undefined>;
    actorId?: string | null;
    entityId: string;
    entityType: 'ORG_DELEGATION' | 'ORG_APPROVAL_REQUEST';
    eventId: string;
    metadata?: Record<string, unknown>;
    actionUrl?: string;
}

export function orgNotificationsEnabled(rule: OrgNotificationRule, companyId: string): boolean {
    if (process.env.ORG_NOTIFICATIONS_DISABLED === 'true') return false;
    if (process.env.NODE_ENV === 'test' && process.env.ORG_NOTIFICATIONS_IN_TESTS !== 'true') return false;
    return getRuleMode(rule, companyId) === 'enforce';
}

/** Publishes one notification event (fire-and-forget). Returns whether it was published. */
export function publishOrgNotification(rule: OrgNotificationRule, n: OrgNotification): boolean {
    if (!orgNotificationsEnabled(rule, n.companyId)) return false;
    const actor = n.actorId ? String(n.actorId) : null;
    const recipients = [...new Set(n.recipientUserIds.filter((id): id is string => !!id && Types.ObjectId.isValid(String(id))).map(String))].filter((id) => id !== actor);
    if (!recipients.length) return false;
    try {
        NotificationEventBus.getInstance().publish({
            type: n.type,
            companyId: n.companyId,
            actorId: actor ?? undefined,
            recipientIds: recipients,
            entityId: n.entityId,
            entityType: n.entityType,
            eventId: n.eventId,
            actionUrl: n.actionUrl,
            metadata: { ...(n.metadata ?? {}), excludeActor: true },
        });
        return true;
    } catch (error: any) {
        logger.warn({ errorName: error?.name, type: n.type }, '[OrgNotifications] not published');
        return false;
    }
}

/** Tells open screens of the people involved to re-read (no company-wide refresh). */
export function emitOrgEvent(event: 'company:delegations_updated' | 'company:approvals_updated', companyId: string, userIds: Array<string | null | undefined>, payload: Record<string, unknown>): void {
    const targets = [...new Set(userIds.filter((id): id is string => !!id && Types.ObjectId.isValid(String(id))).map(String))].slice(0, 500);
    if (!targets.length) return;
    import('../../sockets/socket-server.js')
        .then(({ getSocketServer }) => {
            const io = getSocketServer();
            if (!io) return;
            io.to(targets.map((id) => `user:${id}`)).emit(event, { companyId, at: new Date().toISOString(), ...payload });
        })
        .catch((error) => logger.warn({ err: error }, '[OrgNotifications] realtime notice not sent'));
}
