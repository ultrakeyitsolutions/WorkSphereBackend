import { Types } from 'mongoose';
import { NotificationRepository } from './notification.repository';
import { NOTIFICATION_TYPES, NotificationType } from './notification.types';
import { INotificationPreference, NotificationPreference } from './notification-preference.model';
import { AuditLogService } from '../audit-logs/audit-log.service';

// ─── Notification Preference Service ────────────────────────────────────────
// Manages Company Admin configurations for notification types.
//
// Delivery rule: every notification type starts ON. A Company Admin can turn a
// type OFF, and then it isn't sent at all. A type that is on goes to the channels
// the company picked for it: in-app (bell + inbox), push (phone + desktop pop-up)
// and email. In-app and push are on unless turned off; email is off unless turned on.
// A type whose channels are all off is not sent.

type StoredChannels = { inApp?: boolean; push?: boolean; email?: boolean } | null | undefined;

/** The channels a notification is actually sent on, given what is stored. */
function deliveryChannels(c?: StoredChannels) {
    return { inApp: c?.inApp !== false, push: c?.push !== false, email: c?.email === true };
}

const anyChannel = (c: { inApp: boolean; push: boolean; email: boolean }) => c.inApp || c.push || c.email;

export class NotificationPreferenceService {
    /**
     * Synchronizes company preferences with the central NOTIFICATION_TYPES registry.
     * Missing notification types will have default preference documents created automatically.
     */
    public async syncCompanyPreferences(companyId: string | Types.ObjectId): Promise<void> {
        const existingPrefs = await NotificationRepository.getCompanyPreferences(companyId);
        const existingMap = new Map<string, INotificationPreference>(
            existingPrefs.map((p: INotificationPreference) => [p.notificationType, p])
        );

        const newPreferences: Array<Partial<INotificationPreference>> = [];

        for (const [typeKey, typeDef] of Object.entries(NOTIFICATION_TYPES)) {
            if (!existingMap.has(typeKey)) {
                newPreferences.push({
                    companyId: new Types.ObjectId(companyId),
                    notificationType: typeKey as NotificationType,
                    enabled: true,
                    channels: deliveryChannels({ email: typeDef.defaultChannels?.email }),
                    style: (typeDef.defaultStyle || 'INFO') as any,
                    template: {
                        title: typeDef.defaultTitle,
                        message: typeDef.defaultMessage,
                    },
                });
            }
        }

        if (newPreferences.length > 0) {
            await NotificationRepository.bulkUpsertPreferences(companyId, newPreferences);
        }
    }

    /**
     * Gets all notification preferences for a company grouped by category.
     */
    public async getCompanyPreferences(companyId: string | Types.ObjectId) {
        // First sync missing preferences
        await this.syncCompanyPreferences(companyId);

        const prefs = await NotificationRepository.getCompanyPreferences(companyId);

        // Group by category
        const categorized: Record<string, any[]> = {};

        for (const pref of prefs) {
            const registryDef = NOTIFICATION_TYPES[pref.notificationType as NotificationType];
            const category = registryDef ? registryDef.category : 'SYSTEM';

            if (!categorized[category]) {
                categorized[category] = [];
            }

            categorized[category].push({
                type: pref.notificationType,
                name: registryDef?.name || pref.notificationType,
                description: registryDef?.description || '',
                enabled: pref.enabled !== false,
                channels: deliveryChannels(pref.channels),
                style: pref.style || registryDef?.defaultStyle,
                template: {
                    title: pref.template?.title || registryDef?.defaultTitle,
                    message: pref.template?.message || registryDef?.defaultMessage,
                },
                allowedVariables: registryDef?.allowedVariables || [],
                // What "Reset to default" restores
                defaults: {
                    title: registryDef?.defaultTitle || '',
                    message: registryDef?.defaultMessage || '',
                    style: registryDef?.defaultStyle || 'INFO',
                    email: registryDef?.defaultChannels?.email === true,
                },
            });
        }

        return categorized;
    }

