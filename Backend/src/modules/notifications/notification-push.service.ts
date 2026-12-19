import { Types } from 'mongoose';
import { DeviceToken } from './device-token.model';
import { INotification } from './notification.model';
import { User } from '../users/user.model';
import { buildPushCopy } from './notification-push.copy';

/** Button sets the app registers (see the app's notificationActions.ts). */
function categoryIdFor(n: Partial<INotification>): string {
    const t = String(n.type || '');
    if (t === 'CHAT_MESSAGE' || t === 'MESSAGE_RECEIVED' || t === 'CHAT_MENTION' || t === 'MENTION_RECEIVED') return 'chat_message';
    return 'general';
}

/** The person behind the notification: their name and a public https photo, if any. */
async function loadActor(n: Partial<INotification>, recipientId: string): Promise<{ name: string | null; photo: string | null }> {
    const actorId = n.actorId?.toString();
    if (!actorId || !Types.ObjectId.isValid(actorId)) return { name: null, photo: null };
    try {
        const u: any = await User.findById(actorId).select('name avatar').lean();
        const avatar = typeof u?.avatar === 'string' ? u.avatar.trim() : '';
        return {
            name: u?.name || null,
            // Your own actions don't show your own face; only public https images can be fetched by the phone.
            photo: actorId !== recipientId && /^https:\/\//i.test(avatar) ? avatar : null,
        };
    } catch {
        return { name: null, photo: null };
    }
}

export class PushNotificationService {
    /**
     * Registers or updates a device push token for a user.
     */
    public static async registerPushToken(
        userId: string,
        companyId: string,
        pushToken: string,
        platform: 'ios' | 'android' | 'web' = 'android',
        deviceId?: string
    ): Promise<void> {
        if (!userId || !pushToken || !Types.ObjectId.isValid(userId)) return;

        await DeviceToken.findOneAndUpdate(
            { userId: new Types.ObjectId(userId), pushToken },
            {
                $set: {
                    userId: new Types.ObjectId(userId),
                    companyId: new Types.ObjectId(companyId),
                    pushToken,
                    platform,
                    deviceId: deviceId || null,
                    updatedAt: new Date(),
                },
            },
            { upsert: true, returnDocument: 'after' }
        );
    }

    /**
     * Removes a device push token on user logout.
     */
    public static async removePushToken(userId: string, pushToken: string): Promise<void> {
        if (!userId || !pushToken || !Types.ObjectId.isValid(userId)) return;

        await DeviceToken.deleteOne({
            userId: new Types.ObjectId(userId),
            pushToken,
        });
    }

    /**
     * Sends native push notification to all active devices of a recipient.
     */
    public static async sendPushNotification(
        recipientId: string,
        notification: Partial<INotification>
    ): Promise<void> {
        try {
            if (!Types.ObjectId.isValid(recipientId)) return;

            const tokens = await DeviceToken.find({
                userId: new Types.ObjectId(recipientId),
            }).lean();

            if (!tokens || tokens.length === 0) return;

            const expoPushTokens = tokens
                .map((t) => t.pushToken)
                .filter((token) => token && (token.startsWith('ExponentPushToken') || token.startsWith('ExpoPushToken')));

            if (expoPushTokens.length === 0) {
                console.log(`[PushNotificationService] No valid Expo push tokens found for recipient: ${recipientId}`);
                return;
            }

            const actor = await loadActor(notification, recipientId);
            const copy = buildPushCopy(notification, actor.name);

            const messages = expoPushTokens.map((token) => ({
                to: token,
                sound: 'default',
                title: copy.title,
                body: copy.body,
                priority: 'high',
                categoryId: categoryIdFor(notification),
                // Android shows this as the round picture on the notification.
                ...(actor.photo ? { richContent: { image: actor.photo } } : {}),
                data: {
                    id: notification._id?.toString(),
                    type: notification.type,
                    category: notification.category,
                    entityId: notification.entityId?.toString(),
                    entityType: notification.entityType,
                    projectId: notification.projectId?.toString(),
                    taskId: notification.taskId?.toString(),
                    meetingId: notification.meetingId?.toString(),
                    conversationId: notification.conversationId?.toString(),
                    actionUrl: notification.actionUrl,
                },
                channelId: 'worksphere-notifications-v2',
            }));

            // Chunk in groups of 100 per Expo API specification
            const chunks: typeof messages[] = [];
            for (let i = 0; i < messages.length; i += 100) {
                chunks.push(messages.slice(i, i + 100));
            }

            for (const chunk of chunks) {
                try {
                    const headers: Record<string, string> = {
                        'Accept': 'application/json',
                        'Accept-encoding': 'gzip, deflate',
                        'Content-Type': 'application/json',
                    };

                    if (process.env.EXPO_ACCESS_TOKEN) {
                        headers['Authorization'] = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
                    }

                    const response = await fetch('https://exp.host/--/api/v2/push/send', {
                        method: 'POST',
                        headers,
                        body: JSON.stringify(chunk),
                    });
                    const resJson = await response.json();
                    console.log(`[PushNotificationService] Expo push response for recipient ${recipientId}:`, JSON.stringify(resJson));
                } catch (pushErr) {
                    console.error('[PushNotificationService] Failed to send push chunk to Expo:', pushErr);
                }
            }
        } catch (err) {
            console.error('[PushNotificationService] Error sending push notification:', err);
        }
    }
}
