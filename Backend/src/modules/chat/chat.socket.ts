import { Server, Socket } from 'socket.io';
import { Types } from 'mongoose';
import { Message } from './message.model';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import { ChatService, markConversationRead } from './chat.service';
import { ConversationAccessService, socketMessage } from './conversation-access';
import { chatRoom, deliverMessage, emitToConversation, emitToPeople, isOrganizationChat, mayUseChat } from './chat-delivery';

export const registerChatHandlers = (io: Server, socket: Socket): void => {
    const user = socket.data.user;
    if (!user) return;

    const actor = { userId: String(user.userId), companyId: String(user.companyId ?? '') };
    // `user.role` is read again each time: the periodic re-check may change it.
    const access = () => mayUseChat({ ...actor, role: user.role });

    /** The conversation, when this user may use chat and open it now; the same checks as the REST API. */
    const openConversation = async (conversationId: unknown) => {
        if (typeof conversationId !== 'string' || !(await access()).allowed) return null;
        return ConversationAccessService.open(conversationId, actor).catch(() => null);
    };

    /** Organization chats (direct, groups, departments, teams, projects) arrive in the user's own room. */
    socket.on('chat_subscribe', async (callback?: (response: any) => void) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
            const chat = await access();
            if (chat.allowed) await socket.join(chatRoom(actor.companyId, actor.userId));
            reply({ success: chat.allowed, message: chat.message });
        } catch {
            reply({ success: false, message: 'Chat is not available right now' });
        }
    });

    /**
     * Join conversation room after strictly verifying company, project, and participant access.
     */
    socket.on('join_conversation', async (data: { conversationId: string }, callback?: (response: any) => void) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
            const chat = await access();
            if (!chat.allowed) return reply({ success: false, message: chat.message });
            const { conversation } = await ConversationAccessService.open(data?.conversationId, actor);
            await socket.join(isOrganizationChat(conversation) ? chatRoom(actor.companyId, actor.userId) : `conversation:${conversation._id}`);
            reply({ success: true, conversationId: String(conversation._id) });
        } catch (error: any) {
            reply({ success: false, message: socketMessage(error, 'Failed to join conversation') });
        }
    });

    socket.on('leave_conversation', (data: { conversationId: string }) => {
        if (typeof data?.conversationId === 'string' && Types.ObjectId.isValid(data.conversationId)) socket.leave(`conversation:${data.conversationId}`);
    });

    /**
     * Send real-time message (TEXT, IMAGE, DOCUMENT, AUDIO, VIDEO) with idempotency and optimistic reconciliation.
     */
    socket.on(
        'send_message',
        async (
            data: {
                conversationId: string;
                messageType: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'AUDIO' | 'VIDEO';
                clientMessageId?: string;
                text?: string;
                fileId?: string;
                replyToId?: string | null;
                forwarded?: boolean;
                audioMetadata?: {
                    duration?: number;
                    mimeType?: string;
                    fileSize?: number;
                    waveformData?: number[];
                };
                videoMetadata?: {
                    duration?: number;
                    width?: number;
                    height?: number;
                    thumbnailUrl?: string | null;
                    mimeType?: string;
                    fileSize?: number;
                    codec?: string | null;
                };
            },
            callback?: (response: any) => void
        ) => {
            try {
                const { conversationId, messageType, clientMessageId, text, fileId, replyToId, forwarded, audioMetadata, videoMetadata } = data;

                const chatAccess = await access();
                if (!chatAccess.allowed) {
                    if (callback) callback({ success: false, message: chatAccess.message || 'Chat is disabled for your organization' });
                    return;
                }

                if (!conversationId || !Types.ObjectId.isValid(conversationId)) {
                    if (callback) callback({ success: false, message: 'Invalid conversationId' });
                    return;
                }

                // Delegate to ChatService with idempotency checking
                const result = await ChatService.createMessage({
                    conversationId,
                    senderId: user.userId,
                    companyId: user.companyId,
                    messageType,
                    clientMessageId,
                    text,
                    fileId,
                    replyToId,
                    forwarded,
                    audioMetadata,
                    videoMetadata,
                });

                const populatedMessage = result.message;
                const otherUserId = result.otherUserId;

                // Broadcast to conversation room EXCLUDING sender socket (to prevent duplicate message rendering on sender UI)
                // Sender UI receives the server-confirmed message in the acknowledgment callback below
                if (!result.isDuplicate && isOrganizationChat(result.conversation)) {
                    await deliverMessage(io, result, actor.userId, socket);
                } else if (!result.isDuplicate) {
                    socket.to(`conversation:${conversationId}`).emit('new_message', {
                        message: populatedMessage,
                    });

                    // Emit to other devices of current user so sender's other tabs/devices sync
                    socket.to(`user:${user.userId}`).emit('new_message', {
                        message: populatedMessage,
                    });

                    // If other participant is not currently in conversation room, broadcast to their user room
                    if (otherUserId) {
                        socket.to(`user:${otherUserId}`).emit('new_message', {
                            message: populatedMessage,
                        });

                        // Calculate recipient unread count
                        const recipientLastRead = (result.otherParticipant as any)?.lastReadAt || new Date(0);
                        const unreadCount = await Message.countDocuments({
                            conversationId,
                            senderId: { $ne: new Types.ObjectId(otherUserId) },
                            createdAt: { $gt: recipientLastRead },
                            deletedAt: null,
                        });

                        io.to(`user:${otherUserId}`).emit('unread_count_update', {
                            conversationId,
                            unreadCount,
                        });

                        // Dispatch fire-and-forget notification to central Notification Service
                        const senderName = (populatedMessage.senderId as any)?.name || 'Someone';
                        const msgPreview = text
                            ? (text.length > 50 ? text.substring(0, 47) + '...' : text)
                            : `${messageType || 'File'} attachment`;

                        NotificationEventBus.getInstance().publish({
                            type: 'CHAT_MESSAGE',
                            companyId: user.companyId,
                            actorId: user.userId,
                            entityId: conversationId,
                            entityType: 'CONVERSATION',
                            conversationId,
                            recipientIds: otherUserId ? [otherUserId] : undefined,
                            metadata: {
                                actorName: senderName,
                                messagePreview: msgPreview,
                                conversationId,
                            },
                        });

                        // Emit real-time notification alert to recipient's personal room
                        io.to(`user:${otherUserId}`).emit('chat_notification', {
                            type: 'NEW_CHAT_MESSAGE',
                            title: (populatedMessage as any)?.senderId?.name || 'New Message',
                            message: populatedMessage.text || (populatedMessage.fileId ? `Sent an attachment (${populatedMessage.messageType})` : 'New message'),
                            conversationId,
                            projectId: result.conversation?.projectId,
                            sender: (populatedMessage as any)?.senderId,
                            unreadCount,
                            createdAt: populatedMessage.createdAt,
                        });
                    }
                }

                // Return acknowledgement with confirmed server message and original clientMessageId
                if (callback) {
                    callback({
                        success: true,
                        message: populatedMessage,
                        clientMessageId: populatedMessage.clientMessageId || clientMessageId,
                        isDuplicate: result.isDuplicate,
                    });
                }
            } catch (error: any) {
                console.error('[ChatSocket] Error in send_message:', error);
                if (callback) callback({ success: false, message: socketMessage(error, 'Failed to send message') });
            }
        }
    );

    /**
     * Typing indicators
     */
    const typing = (isTyping: boolean) => async (data: { conversationId: string }) => {
        try {
            const opened = await openConversation(data?.conversationId);
            if (!opened?.access.canPost) return;
            const conversationId = String(opened.conversation._id);
            const payload = { conversationId, userId: user.userId, isTyping };
            if (isOrganizationChat(opened.conversation)) await emitToConversation(io, opened.conversation, 'user_typing', payload, { except: socket, signal: true });
            else socket.to(`conversation:${conversationId}`).emit('user_typing', payload);
        } catch {}
    };
    socket.on('typing_start', typing(true));
    socket.on('typing_stop', typing(false));

    /**
     * Message delivered receipt
     */
    socket.on('message_delivered', async (data: { messageId: string; conversationId: string }) => {
        try {
            const { messageId, conversationId } = data || ({} as any);
            if (typeof messageId !== 'string' || !Types.ObjectId.isValid(messageId)) return;
            // Only people of a conversation in their own company may acknowledge it.
            const opened = await openConversation(conversationId);
            if (!opened) return;

            const message = await Message.findOne({ _id: messageId, conversationId });
            if (message && !message.deliveredAt && String(message.senderId) !== String(user.userId)) {
                message.deliveredAt = new Date();
                await message.save();

                const payload = { messageId, conversationId, deliveredAt: message.deliveredAt };
                if (isOrganizationChat(opened.conversation)) emitToPeople(io, actor.companyId, [String(message.senderId)], 'message_delivered', payload);
                else io.to(`conversation:${conversationId}`).emit('message_delivered', payload);
            }
        } catch (error) {
            console.error('[ChatSocket] Error in message_delivered:', error);
        }
    });

    /**
     * Message read receipt
     */
    socket.on('message_read', async (data: { conversationId: string }) => {
        try {
            const opened = await openConversation(data?.conversationId);
            if (!opened) return;
            const conversationId = String(opened.conversation._id);
            const now = new Date();
            await markConversationRead(opened.conversation, actor.userId, now);

            const payload = { conversationId, readBy: user.userId, readAt: now, conversationType: opened.access.type };
            const unread = { conversationId, unreadCount: 0 };
            if (isOrganizationChat(opened.conversation)) {
                await emitToConversation(io, opened.conversation, 'message_read', payload, { signal: true });
                emitToPeople(io, actor.companyId, [actor.userId], 'unread_count_update', unread);
            } else {
                io.to(`conversation:${conversationId}`).emit('message_read', payload);
                // Reset unread count for reader
                io.to(`user:${user.userId}`).emit('unread_count_update', unread);
            }
        } catch (error) {
            console.error('[ChatSocket] Error in message_read:', error);
        }
    });

    /**
     * Reconnection sync: client requests messages missed since a given timestamp
     */
    socket.on('sync_messages', async (data: { conversationId: string; since: string }, callback?: (res: any) => void) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
            const { conversationId, since } = data || ({} as any);
            // Strings only: an object here would be read by MongoDB as a query
            // operator (e.g. {"$ne":null}) and match every conversation.
            if (typeof conversationId !== 'string' || !Types.ObjectId.isValid(conversationId) || typeof since !== 'string') {
                return reply({ success: false, message: 'Missing parameters' });
            }
            const sinceDate = new Date(since);
            if (Number.isNaN(sinceDate.getTime())) return reply({ success: false, message: 'Invalid date' });

            const opened = await openConversation(conversationId);
            if (!opened) return reply({ success: false, message: 'Unauthorized' });
            const messages = await ChatService.messagesSince(opened.conversation, opened.access, sinceDate, actor.userId);
            reply({ success: true, messages });
        } catch (error: any) {
            reply({ success: false, message: socketMessage(error, 'Failed to load messages') });
        }
    });
};