    /**
     * Updates a company's preference for a given notification type.
     */
    public async updatePreference(
        companyId: string | Types.ObjectId,
        notificationType: NotificationType,
        updates: {
            enabled?: boolean;
            channels?: { inApp?: boolean; push?: boolean; email?: boolean };
            style?: string;
            template?: { title?: string; message?: string };
        },
        adminUserId?: string
    ): Promise<INotificationPreference> {
        // Validate type exists in registry
        if (!NOTIFICATION_TYPES[notificationType]) {
            throw new Error(`Invalid notification type: ${notificationType}`);
        }

        // On/off, each channel and the text can change. Channels not sent keep their stored value.
        const existing = await NotificationRepository.getPreference(companyId, notificationType);
        const stored = deliveryChannels(existing?.channels);
        const pick = (k: 'inApp' | 'push' | 'email') => (typeof updates.channels?.[k] === 'boolean' ? updates.channels[k]! : stored[k]);
        const safeUpdates = {
            ...updates,
            enabled: updates.enabled ?? existing?.enabled ?? true,
            channels: { inApp: pick('inApp'), push: pick('push'), email: pick('email') },
        };

        const updatedPref = await NotificationRepository.upsertPreference(companyId, notificationType, safeUpdates);

        // Optional Audit Logging
        if (adminUserId) {
            try {
                await AuditLogService.log({
                    companyId: new Types.ObjectId(companyId),
                    userId: new Types.ObjectId(adminUserId),
                    action: 'NOTIFICATION_PREFERENCE_UPDATED',
                    module: 'NOTIFICATIONS',
                    details: `Updated notification preference for ${notificationType}`,
                    metadata: { notificationType, updates },
                } as any);
            } catch {
                // Ignore audit log error if not strictly required
            }
        }

        return updatedPref;
    }

    /**
     * Turns several notification types on/off, and/or any of their channels, at once
     * (e.g. a whole category, or every type).
     */
    public async setForTypes(
        companyId: string | Types.ObjectId,
        types: string[],
        change: { enabled?: boolean; inApp?: boolean; push?: boolean; email?: boolean },
        adminUserId?: string
    ): Promise<number> {
        const valid = [...new Set(types)].filter((t) => NOTIFICATION_TYPES[t as NotificationType]);
        if (valid.length === 0) throw new Error('No valid notification types given');

        // Make sure every type has a stored record first.
        await this.syncCompanyPreferences(companyId);
        const result = await NotificationPreference.updateMany(
            { companyId: new Types.ObjectId(companyId), notificationType: { $in: valid } },
            {
                $set: {
                    ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
                    ...(change.inApp !== undefined ? { 'channels.inApp': change.inApp } : {}),
                    ...(change.push !== undefined ? { 'channels.push': change.push } : {}),
                    ...(change.email !== undefined ? { 'channels.email': change.email } : {}),
                },
            }
        );

        if (adminUserId) {
            try {
                await AuditLogService.log({
                    companyId: new Types.ObjectId(companyId),
                    userId: new Types.ObjectId(adminUserId),
                    action: 'NOTIFICATION_PREFERENCE_UPDATED',
                    module: 'NOTIFICATIONS',
                    details: `Changed ${valid.length} notification type(s)`,
                    metadata: { types: valid, ...change },
                } as any);
            } catch {
                // Audit logging is best-effort.
            }
        }

        return result.modifiedCount;
    }

    /**
     * Retrieves the active preference for a notification type in a company.
     * Returns default settings if no custom preference exists.
     */
    public async getEffectivePreference(
        companyId: string | Types.ObjectId,
        type: NotificationType
    ): Promise<{
        enabled: boolean;
        channels: { inApp: boolean; push: boolean; email: boolean };
        titleTemplate: string;
        messageTemplate: string;
        style: string;
    }> {
        const typeDef = NOTIFICATION_TYPES[type];
        const pref = await NotificationRepository.getPreference(companyId, type);

        if (!pref) {
            return {
                enabled: true,
                channels: deliveryChannels({ email: typeDef?.defaultChannels?.email }),
                titleTemplate: typeDef ? typeDef.defaultTitle : '',
                messageTemplate: typeDef ? typeDef.defaultMessage : '',
                style: typeDef ? typeDef.defaultStyle : 'INFO',
            };
        }

        return {
            enabled: pref.enabled !== false && anyChannel(deliveryChannels(pref.channels)),
            channels: deliveryChannels(pref.channels),
            titleTemplate: pref.template?.title || typeDef?.defaultTitle || '',
            messageTemplate: pref.template?.message || typeDef?.defaultMessage || '',
            style: pref.style || typeDef?.defaultStyle || 'INFO',
        };
    }
}
