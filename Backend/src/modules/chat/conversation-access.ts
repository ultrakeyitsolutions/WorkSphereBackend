/**
 * The one place that decides who may open, write in and manage a conversation. REST, sockets and
 * attachments all ask here, on every request; nothing the client sends is trusted.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { ProjectService } from '../companyadmin/projects/project.service';
import { Project } from '../companyadmin/projects/project.model';
import { Department } from '../organization/department.model';
import { Team } from '../teams/team.model';
import { chatFeatures, featureAllows } from './chat-features';
import { ChatActor, ChatPeople, ChatUnits } from './chat-people';
import { ChatPolicyService, policyAllows, type StoredChatPolicy } from './chat-policy';
import { isUnitType, type ConversationType, type UnitType } from './chat.types';
import { Conversation } from './conversation.model';
import { ConversationParticipant } from './participant.model';

export interface ConversationAccess {
    type: ConversationType;
    /** Belongs to the conversation (an overseer may open it without belonging). */
    isMember: boolean;
    canPost: boolean;
    canManage: boolean;
    /** Messages before this are not shown (people added to a group later, when so configured). */
    visibleFrom: Date | null;
    policy: StoredChatPolicy | null;
}
export interface Audience { members: string[]; overseers: string[] }

export const unitIdOf = (c: any): string => {
    const ref = c.type === 'PROJECT' ? c.projectId : c.type === 'DEPARTMENT' ? c.departmentId : c.teamId;
    return String(ref?._id ?? ref ?? '');
};
const refused = () => new Error('FORBIDDEN_CONVERSATION_ACCESS');

/** The project, department or team, when it exists in this company and is in use. */
export async function liveUnit(companyId: string, type: UnitType, id: string): Promise<{ id: string; name: string } | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const row: any = type === 'PROJECT' ? await Project.findOne({ _id: id, companyId, deletedAt: null, isArchived: { $ne: true } }).select('name').lean()
        : type === 'DEPARTMENT' ? await Department.findOne({ _id: id, companyId, status: 'ACTIVE' }).select('name').lean()
            : await Team.findOne({ _id: id, companyId, isArchived: { $ne: true }, isActive: { $ne: false } }).select('name').lean();
    return row ? { id: String(row._id), name: row.name } : null;
}

export const mayOpenUnit = (u: ChatUnits, type: UnitType, id: string): boolean =>
    u.eligible && (u.isAdmin || u.memberOf[type].has(id) || u.leads[type].has(id) || (type === 'TEAM' && u.operates.has(id)));

export class ConversationAccessService {
    /** Throws FORBIDDEN_CONVERSATION_ACCESS (or FORBIDDEN_PROJECT_ACCESS) unless the person may read it. */
    static async resolve(conversation: any, actor: ChatActor): Promise<ConversationAccess> {
        const type: ConversationType = conversation.type ?? 'PRIVATE';
        if (type === 'PRIVATE') {
            if (!(await ConversationParticipant.exists({ conversationId: conversation._id, userId: actor.userId }))) throw refused();
            if (!(await ProjectService.canAccessProject(actor.companyId, actor.userId, String(conversation.projectId?._id ?? conversation.projectId)))) throw new Error('FORBIDDEN_PROJECT_ACCESS');
            return { type, isMember: true, canPost: true, canManage: false, visibleFrom: null, policy: null };
        }
        if (String(conversation.companyId) !== actor.companyId || conversation.archivedAt) throw refused();
        const [units, features, policy] = await Promise.all([ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId)]);
        if (!units.eligible || !featureAllows(features, type) || !policyAllows(policy, type)) throw refused();
        const everyone = conversation.postingPolicy !== 'MANAGERS';

