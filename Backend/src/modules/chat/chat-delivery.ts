/**
 * Real-time delivery for organization chats. Events go to each person's own chat room, for the people
 * who may see the conversation at this moment, so somebody who left gets nothing more and there is no
 * room membership to clean up.
 *
 * The room carries the company, because one account can be signed in to two organizations. Its name
 * starts with "conversation:" on purpose: switching chat off for a person or an organization empties
 * those rooms (feature-revocation.service.ts).
 */
import type { Server, Socket } from 'socket.io';
import { logger } from '../../config/logger';
import { AuthenticatedRequest } from '../auth/auth.types';
import { ModuleAccessService } from '../companyadmin/module-access/module-access.service';
import { FeatureAccessService } from '../companyadmin/settings/feature-access.service';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { ChatPeople } from './chat-people';
import { ConversationAccessService, liveUnit, unitIdOf, type Audience } from './conversation-access';
import { ConversationReadState } from './conversation-state.models';
import { isUnitType } from './chat.types';
import { ConversationParticipant } from './participant.model';

/** Typing and "seen by" cost one event per person and person: only in conversations up to this size. */
const LIVE_SIGNALS_MAX = 100;
const QUIET_MS = 24 * 60 * 60 * 1000;

export const chatRoom = (companyId: unknown, userId: unknown) => `conversation:inbox:${companyId}:${userId}`;
export const isOrganizationChat = (conversation: any): boolean => Boolean(conversation?.type) && conversation.type !== 'PRIVATE';

/** The same checks as the REST routes: plan and organization switch, then the person's own module access. */
export async function mayUseChat(user: { userId: string; companyId?: string; role: string }): Promise<{ allowed: boolean; message?: string }> {
    if (!user.companyId) return { allowed: false, message: 'Company context required' };
    const feature = await FeatureAccessService.checkAccess(user.companyId, 'enableChat');
    if (!feature.allowed) return { allowed: false, message: feature.message || 'Chat is disabled for your organization' };
    if (isAdminRoleName(user.role) || (await ModuleAccessService.isModuleAllowed(user.companyId, 'chat', user.userId))) return { allowed: true };
    return { allowed: false, message: 'Access to chat has been restricted for your account.' };
}

const everyone = (a: Audience) => [...a.members, ...a.overseers];

/** Sends an event to everyone who may see the conversation. `except`: a socket that already knows. */
export async function emitToConversation(
    io: Server | null, conversation: any, event: string, payload: unknown,
    options: { audience?: Audience | null; except?: Socket; signal?: boolean } = {}
): Promise<void> {
    if (!io) return;
    const audience = options.audience ?? (await ConversationAccessService.audience(conversation));
    const people = everyone(audience);
    if (!people.length || (options.signal && people.length > LIVE_SIGNALS_MAX)) return;
    const target = io.to(people.map((id) => chatRoom(conversation.companyId, id)));
    (options.except ? target.except(options.except.id) : target).emit(event, payload);
}
export const emitToPeople = (io: Server | null, companyId: unknown, userIds: string[], event: string, payload: unknown) => {
    if (io && userIds.length) io.to(userIds.map((id) => chatRoom(companyId, id))).emit(event, payload);
};

const NAMELESS = { PROJECT: 'a project chat', DEPARTMENT: 'a department chat', TEAM: 'a team chat', CUSTOM_GROUP: 'a group' } as Record<string, string>;
async function nameOf(conversation: any): Promise<string> {
    if (isUnitType(conversation.type)) return (await liveUnit(String(conversation.companyId), conversation.type, unitIdOf(conversation)))?.name ?? NAMELESS[conversation.type];
    return conversation.name || NAMELESS[conversation.type] || '';
}

/**
 * Bell and push. A direct message always notifies. In groups and channels a person is told about the
 * first message they have not seen (again after a quiet day), not about every one that follows.
 */
export async function notifyMessage(result: { message: any; conversation: any; audience?: Audience | null; previousMessageAt?: Date | null }, senderId: string): Promise<void> {
    const { message, conversation, audience } = result;
    if (!audience) return;
    const companyId = String(conversation.companyId);
    const people = audience.members.filter((id) => id !== senderId);
    const states: any[] = await (isUnitType(conversation.type) ? ConversationReadState : (ConversationParticipant as any)).find({ conversationId: conversation._id }).select('userId lastReadAt muted').lean();
    const of = new Map(states.map((s) => [String(s.userId), s]));
    const previous = result.previousMessageAt ? new Date(result.previousMessageAt).getTime() : null;
    const first = conversation.type === 'DIRECT' || previous === null || previous < Date.now() - QUIET_MS;
    const wanted = people.filter((id) => !of.get(id)?.muted && (first || (of.get(id)?.lastReadAt && new Date(of.get(id).lastReadAt).getTime() >= previous!)));
    if (!wanted.length) return;

    const admins = new Set(await ChatPeople.admins(companyId));
    const recipients: string[] = [];
    for (let i = 0; i < wanted.length; i += 20) {
        const part = wanted.slice(i, i + 20);
        const allowed = await Promise.all(part.map((id) => admins.has(id) || ModuleAccessService.isModuleAllowed(companyId, 'chat', id)));
        recipients.push(...part.filter((_, at) => allowed[at]));
    }
    if (!recipients.length) return;
    const text = message.text ? (message.text.length > 50 ? `${message.text.slice(0, 47)}...` : message.text) : `${message.messageType} attachment`;
    const conversationId = String(conversation._id);
    NotificationEventBus.getInstance().publish({
        type: 'CHAT_MESSAGE', companyId, actorId: senderId, entityId: conversationId, entityType: 'CONVERSATION', conversationId, recipientIds: recipients,
        metadata: { actorName: message.senderId?.name || 'Someone', messagePreview: text, conversationId, conversationType: conversation.type, conversationName: await nameOf(conversation) },
    });
}

/** Delivers a new message of an organization chat, on every device of everyone who may see it. */
export async function deliverMessage(io: Server | null, result: Parameters<typeof notifyMessage>[0], senderId: string, except?: Socket): Promise<void> {
    await emitToConversation(io, result.conversation, 'new_message', { message: result.message, conversationType: result.conversation.type }, { audience: result.audience, except });
    // The message is sent; a notification that fails must not make it look unsent.
    notifyMessage(result, senderId).catch((err) => logger.error({ err: err?.message }, '[Chat] could not notify about a message'));
}

export const chatActorOf = (req: AuthenticatedRequest) => ({ userId: String(req.user?.userId ?? ''), companyId: String(req.user?.companyId ?? '') });
