import { Types } from 'mongoose';
import { Conversation } from './conversation.model';
import { ConversationParticipant } from './participant.model';
import { Message } from './message.model';
import { FileModel } from '../files/file.model';
import { Project, ProjectTeamMember, ProjectInCharge } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { User } from '../users/user.model';
import { PresenceService } from '../../sockets/presence.service';
import { StorageConfigurationService } from '../super-admin/storage/storage-config.service';

/** Populate everything a message bubble needs: sender, file, quoted reply and reactors. */
function populateMessage<T>(query: T): T {
    return (query as any)
        .populate('senderId', 'name email avatar')
        .populate('fileId')
        .populate({
            path: 'replyTo',
            select: 'text messageType senderId fileId deletedAt',
            populate: [
                { path: 'senderId', select: 'name' },
                { path: 'fileId', select: 'originalName fileCategory mimeType' },
            ],
        })
        .populate('reactions.userId', 'name avatar');
}

export class ChatService {
    /**
     * Check if a user is an active participant in a conversation.
     */
    static async isParticipant(conversationId: string, userId: string): Promise<boolean> {
        if (!Types.ObjectId.isValid(conversationId) || !Types.ObjectId.isValid(userId)) {
            return false;
        }
        const exists = await ConversationParticipant.exists({
            conversationId: new Types.ObjectId(conversationId),
            userId: new Types.ObjectId(userId),
        });
        return !!exists;
    }

    /**
     * Retrieve members of a project with company isolation and access verification.
     */
    static async getProjectMembers(projectId: string, companyId: string, currentUserId: string) {
        if (!Types.ObjectId.isValid(projectId)) {
            throw new Error('INVALID_PROJECT_ID');
        }

        const project = await Project.findOne({
            _id: projectId,
            companyId,
            deletedAt: null,
            isArchived: false,
        }).lean();

        if (!project) {
            throw new Error('PROJECT_NOT_FOUND');
        }

        // Verify current user has access to this project
        const canAccess = await ProjectService.canAccessProject(companyId, currentUserId, projectId);
        if (!canAccess) {
            throw new Error('FORBIDDEN_PROJECT_ACCESS');
        }

        const [teamMembers, inCharges] = await Promise.all([
            ProjectTeamMember.find({ projectId }).populate('userId', 'name email avatar status isActive').lean(),
            ProjectInCharge.find({ projectId }).populate('userId', 'name email avatar status isActive').lean(),
        ]);

        const members: any[] = [];
        const seen = new Set<string>();

        const push = (user: any, role: string) => {
            if (!user || !user._id) return;
            const uid = user._id.toString();
            if (seen.has(uid)) return;
            seen.add(uid);
            members.push({
                _id: uid,
                id: uid,
                name: user.name || '',
                email: user.email || '',
                avatar: user.avatar || null,
                role,
                isActive: user.isActive ?? true,
                onlineStatus: PresenceService.isUserOnline(uid) ? 'ONLINE' : 'OFFLINE',
            });
        };

        for (const ic of inCharges) push((ic as any).userId, 'Manager');
        for (const tm of teamMembers) push((tm as any).userId, 'Member');

        // Include project creator if not already seen
        if (project.createdById) {
            const creatorUser = await User.findById(project.createdById).select('name email avatar status isActive').lean();
            if (creatorUser) push(creatorUser, 'Owner');
        }

        return members;
    }

    /**
     * Create or retrieve an existing private conversation between two users in a project.
     */
    static async getOrCreateConversation(
        projectId: string,
        participantId: string,
        authUser: { userId: string; companyId: string; role: string }
    ) {
        if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(participantId)) {
            throw new Error('INVALID_INPUT_IDS');
        }

        if (authUser.userId === participantId) {
            throw new Error('CANNOT_CHAT_WITH_SELF');
        }

        // 1. Verify project exists in user's company
        const project = await Project.findOne({
            _id: projectId,
            companyId: authUser.companyId,
            deletedAt: null,
            isArchived: false,
        });
        if (!project) {
            throw new Error('PROJECT_NOT_FOUND');
        }

        // 2. Verify authenticated user has access to project
        const authUserCanAccess = await ProjectService.canAccessProject(
            authUser.companyId,
            authUser.userId,
            projectId
        );
        if (!authUserCanAccess) {
            throw new Error('FORBIDDEN_PROJECT_ACCESS');
        }