        if (isUnitType(type)) {
            const id = unitIdOf(conversation);
            if (!mayOpenUnit(units, type, id) || !(await liveUnit(actor.companyId, type, id))) throw refused();
            const canManage = units.isAdmin || units.leads[type].has(id) || (type === 'TEAM' && policy.operatorsManageTeams && units.operates.has(id));
            return { type, isMember: units.memberOf[type].has(id), canPost: everyone || canManage, canManage, visibleFrom: null, policy };
        }
        const own: any = await ConversationParticipant.findOne({ conversationId: conversation._id, userId: actor.userId }).lean();
        if (!own) throw refused();
        if (type === 'DIRECT') {
            const other: any = await ConversationParticipant.findOne({ conversationId: conversation._id, userId: { $ne: new Types.ObjectId(actor.userId) } }).lean();
            return { type, isMember: true, canPost: Boolean(other) && (await this.mayMessage(actor, String(other.userId), policy)), canManage: false, visibleFrom: null, policy };
        }
        const canManage = own.role === 'ADMIN';
        return { type, isMember: true, canPost: everyone || canManage, canManage, visibleFrom: policy.newMembersSeeHistory ? null : own.joinedAt, policy };
    }

    /** The conversation and the person's access, or an error. Conversations of other companies do not exist. */
    static async open(conversationId: string, actor: ChatActor) {
        if (typeof conversationId !== 'string' || !Types.ObjectId.isValid(conversationId)) throw new Error('INVALID_CONVERSATION_ID');
        const conversation: any = await Conversation.findOne({ _id: conversationId, companyId: actor.companyId });
        if (!conversation) throw new Error('CONVERSATION_NOT_FOUND');
        return { conversation, access: await this.resolve(conversation, actor) };
    }

    static async mayOpen(conversation: any, actor: ChatActor): Promise<boolean> {
        try {
            await this.resolve(conversation, actor);
            return true;
        } catch (error: any) {
            if (String(error?.message).startsWith('FORBIDDEN_')) return false;
            throw error;
        }
    }

    /** Everyone who gets this conversation's events right now. */
    static async audience(conversation: any): Promise<Audience> {
        const companyId = String(conversation.companyId);
        if (isUnitType(conversation.type)) {
            const id = unitIdOf(conversation);
            const [members, overseers] = await Promise.all([ChatPeople.membersOf(companyId, conversation.type, id), ChatPeople.overseersOf(companyId, conversation.type, id)]);
            return { members: [...members], overseers: [...overseers].filter((x) => !members.has(x)) };
        }
        const ids = await ConversationParticipant.find({ conversationId: conversation._id }).distinct('userId');
        return { members: [...(await ChatPeople.active(companyId, ids))], overseers: [] };
    }

    /**
     * Whom a person may start a chat with. null: everyone in the organization.
     * GROUP: when direct messages are off, groups are still limited to people one works with.
     */
    static async reachable(actor: ChatActor, policy: StoredChatPolicy, purpose: 'DIRECT' | 'GROUP'): Promise<Set<string> | null> {
        const units = await ChatPeople.units(actor);
        if (!units.eligible) return new Set();
        if (purpose === 'DIRECT' && policy.directMessages === 'OFF') return new Set();
        if (units.isAdmin || policy.directMessages === 'EVERYONE') return null;
        return ChatPeople.sharingUnits(actor);
    }

    /** Either side may reach the other, so whoever was written to can always answer. */
    static async mayMessage(actor: ChatActor, otherId: string, policy: StoredChatPolicy): Promise<boolean> {
        if (policy.directMessages === 'OFF' || actor.userId === otherId) return false;
        const other = { userId: otherId, companyId: actor.companyId };
        const [mine, theirs] = await Promise.all([ChatPeople.units(actor), ChatPeople.units(other)]);
        if (!mine.eligible || !theirs.eligible) return false;
        if (mine.isAdmin || theirs.isAdmin || policy.directMessages === 'EVERYONE') return true;
        return (await ChatPeople.sharingUnits(actor)).has(otherId) || (await ChatPeople.sharingUnits(other)).has(actor.userId);
    }
}

const MESSAGES: Record<string, [number, string]> = {
    INVALID_CONVERSATION_ID: [404, 'Conversation not found'],
    CONVERSATION_NOT_FOUND: [404, 'Conversation not found'],
    FORBIDDEN_CONVERSATION_ACCESS: [403, 'You do not have access to this conversation'],
    FORBIDDEN_PROJECT_ACCESS: [403, 'You no longer have access to this project'],
    POSTING_NOT_ALLOWED: [403, 'You cannot send messages in this conversation'],
    MESSAGE_NOT_FOUND: [404, 'Message not found'],
};
/** The refusals above as HTTP errors; anything else unchanged. */
export const asHttpError = (error: any): unknown => {
    const known = MESSAGES[error?.message];
    return known && !(error instanceof AppError) ? new AppError(known[1], known[0], { code: error.message }) : error;
};
/** Plain words for a socket acknowledgement; internal errors stay internal. */
export const socketMessage = (error: any, fallback: string): string => MESSAGES[error?.message]?.[1] ?? (error instanceof AppError ? error.message : fallback);
