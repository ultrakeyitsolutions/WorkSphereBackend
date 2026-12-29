import type { NextFunction, Response } from 'express';
import { sendSuccess } from '../../utils/response';
import type { AuthenticatedRequest } from '../auth/auth.types';
import { pageOf, parseBody } from '../super-admin/shared/parse-body';
import { chatActorOf } from './chat-delivery';
import { ChatPolicyService, chatPolicySchema } from './chat-policy';
import { asHttpError } from './conversation-access';
import { OrgChatService } from './org-chat.service';
import { addMembersSchema, createGroupSchema, directoryQuerySchema, muteSchema, openSchema, roleSchema, searchQuerySchema, unitsQuerySchema, updateConversationSchema } from './org-chat.validator';

/** Runs a handler; refusals become their HTTP status, everything else goes to the error handler. */
const handle = (message: string, work: (req: AuthenticatedRequest, actor: ReturnType<typeof chatActorOf>) => Promise<unknown>, status = 200) =>
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        work(req, chatActorOf(req)).then((data) => sendSuccess(res, message, data ?? null, status), (error) => next(asHttpError(error)));
    };
const id = (req: AuthenticatedRequest) => String(req.params.conversationId);
const paging = (req: AuthenticatedRequest) => {
    const { page, limit } = pageOf(req.query);
    return { page, limit, search: typeof req.query.search === 'string' ? req.query.search.trim() : '' };
};

export const OrgChatController = {
    capabilities: handle('Chat options', (_req, actor) => OrgChatService.capabilities(actor)),
    list: handle('Conversations', (_req, actor) => OrgChatService.list(actor)),
    units: handle('Channels', (req, actor) => OrgChatService.units(actor, parseBody(unitsQuerySchema, req.query).type, paging(req))),
    directory: handle('People', (req, actor) => {
        const q = parseBody(directoryQuerySchema, req.query);
        return OrgChatService.directory(actor, { ...paging(req), purpose: q.purpose, unit: q.unitType && q.unitId ? { type: q.unitType, id: q.unitId } : undefined, notIn: q.notIn });
    }),
    open: handle('Conversation', (req, actor) => {
        const input = parseBody(openSchema, req.body);
        return OrgChatService.open(actor, input.type, input.id);
    }),
    policy: handle('Chat settings', (_req, actor) => OrgChatService.policy(actor)),
    updatePolicy: handle('Chat settings saved', async (req, actor) => {
        const changes = parseBody(chatPolicySchema, req.body);
        await OrgChatService.policy(actor); // Company Admins only
        await ChatPolicyService.update(actor.companyId, changes, { userId: actor.userId, platform: false });
        return OrgChatService.policy(actor);
    }),
    groups: handle('Groups', (req, actor) => OrgChatService.allGroups(actor, paging(req))),
    createGroup: handle('Group created', (req, actor) => OrgChatService.createGroup(actor, parseBody(createGroupSchema, req.body)), 201),

    details: handle('Conversation', (req, actor) => OrgChatService.details(id(req), actor)),
    update: handle('Saved', (req, actor) => OrgChatService.update(id(req), actor, parseBody(updateConversationSchema, req.body))),
    archive: handle('Group archived', (req, actor) => OrgChatService.archiveGroup(id(req), actor)),
    members: handle('Members', (req, actor) => OrgChatService.members(id(req), actor, paging(req))),
    addMembers: handle('Members added', (req, actor) => OrgChatService.addMembers(id(req), actor, parseBody(addMembersSchema, req.body).userIds)),
    setRole: handle('Role changed', (req, actor) => OrgChatService.setRole(id(req), actor, String(req.params.userId), parseBody(roleSchema, req.body).role)),
    removeMember: handle('Member removed', (req, actor) => OrgChatService.removeMember(id(req), actor, String(req.params.userId))),
    history: handle('Group history', (req, actor) => OrgChatService.history(id(req), actor, paging(req))),
    search: handle('Search results', (req, actor) => OrgChatService.search(id(req), actor, parseBody(searchQuerySchema, req.query).q)),
    mute: handle('Saved', (req, actor) => OrgChatService.mute(id(req), actor, parseBody(muteSchema, req.body).muted)),
    read: handle('Marked as read', (req, actor) => OrgChatService.read(id(req), actor)),
};