        // 3. Verify participant belongs to the same company and is active
        const targetUser = await User.findOne({
            _id: participantId,
            companyId: authUser.companyId,
            isActive: true,
        });
        if (!targetUser) {
            throw new Error('PARTICIPANT_NOT_FOUND');
        }

        // 4. Verify participant has access to the project
        const participantCanAccess = await ProjectService.canAccessProject(
            authUser.companyId,
            participantId,
            projectId
        );
        if (!participantCanAccess) {
            throw new Error('PARTICIPANT_NO_PROJECT_ACCESS');
        }

        // 5. Check for existing private conversation
        const existingConversations = await Conversation.find({
            companyId: authUser.companyId,
            projectId,
            type: 'PRIVATE',
        }).select('_id').lean();

        if (existingConversations.length > 0) {
            const convoIds = existingConversations.map((c) => c._id);

            const userAParticipants = await ConversationParticipant.find({
                conversationId: { $in: convoIds },
                userId: authUser.userId,
            }).select('conversationId').lean();

            const userAConvoIds = userAParticipants.map((p) => p.conversationId);

            const shared = await ConversationParticipant.findOne({
                conversationId: { $in: userAConvoIds },
                userId: participantId,
            }).lean();

            if (shared) {
                return this.formatConversation(shared.conversationId.toString(), authUser.userId);
            }
        }

        // 6. Create new private conversation
        const conversation = await Conversation.create({
            companyId: new Types.ObjectId(authUser.companyId),
            projectId: new Types.ObjectId(projectId),
            type: 'PRIVATE',
            lastMessageAt: new Date(),
        });

        // Add both participants
        await ConversationParticipant.create([
            {
                conversationId: conversation._id,
                userId: new Types.ObjectId(authUser.userId),
                joinedAt: new Date(),
                lastReadAt: new Date(),
            },
            {
                conversationId: conversation._id,
                userId: new Types.ObjectId(participantId),
                joinedAt: new Date(),
                lastReadAt: new Date(),
            },
        ]);

        return this.formatConversation(conversation._id.toString(), authUser.userId);
    }

    /**
     * Get all conversations for an authenticated user with other participant info, unread count & presence.
     */
    static async getUserConversations(
        authUser: { userId: string; companyId: string },
        projectId?: string
    ) {
        const participantRecords = await ConversationParticipant.find({
            userId: authUser.userId,
        }).select('conversationId lastReadAt').lean();

        if (participantRecords.length === 0) {
            return [];
        }

        const convoMap = new Map<string, Date>();
        participantRecords.forEach((p) => {
            convoMap.set(p.conversationId.toString(), p.lastReadAt);
        });

        const query: any = {
            _id: { $in: Array.from(convoMap.keys()).map((id) => new Types.ObjectId(id)) },
            companyId: authUser.companyId,
        };
        if (projectId && Types.ObjectId.isValid(projectId)) {
            query.projectId = new Types.ObjectId(projectId);
        }

        const conversations = await Conversation.find(query)
            .populate('projectId', 'name status type')
            .populate({
                path: 'lastMessage',
                populate: { path: 'fileId' },
            })
            .sort({ lastMessageAt: -1 })
            .lean();

        if (conversations.length === 0) {
            return [];
        }

        // Batched lookups (previously 3 queries per conversation, fired all at once):
        //  1. the other participant of every conversation, in one query
        //  2. unread counts for every conversation, in one aggregation
        const me = new Types.ObjectId(authUser.userId);
        const convIds = conversations.map((c) => c._id);

        const [otherParticipantDocs, unreadRows] = await Promise.all([
            ConversationParticipant.find({
                conversationId: { $in: convIds },
                userId: { $ne: me },
            })
                .populate('userId', 'name email avatar status isActive')
                .lean(),
            Message.aggregate([
                {
                    $match: {
                        $or: conversations.map((conv) => ({
                            conversationId: conv._id,
                            createdAt: { $gt: convoMap.get(conv._id.toString()) || new Date(0) },
                        })),
                        senderId: { $ne: me },
                        deletedAt: null,
                    },
                },
                { $group: { _id: '$conversationId', count: { $sum: 1 } } },
            ]),
        ]);

        // First "other" participant per conversation (same as the previous findOne).
        const otherByConversation = new Map<string, any>();
        for (const p of otherParticipantDocs as any[]) {
            const key = String(p.conversationId);
            if (!otherByConversation.has(key)) otherByConversation.set(key, p);
        }
        const unreadByConversation = new Map<string, number>(
            (unreadRows as { _id: Types.ObjectId; count: number }[]).map((r) => [String(r._id), r.count])
        );

        const formattedList = await Promise.all(
            conversations.map(async (conv) => {
                const convIdStr = conv._id.toString();

                const otherParticipantDoc = otherByConversation.get(convIdStr);
                const otherUser = (otherParticipantDoc as any)?.userId;
                const otherUserId = otherUser?._id?.toString() || '';

                const unreadCount = unreadByConversation.get(convIdStr) || 0;

                return {
                    conversationId: conv._id,
                    project: conv.projectId,
                    otherParticipant: otherUser
                        ? {
                              _id: otherUserId,
                              name: otherUser.name,
                              email: otherUser.email,
                              avatar: otherUser.avatar,
                              isActive: otherUser.isActive,
                          }
                        : null,
                    lastMessage: conv.lastMessage,
                    lastMessageAt: conv.lastMessageAt,
                    unreadCount,
                    onlineStatus: PresenceService.isUserOnline(otherUserId) ? 'ONLINE' : 'OFFLINE',
                };
            })
        );

        return formattedList;
    }

    /**
     * Get paginated messages for a conversation.
     */
    static async getMessages(
        conversationId: string,
        authUser: { userId: string; companyId: string },
        limit = 50,
        cursor?: string
    ) {
        if (!Types.ObjectId.isValid(conversationId)) {
            throw new Error('INVALID_CONVERSATION_ID');
        }

        // Verify conversation belongs to user's company
        const conversation = await Conversation.findOne({
            _id: conversationId,
            companyId: authUser.companyId,
        });
        if (!conversation) {
            throw new Error('CONVERSATION_NOT_FOUND');
        }

        // Verify user is a participant
        const isParticipant = await ConversationParticipant.exists({
            conversationId,
            userId: authUser.userId,
        });
        if (!isParticipant) {
            throw new Error('FORBIDDEN_CONVERSATION_ACCESS');
        }

        const query: any = {
            conversationId: new Types.ObjectId(conversationId),
        };

        if (cursor) {
            // Cursor based on ISO date or message ID
            if (cursor.includes('-') || cursor.includes('T')) {
                query.createdAt = { $lt: new Date(cursor) };
            } else if (Types.ObjectId.isValid(cursor)) {
                const cursorMsg = await Message.findById(cursor).select('createdAt');
                if (cursorMsg) {
                    query.createdAt = { $lt: cursorMsg.createdAt };
                }
            }
        }

        const messages = await populateMessage(
            Message.find(query).sort({ createdAt: -1 }).limit(limit)
        ).lean();

        // Update read receipt and participant's lastReadAt
        await Promise.all([
            ConversationParticipant.updateOne(
                { conversationId, userId: authUser.userId },
                { $set: { lastReadAt: new Date() } }
            ),
            Message.updateMany(
                {
                    conversationId,
                    senderId: { $ne: new Types.ObjectId(authUser.userId) },
                    readAt: null,
                },
                {
                    $set: { readAt: new Date(), deliveredAt: new Date() },
                }
            ),
        ]);

        const hasMore = messages.length === limit;
        const lastMsg: any = messages.length > 0 ? messages[messages.length - 1] : null;
        const nextCursor = hasMore && lastMsg && lastMsg.createdAt ? new Date(lastMsg.createdAt).toISOString() : null;

        // Sign media URLs for attached images, screen recordings, voice notes, and documents
        const formattedMessages = await Promise.all(
            messages.map(async (msg: any) => {
                if (msg.fileId) {
                    const fileObj = { ...msg.fileId };
                    const fileIdStr = fileObj._id ? fileObj._id.toString() : fileObj.toString();
                    fileObj.streamUrl = `/api/files/${fileIdStr}/stream`;

                    if (fileObj.storageKey || fileObj.storageUrl) {
                        fileObj.storageUrl = await StorageConfigurationService.signUrl(
                            fileObj.storageKey || fileObj.storageUrl
                        );
                    }

                    let videoMetadata = msg.videoMetadata;
                    if (msg.messageType === 'VIDEO' && videoMetadata) {
                        const cleanStorageUrl = fileObj.storageUrl || fileObj.streamUrl;
                        const fallbackThumbnail = cleanStorageUrl ? cleanStorageUrl.replace(/\.[a-zA-Z0-9]+$/, '.jpg') : null;
                        videoMetadata = {
                            ...videoMetadata,
                            thumbnailUrl: videoMetadata.thumbnailUrl || fallbackThumbnail,
                            codec: videoMetadata.codec || 'h264',
                        };
                    }

                    return {
                        ...msg,
                        fileId: fileObj,
                        videoMetadata: videoMetadata || msg.videoMetadata,
                    };
                }
                return msg;
            })
        );

        return {
            messages: formattedMessages.reverse(), // return in chronological order
            nextCursor,
        };
    }

    /**
     * Create real-time or REST message with full idempotency, attachment validation, and presence delivery detection.
     */
    static async createMessage(params: {
        conversationId: string;
        senderId: string;
        companyId: string;
        messageType: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'AUDIO' | 'VIDEO';
        clientMessageId?: string | null;
        text?: string | null;
        fileId?: string | null;
        replyToId?: string | null;
        forwarded?: boolean;
        audioMetadata?: {
            duration?: number;
            mimeType?: string;
            fileSize?: number;
            waveformData?: number[];
        } | null;
        videoMetadata?: {
            duration?: number;
            width?: number;
            height?: number;
            thumbnailUrl?: string | null;
            mimeType?: string;
            fileSize?: number;
            codec?: string | null;
        } | null;
    }) {
        const {
            conversationId,
            senderId,
            companyId,
            messageType,
            clientMessageId,
            text,
            fileId,
            replyToId,
            forwarded,
            audioMetadata,
            videoMetadata,
        } = params;

        if (!conversationId || !Types.ObjectId.isValid(conversationId)) {
            throw new Error('INVALID_CONVERSATION_ID');
        }

        // 1. Idempotency Check: if clientMessageId is provided, check if already recorded
        if (clientMessageId) {
            const existingMessage = await populateMessage(
                Message.findOne({
                    conversationId: new Types.ObjectId(conversationId),
                    senderId: new Types.ObjectId(senderId),
                    clientMessageId,
                    deletedAt: null,
                })
            ).lean();

            if (existingMessage) {
                if (existingMessage.fileId) {
                    const fileObj = existingMessage.fileId as any;
                    const fileIdStr = fileObj._id ? fileObj._id.toString() : fileObj.toString();
                    fileObj.streamUrl = `/api/files/${fileIdStr}/stream`;

                    if (fileObj.storageKey || fileObj.storageUrl) {
                        fileObj.storageUrl = await StorageConfigurationService.signUrl(fileObj.storageKey || fileObj.storageUrl);
                    }
                }
                return {
                    message: existingMessage,
                    isDuplicate: true,
                    otherUserId: null,
                    conversation: null,
                    otherParticipant: null,
                };
            }
        }

        // 2. Verify conversation and company
        const conversation = await Conversation.findOne({
            _id: conversationId,
            companyId,
        });
        if (!conversation) {
            throw new Error('CONVERSATION_NOT_FOUND');
        }

        // 3. Verify participant
        const isParticipant = await ConversationParticipant.exists({
            conversationId,
            userId: senderId,
        });
        if (!isParticipant) {
            throw new Error('FORBIDDEN_CONVERSATION_ACCESS');
        }

        // 4. Verify project access
        const canAccess = await ProjectService.canAccessProject(
            companyId,
            senderId,
            conversation.projectId.toString()
        );
        if (!canAccess) {
            throw new Error('FORBIDDEN_PROJECT_ACCESS');
        }

        // 5. Validate file if attachment message
        let fileDoc: any = null;
        if (fileId) {
            if (!Types.ObjectId.isValid(fileId)) {
                throw new Error('INVALID_FILE_ID');
            }

            fileDoc = await FileModel.findOne({
                _id: fileId,
                companyId,
                deletedAt: null,
            });
            if (!fileDoc) {
                throw new Error('ATTACHED_FILE_NOT_FOUND');
            }

            const alreadyInChat =
                (fileDoc.contextType === 'MESSAGE' || fileDoc.contextType === 'CHAT') && fileDoc.contextId;
            if (alreadyInChat && fileDoc.contextId.toString() !== conversation._id.toString()) {
                // Forwarding a file from another chat: the sender must be able to see it there,
                // and its original link stays so the first chat keeps access.
                const canSee = await ChatService.canAccessChatFile(fileDoc._id.toString(), senderId);
                if (!canSee) {
                    throw new Error('ATTACHED_FILE_NOT_FOUND');
                }
            } else {
                // Link file to conversation
                fileDoc.contextType = 'MESSAGE';
                fileDoc.contextId = conversation._id;
                await fileDoc.save();
            }
        }

        // 5b. Validate quoted reply (must live in the same conversation)
        let replyToObjectId: Types.ObjectId | null = null;
        if (replyToId) {
            if (!Types.ObjectId.isValid(replyToId)) {
                throw new Error('INVALID_REPLY_TO');
            }
            const quoted = await Message.exists({ _id: replyToId, conversationId: conversation._id });
            if (!quoted) {
                throw new Error('INVALID_REPLY_TO');
            }
            replyToObjectId = new Types.ObjectId(replyToId);
        }

        // 6. Check recipient presence for immediate delivery receipt
        const otherParticipant = await ConversationParticipant.findOne({
            conversationId,
            userId: { $ne: new Types.ObjectId(senderId) },
        }).lean();

        const otherUserId = otherParticipant?.userId?.toString();
        const isRecipientOnline = otherUserId ? PresenceService.isUserOnline(otherUserId) : false;
        const deliveredAt = isRecipientOnline ? new Date() : null;

        // 7. Create message in MongoDB
        const message = await Message.create({
            conversationId: new Types.ObjectId(conversationId),
            senderId: new Types.ObjectId(senderId),
            messageType: messageType || 'TEXT',
            clientMessageId: clientMessageId || null,
            status: isRecipientOnline ? 'DELIVERED' : 'SENT',
            text: text || null,
            fileId: fileDoc ? fileDoc._id : null,
            replyTo: replyToObjectId,
            forwarded: Boolean(forwarded),
            audioMetadata: audioMetadata ? {
                duration: audioMetadata.duration || 0,
                mimeType: audioMetadata.mimeType || 'audio/webm',
                fileSize: audioMetadata.fileSize || 0,
                waveformData: audioMetadata.waveformData || [],
            } : null,
            videoMetadata: videoMetadata ? {
                duration: videoMetadata.duration || 0,
                width: videoMetadata.width || 0,
                height: videoMetadata.height || 0,
                thumbnailUrl: videoMetadata.thumbnailUrl || (fileDoc?.storageUrl ? fileDoc.storageUrl.replace(/\.[a-zA-Z0-9]+$/, '.jpg') : null),
                mimeType: videoMetadata.mimeType || 'video/mp4',
                fileSize: videoMetadata.fileSize || (fileDoc ? fileDoc.size : 0),
                codec: videoMetadata.codec || 'h264',
            } : null,
            deliveredAt,
        });

        // 8. Update conversation's last message
        conversation.lastMessage = message._id as any;
        conversation.lastMessageAt = message.createdAt || new Date();
        await conversation.save();

        // 9. Populate message for response/broadcast
        const populatedMessage = await populateMessage(Message.findById(message._id)).lean();

        if (!populatedMessage) {
            throw new Error('Failed to retrieve created message');
        }

        // Attach streamUrl and sign file storageUrl for secure media access
        if (populatedMessage.fileId) {
            const fileObj = populatedMessage.fileId as any;
            const fileIdStr = fileObj._id ? fileObj._id.toString() : fileObj.toString();
            fileObj.streamUrl = `/api/files/${fileIdStr}/stream`;

            if (fileObj.storageKey || fileObj.storageUrl) {
                const secureUrl = await StorageConfigurationService.signUrl(fileObj.storageKey || fileObj.storageUrl);
                fileObj.storageUrl = secureUrl;
            }

            if (populatedMessage.messageType === 'VIDEO' && populatedMessage.videoMetadata) {
                const cleanStorageUrl = fileObj.storageUrl || fileObj.streamUrl;
                if (!populatedMessage.videoMetadata.thumbnailUrl && cleanStorageUrl) {
                    populatedMessage.videoMetadata.thumbnailUrl = cleanStorageUrl.replace(/\.[a-zA-Z0-9]+$/, '.jpg');
                }
                if (!populatedMessage.videoMetadata.codec) {
                    populatedMessage.videoMetadata.codec = 'h264';
                }
            }
        }

        return {
            message: populatedMessage,
            isDuplicate: false,
            otherUserId,
            conversation,
            otherParticipant,
        };
    }

    /**
     * True when the user is a participant of any conversation holding a live message with this file.
     * Lets forwarded attachments open for everyone who received them.
     */
    static async canAccessChatFile(fileId: string, userId: string): Promise<boolean> {
        if (!Types.ObjectId.isValid(fileId) || !Types.ObjectId.isValid(userId)) return false;
        const conversationIds = await ConversationParticipant.find({ userId: new Types.ObjectId(userId) }).distinct(
            'conversationId'
        );
        if (conversationIds.length === 0) return false;
        const hit = await Message.exists({
            fileId: new Types.ObjectId(fileId),
            conversationId: { $in: conversationIds },
            deletedAt: null,
        });
        return Boolean(hit);
    }

    /**
     * Set, replace or remove (emoji = null) the caller's reaction on a message.
     */
    static async setReaction(
        messageId: string,
        emoji: string | null | undefined,
        authUser: { userId: string; companyId: string }
    ) {
        if (!Types.ObjectId.isValid(messageId)) {
            throw new Error('INVALID_MESSAGE_ID');
        }
        const message = await Message.findById(messageId).select('conversationId deletedAt');
        if (!message || message.deletedAt) {
            throw new Error('MESSAGE_NOT_FOUND');
        }
        const conversation = await Conversation.exists({ _id: message.conversationId, companyId: authUser.companyId });
        const participant = await ConversationParticipant.exists({
            conversationId: message.conversationId,
            userId: authUser.userId,
        });
        if (!conversation || !participant) {
            throw new Error('FORBIDDEN_CONVERSATION_ACCESS');
        }

        const userObjectId = new Types.ObjectId(authUser.userId);
        // Atomic: drop the caller's old reaction, then add the new one.
        await Message.updateOne({ _id: messageId }, { $pull: { reactions: { userId: userObjectId } } });
        const clean = typeof emoji === 'string' ? emoji.trim() : '';
        if (clean) {
            await Message.updateOne(
                { _id: messageId },
                { $push: { reactions: { userId: userObjectId, emoji: clean, createdAt: new Date() } } }
            );
        }

        const updated = await Message.findById(messageId)
            .select('conversationId reactions')
            .populate('reactions.userId', 'name avatar')
            .lean();
        return {
            messageId,
            conversationId: message.conversationId.toString(),
            reactions: updated?.reactions || [],
        };
    }

    /**
     * Soft-delete a message.
     */
    static async deleteMessage(
        messageId: string,
        authUser: { userId: string; companyId: string }
    ) {
        if (!Types.ObjectId.isValid(messageId)) {
            throw new Error('INVALID_MESSAGE_ID');
        }

        const message = await Message.findById(messageId);
        if (!message || message.deletedAt) {
            throw new Error('MESSAGE_NOT_FOUND');
        }

        if (message.senderId.toString() !== authUser.userId) {
            throw new Error('FORBIDDEN_MESSAGE_DELETE');
        }

        // Verify conversation belongs to company
        const conversation = await Conversation.findOne({
            _id: message.conversationId,
            companyId: authUser.companyId,
        });
        if (!conversation) {
            throw new Error('FORBIDDEN_CONVERSATION_ACCESS');
        }

        message.deletedAt = new Date();
        await message.save();

        return message;
    }

    /**
     * Format conversation object with project, other participant, and unread info.
     */
    private static async formatConversation(conversationId: string, authUserId: string) {
        const conv = await Conversation.findById(conversationId)
            .populate('projectId', 'name status type')
            .populate('lastMessage')
            .lean();

        if (!conv) return null;

        const otherParticipantDoc = await ConversationParticipant.findOne({
            conversationId: conv._id,
            userId: { $ne: new Types.ObjectId(authUserId) },
        })
            .populate('userId', 'name email avatar status isActive')
            .lean();

        const otherUser = (otherParticipantDoc as any)?.userId;
        const otherUserId = otherUser?._id?.toString() || '';

        const myParticipant = await ConversationParticipant.findOne({
            conversationId: conv._id,
            userId: authUserId,
        }).lean();

        const unreadCount = await Message.countDocuments({
            conversationId: conv._id,
            senderId: { $ne: new Types.ObjectId(authUserId) },
            createdAt: { $gt: myParticipant?.lastReadAt || new Date(0) },
            deletedAt: null,
        });

        return {
            conversationId: conv._id,
            project: conv.projectId,
            otherParticipant: otherUser
                ? {
                      _id: otherUserId,
                      name: otherUser.name,
                      email: otherUser.email,
                      avatar: otherUser.avatar,
                      isActive: otherUser.isActive,
                  }
                : null,
            lastMessage: conv.lastMessage,
            lastMessageAt: conv.lastMessageAt,
            unreadCount,
            onlineStatus: PresenceService.isUserOnline(otherUserId) ? 'ONLINE' : 'OFFLINE',
        };
    }
}
export { ConversationParticipant };
export default ChatService;
