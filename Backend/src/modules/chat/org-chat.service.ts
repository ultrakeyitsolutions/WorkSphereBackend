/**
 * Organization chat: the unified list, the people and units one may start a chat with, channels,
 * direct chats and groups. Messages themselves stay in chat.service.ts. Who may do what is decided
 * in conversation-access.ts; nothing here trusts what a client says about membership.
 */
import mongoose, { Types } from 'mongoose';
import type { Server } from 'socket.io';
import { AppError } from '../../utils/AppError';
import { buildSearchRegex } from '../../utils/regex';
import { getSocketServer } from '../../sockets/socket-server';
import { PresenceService } from '../../sockets/presence.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { CompanySettings } from '../companyadmin/settings/company-settings.model';
import { CompanySettingsService } from '../companyadmin/settings/company-settings.service';
import { Project } from '../companyadmin/projects/project.model';
import { FileModel } from '../files/file.model';
import { FileService } from '../files/file.service';
import { Department } from '../organization/department.model';
import { Team } from '../teams/team.model';
import { emitToConversation, emitToPeople } from './chat-delivery';
import { chatFeatures, featureAllows } from './chat-features';
import { ChatPeople, type ChatActor, type ChatPerson, type ChatUnits } from './chat-people';
import { ChatPolicyService, policyAllows, type StoredChatPolicy } from './chat-policy';
import { ChatService, markConversationRead } from './chat.service';
import { isUnitType, UNIT_TYPES, type ConversationType, type PostingPolicy, type UnitType } from './chat.types';
import { ConversationAccessService, liveUnit, mayOpenUnit, unitIdOf } from './conversation-access';
import { ConversationMemberEvent, ConversationReadState, type MemberEvent } from './conversation-state.models';
import { Conversation } from './conversation.model';
import { Message } from './message.model';
import { ConversationParticipant } from './participant.model';

const LIST_MAX = 200;
const UNREAD_MAX = 100;
const NEW_CHANNEL_MS = 7 * 24 * 60 * 60 * 1000;
export interface Page { page: number; limit: number }

const oid = (id: string) => new Types.ObjectId(id);
const FIELD = { PROJECT: 'projectId', DEPARTMENT: 'departmentId', TEAM: 'teamId' } as const;
const pagination = (total: number, p: Page) => ({ total, page: p.page, limit: p.limit, totalPages: Math.max(1, Math.ceil(total / p.limit)) });
const online = (id: string) => (PresenceService.isUserOnline(id) ? 'ONLINE' : 'OFFLINE');
const withPresence = <T extends { items: ChatPerson[] }>(result: T) => ({ ...result, items: result.items.map((p) => ({ ...p, isOnline: PresenceService.isUserOnline(p.userId) })) });

/** Live projects, departments or teams of the company, as a query. */
const unitQuery = (type: UnitType, companyId: string, extra: Record<string, unknown> = {}): any => {
    const base = { companyId: oid(companyId), ...extra };
    if (type === 'PROJECT') return Project.find({ ...base, deletedAt: null, isArchived: { $ne: true } } as any);
    if (type === 'DEPARTMENT') return Department.find({ ...base, status: 'ACTIVE' } as any);
    return Team.find({ ...base, isArchived: { $ne: true }, isActive: { $ne: false } } as any);
};

async function imageUrls(conversations: any[]): Promise<Map<string, string>> {
    const ids = conversations.map((c) => c.imageFileId).filter(Boolean);
    const files = ids.length ? await FileModel.find({ _id: { $in: ids }, deletedAt: null }) : [];
    return new Map(await Promise.all(files.map(async (f): Promise<[string, string]> => [String(f._id), await FileService.resolveFileUrl(f as any)])));
}

const preview = (m: any, from?: Date | null) => {
    if (!m || (from && m.createdAt < from)) return null;
    const base = { _id: m._id, messageType: m.messageType, senderId: m.senderId, createdAt: m.createdAt, deletedAt: m.deletedAt ?? null };
    return m.deletedAt ? { ...base, text: null } : { ...base, text: m.text ?? null };
};

export class OrgChatService {
    /** What this person can do, so the screens offer nothing that would be refused. */
    static async capabilities(actor: ChatActor) {
        const [units, features, policy] = await Promise.all([ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId)]);
        const open = (type: ConversationType) => units.eligible && featureAllows(features, type) && policyAllows(policy, type);
        return {
            isAdmin: units.isAdmin, directory: units.eligible,
            direct: open('DIRECT') && policy.directMessages !== 'OFF',
            project: open('PROJECT'), department: open('DEPARTMENT'), team: open('TEAM'), group: open('CUSTOM_GROUP'),
            createGroups: open('CUSTOM_GROUP') && this.mayCreateGroups(units, policy), maxGroupMembers: policy.maxGroupMembers,
        };
    }

    private static mayCreateGroups(units: ChatUnits, policy: StoredChatPolicy): boolean {
        return units.eligible && (units.isAdmin || policy.groupCreators === 'EVERYONE' || (policy.groupCreators === 'LEADERS' && units.isLeader));
    }

    /** Every conversation this person may open: their own, and for heads and admins the channels in use that they oversee. */
    static async list(actor: ChatActor) {
        const [units, features, policy, old] = await Promise.all([
            ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId), ChatService.getUserConversations(actor),
        ]);
        const items: any[] = old.map((c: any) => ({
            ...c, lastMessage: preview(c.lastMessage), type: 'PRIVATE' as ConversationType, name: c.otherParticipant?.name ?? 'Former member',
            imageUrl: c.otherParticipant?.avatar ?? null, unitId: null, muted: false, isMember: true,
        }));
        if (units.eligible) items.push(...(await this.organizationChats(actor, units, features, policy)));
        return items.sort((a, b) => +new Date(b.lastMessageAt) - +new Date(a.lastMessageAt));
    }

    private static async organizationChats(actor: ChatActor, units: ChatUnits, features: Awaited<ReturnType<typeof chatFeatures>>, policy: StoredChatPolicy) {
        const companyId = oid(actor.companyId);
        const allowed = (type: ConversationType) => featureAllows(features, type) && policyAllows(policy, type);
        const unitTypes = UNIT_TYPES.filter(allowed);
        const mine = unitTypes.map((type) => ({ type, [FIELD[type]]: { $in: [...units.memberOf[type]].map(oid) } }));
        const overseen = units.isAdmin ? unitTypes.map((type) => ({ type, lastMessage: { $ne: null } })) : unitTypes.map((type) => ({
            type, lastMessage: { $ne: null }, [FIELD[type]]: { $in: [...units.leads[type], ...(type === 'TEAM' ? units.operates : [])].map(oid) },
        }));
        const seats: any[] = await ConversationParticipant.find({ userId: actor.userId }).lean();
        const seat = new Map(seats.map((s) => [String(s.conversationId), s]));
        const load = (filter: any) => Conversation.find({ companyId, archivedAt: null, ...filter } as any).sort({ lastMessageAt: -1 }).limit(LIST_MAX)
            .populate({ path: 'lastMessage', select: 'text messageType senderId createdAt deletedAt', populate: { path: 'senderId', select: 'name' } }).lean();
        const [own, more, personal] = await Promise.all([
            mine.length ? load({ $or: mine }) : [],
            overseen.length ? load({ $or: overseen }) : [],
            load({ _id: { $in: seats.map((s) => s.conversationId) }, type: { $in: (['DIRECT', 'CUSTOM_GROUP'] as const).filter(allowed) } }),
        ]);
        const all = new Map<string, any>();
        for (const c of [...own, ...more, ...personal] as any[]) {
            // An unanswered "open" is only visible to the person who opened it.
            if (c.type === 'DIRECT' && !c.lastMessage && String(c.createdBy) !== actor.userId) continue;
            all.set(String(c._id), c);
        }
        const conversations = [...all.values()];
        const channels = conversations.filter((c) => isUnitType(c.type));

        const names = new Map<string, any>();
        await Promise.all(unitTypes.map(async (type) => {
            const rows: any[] = await unitQuery(type, actor.companyId, { _id: { $in: channels.filter((c) => c.type === type).map(unitIdOf) } }).select('name status type').lean();
            for (const r of rows) names.set(`${type}:${r._id}`, r);
        }));
        const direct = conversations.filter((c) => c.type === 'DIRECT').map((c) => c._id);
        const [states, others, images] = await Promise.all([
            ConversationReadState.find({ userId: actor.userId, conversationId: { $in: channels.map((c) => c._id) } }).lean(),
            ConversationParticipant.find({ conversationId: { $in: direct }, userId: { $ne: oid(actor.userId) } }).lean(),
            imageUrls(conversations),
        ]);
        const state = new Map(states.map((s) => [String(s.conversationId), s]));
        const other = new Map(others.map((o) => [String(o.conversationId), String(o.userId)]));
        const [people, active] = await Promise.all([ChatPeople.describe(actor.companyId, other.values()), ChatPeople.active(actor.companyId, other.values())]);

        const rows = await Promise.all(conversations.map(async (c) => {
            const id = String(c._id);
            const channel = isUnitType(c.type);
            const unit = channel ? names.get(`${c.type}:${unitIdOf(c)}`) : null;
            if (channel && !unit) return null; // archived or deleted meanwhile
            const isMember = !channel || units.memberOf[c.type as UnitType].has(unitIdOf(c));
            const read = channel ? state.get(id) : seat.get(id);
            const from = c.type === 'CUSTOM_GROUP' && !policy.newMembersSeeHistory ? seat.get(id).joinedAt : null;
            const since = read?.lastReadAt ?? new Date(Math.max(+new Date(c.createdAt), Date.now() - NEW_CHANNEL_MS));
            const person = c.type === 'DIRECT' ? people.get(other.get(id) ?? '') : null;
            return {
                conversationId: c._id, type: c.type as ConversationType, name: unit?.name ?? person?.name ?? c.name ?? 'Former member',
                imageUrl: person?.avatar ?? images.get(String(c.imageFileId)) ?? null, unitId: channel ? unitIdOf(c) : null,
                project: c.type === 'PROJECT' ? unit : null,
                otherParticipant: person ? { _id: person.userId, name: person.name, avatar: person.avatar, designation: person.designation, isActive: active.has(person.userId) } : null,
                lastMessage: preview(c.lastMessage, from), lastMessageAt: c.lastMessageAt, muted: Boolean(read?.muted), isMember,
                onlineStatus: person ? online(person.userId) : 'OFFLINE',
                unreadCount: !isMember || !c.lastMessage || c.lastMessageAt <= since ? 0
                    : await Message.countDocuments({ conversationId: c._id, createdAt: { $gt: since }, senderId: { $ne: oid(actor.userId) }, deletedAt: null }).limit(UNREAD_MAX),
            };
        }));
        return rows.filter((r) => r !== null);
    }

    /** One conversation with what this person may do in it. */
    static async details(conversationId: string, actor: ChatActor) {
        const { conversation: c, access } = await ConversationAccessService.open(conversationId, actor);
        const unit = isUnitType(access.type) ? await liveUnit(actor.companyId, access.type, unitIdOf(c)) : null;
        const audience = await ConversationAccessService.audience(c);
        const otherId = access.type === 'DIRECT' || access.type === 'PRIVATE'
            ? String((await ConversationParticipant.findOne({ conversationId: c._id, userId: { $ne: oid(actor.userId) } }).lean())?.userId ?? '') : '';
        const person = otherId ? (await ChatPeople.describe(actor.companyId, [otherId])).get(otherId) : null;
        const own: any = isUnitType(access.type)
            ? await ConversationReadState.findOne({ conversationId: c._id, userId: actor.userId }).lean()
            : await ConversationParticipant.findOne({ conversationId: c._id, userId: actor.userId }).lean();
        const creator = access.type === 'CUSTOM_GROUP' && c.createdBy ? (await ChatPeople.describe(actor.companyId, [c.createdBy])).get(String(c.createdBy)) : null;
        const project: any = c.projectId ? await Project.findById(c.projectId).select('name status type').lean() : null;
        return {
            conversationId: String(c._id), type: access.type, name: unit?.name ?? person?.name ?? c.name ?? 'Former member', description: c.description ?? null,
            imageUrl: person?.avatar ?? (await imageUrls([c])).get(String(c.imageFileId)) ?? null, unitId: unit?.id ?? null, project,
            otherParticipant: person ? { _id: person.userId, name: person.name, avatar: person.avatar, designation: person.designation, isActive: audience.members.includes(otherId) } : null,
            onlineStatus: otherId ? online(otherId) : 'OFFLINE', memberCount: audience.members.length,
            postingPolicy: (c.postingPolicy ?? 'EVERYONE') as PostingPolicy, createdAt: c.createdAt, createdBy: creator ? { userId: creator.userId, name: creator.name } : null,
            lastMessageAt: c.lastMessageAt, muted: Boolean(own?.muted), isMember: access.isMember, canPost: access.canPost, canManage: access.canManage,
        };
    }

    /** Projects, departments or teams whose channel this person may open. */
    static async units(actor: ChatActor, type: UnitType, q: Page & { search?: string }) {
        const [units, features, policy] = await Promise.all([ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId)]);
        if (!units.eligible || !featureAllows(features, type) || !policyAllows(policy, type)) return { items: [], pagination: pagination(0, q) };
        const ids = units.isAdmin ? null : [...units.memberOf[type], ...units.leads[type], ...(type === 'TEAM' ? units.operates : [])];
        const filter = { ...(ids ? { _id: { $in: ids.map(oid) } } : {}), ...(q.search ? { name: buildSearchRegex(q.search) } : {}) };
        const [rows, total] = await Promise.all([
            unitQuery(type, actor.companyId, filter).select('name').sort({ name: 1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
            unitQuery(type, actor.companyId, filter).countDocuments(),
        ]);
        return { items: (rows as any[]).map((r) => ({ id: String(r._id), name: r.name, isMember: units.memberOf[type].has(String(r._id)) })), pagination: pagination(total, q) };
    }

    /** The people this person may write to, or add to a group. Admins see everyone. */
    static async directory(actor: ChatActor, q: Page & { search?: string; purpose: 'DIRECT' | 'GROUP'; unit?: { type: UnitType; id: string }; notIn?: string }) {
        const policy = await ChatPolicyService.get(actor.companyId);
        let among = await ConversationAccessService.reachable(actor, policy, q.purpose);
        if (q.unit) {
            if (!mayOpenUnit(await ChatPeople.units(actor), q.unit.type, q.unit.id) || !(await liveUnit(actor.companyId, q.unit.type, q.unit.id))) throw AppError.forbidden('You do not have access to these people');
            const members = await ChatPeople.membersOf(actor.companyId, q.unit.type, q.unit.id);
            const reachable = among;
            among = reachable ? new Set([...members].filter((id) => reachable.has(id))) : members;
        }
        const except = [actor.userId];
        if (q.notIn) {
            const { conversation } = await ConversationAccessService.open(q.notIn, actor);
            except.push(...(await ConversationParticipant.find({ conversationId: conversation._id }).distinct('userId')).map(String));
        }
        return withPresence(await ChatPeople.page(actor.companyId, among, { search: q.search ? buildSearchRegex(q.search) : null, page: q.page, limit: q.limit, except }));
    }

    /** Opens the channel of a unit or the direct chat with a person; creates it the first time. */
    static async open(actor: ChatActor, type: UnitType | 'DIRECT', id: string) {
        if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Not found');
        const [units, features, policy] = await Promise.all([ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId)]);
        if (!units.eligible) throw AppError.forbidden('You do not have access to this chat');
        if (!featureAllows(features, type)) throw new AppError('This kind of chat is not part of your organization\'s plan', 403, { code: 'FEATURE_NOT_AVAILABLE' });
        if (!policyAllows(policy, type)) throw AppError.forbidden('This kind of chat is switched off for your organization');

        if (type === 'DIRECT') {
            const uniqueKey = `DIRECT:${[actor.userId, id].sort().join(':')}`;
            const existing = await Conversation.findOne({ companyId: actor.companyId, uniqueKey }).select('_id');
            if (!(await ConversationAccessService.mayMessage(actor, id, policy))) {
                // An earlier chat stays readable; a new one needs permission.
                if (existing && (await ConversationParticipant.exists({ conversationId: existing._id, userId: actor.userId }))) return this.details(String(existing._id), actor);
                throw AppError.forbidden('You cannot send direct messages to this person');
            }
            const conversationId = existing ? String(existing._id) : await this.channel(actor, uniqueKey, { type });
            // Every time, so a chat that was interrupted while being created completes itself.
            await Promise.all([actor.userId, id].map((userId) =>
                ConversationParticipant.updateOne({ conversationId, userId }, { $setOnInsert: { joinedAt: new Date(), lastReadAt: new Date() } }, { upsert: true, setDefaultsOnInsert: false })
                    .catch((e: any) => { if (e?.code !== 11000) throw e; })));
            return this.details(conversationId, actor);
        }
        if (!mayOpenUnit(units, type, id) || !(await liveUnit(actor.companyId, type, id))) throw AppError.forbidden('You do not have access to this chat');
        return this.details(await this.channel(actor, `${type}:${id}`, { type, [FIELD[type]]: oid(id) }), actor);
    }

    /** One record per key, also when two people open it at the same moment. */
    private static async channel(actor: ChatActor, uniqueKey: string, fields: Record<string, unknown>): Promise<string> {
        const key = { companyId: oid(actor.companyId), uniqueKey };
        const create = () => Conversation.findOneAndUpdate(key, { $setOnInsert: { ...fields, createdBy: oid(actor.userId), lastMessage: null, lastMessageAt: new Date() } }, { upsert: true, returnDocument: 'after' }).select('_id').lean();
        const row: any = await create().catch((e: any) => { if (e?.code !== 11000) throw e; return create(); });
        return String(row._id);
    }

    // ── Groups ──────────────────────────────────────────────────────────────────

    static async createGroup(actor: ChatActor, input: { name: string; description?: string | null; imageFileId?: string | null; memberIds: string[]; postingPolicy?: PostingPolicy }) {
        const [units, features, policy] = await Promise.all([ChatPeople.units(actor), chatFeatures(actor.companyId), ChatPolicyService.get(actor.companyId)]);
        if (!features.groups) throw new AppError('Group chats are not part of your organization\'s plan', 403, { code: 'FEATURE_NOT_AVAILABLE' });
        if (!this.mayCreateGroups(units, policy)) throw AppError.forbidden('You are not allowed to create groups');
        const people = [...new Set(input.memberIds)].filter((id) => id !== actor.userId);
        if (people.length + 1 > policy.maxGroupMembers) throw AppError.badRequest(`A group can have at most ${policy.maxGroupMembers} members`);
        await this.assertAddable(actor, people, policy);
        const image = await this.ownImage(actor, input.imageFileId);
        await CompanySettingsService.getSettings(actor.companyId);

        const id = new Types.ObjectId();
        await mongoose.connection.transaction(async (session) => {
            if (features.groupLimit !== null) {
                // Written by every creation, so two at the same moment cannot both take the last place.
                await CompanySettings.updateOne({ companyId: actor.companyId }, { $set: { updatedAt: new Date() } }, { session });
                const used = await Conversation.countDocuments({ companyId: actor.companyId, type: 'CUSTOM_GROUP', archivedAt: null }).session(session);
                if (used >= features.groupLimit) throw new AppError(`Your plan includes ${features.groupLimit} group chats. Archive one or upgrade to create another.`, 403, { code: 'GROUP_LIMIT_REACHED' });
            }
            await Conversation.create([{
                _id: id, companyId: actor.companyId, type: 'CUSTOM_GROUP', name: input.name, description: input.description ?? undefined, imageFileId: image?._id,
                postingPolicy: input.postingPolicy ?? 'EVERYONE', createdBy: actor.userId,
            }] as any, { session });
            await ConversationParticipant.insertMany([{ conversationId: id, userId: actor.userId, role: 'ADMIN' }, ...people.map((userId) => ({ conversationId: id, userId, role: 'MEMBER' }))] as any, { session });
            await ConversationMemberEvent.insertMany([actor.userId, ...people].map((userId) => ({ conversationId: id, userId, actorId: actor.userId, event: 'ADDED' })), { session });
        });
        await this.linkImage(image, id);
        emitToPeople(getSocketServer(), actor.companyId, [actor.userId, ...people], 'conversation_updated', { conversationId: String(id), action: 'CREATED' });
        return this.details(String(id), actor);
    }

    private static async assertAddable(actor: ChatActor, ids: string[], policy: StoredChatPolicy): Promise<void> {
        if (!ids.length) return;
        const [active, reachable] = await Promise.all([ChatPeople.active(actor.companyId, ids), ConversationAccessService.reachable(actor, policy, 'GROUP')]);
        // The same words for "unknown" and "not allowed": the answer must not reveal who exists elsewhere.
        if (!ids.every((id) => active.has(id) && (!reachable || reachable.has(id)))) throw AppError.forbidden('You cannot add one or more of these people');
    }

    private static async ownImage(actor: ChatActor, fileId?: string | null) {
        if (!fileId) return null;
        const file: any = await FileModel.findOne({ _id: fileId, companyId: actor.companyId, uploadedBy: actor.userId, deletedAt: null });
        if (!file || file.contextId || !String(file.mimeType).startsWith('image/')) throw AppError.badRequest('Choose a picture you uploaded');
        return file;
    }
    /** Ties the picture to the group, so only its members can open it. */
    private static async linkImage(file: any, conversationId: Types.ObjectId) {
        if (file) await FileModel.updateOne({ _id: file._id }, { $set: { contextType: 'MESSAGE', contextId: conversationId } });
    }

    /** Name, description and picture of a group; who may write, also in a channel. */
    static async update(conversationId: string, actor: ChatActor, input: { name?: string; description?: string | null; imageFileId?: string | null; postingPolicy?: PostingPolicy }) {
        const { conversation, access } = await ConversationAccessService.open(conversationId, actor);
        if (!access.canManage) throw AppError.forbidden('Only those who manage this chat can change it');
        const { postingPolicy, ...own } = input;
        if (access.type !== 'CUSTOM_GROUP' && Object.keys(own).length) throw AppError.badRequest('This chat takes its name from the project, department or team');
        const image = await this.ownImage(actor, own.imageFileId);
        const set: any = { ...(postingPolicy ? { postingPolicy } : {}), ...(own.name ? { name: own.name } : {}), ...(own.description !== undefined ? { description: own.description ?? '' } : {}), ...(own.imageFileId !== undefined ? { imageFileId: image?._id ?? null } : {}) };
        await Conversation.updateOne({ _id: conversation._id }, { $set: set });
        await this.linkImage(image, conversation._id);
        await this.changed(conversation, 'UPDATED');
        return this.details(conversationId, actor);
    }

    private static changed(conversation: any, action: string, io: Server | null = getSocketServer()) {
        return emitToConversation(io, conversation, 'conversation_updated', { conversationId: String(conversation._id), action });
    }

    /**
     * A group, for those who manage it. Company Admins may organize any group of the organization
     * (members, roles, archive), without reading it or joining it by themselves.
     */
    private static async group(conversationId: string, actor: ChatActor) {
        const conversation: any = Types.ObjectId.isValid(conversationId) ? await Conversation.findOne({ _id: conversationId, companyId: actor.companyId, type: 'CUSTOM_GROUP', archivedAt: null }) : null;
        const units = await ChatPeople.units(actor);
        const own: any = conversation && units.eligible ? await ConversationParticipant.findOne({ conversationId, userId: actor.userId }).lean() : null;
        if (!conversation || (!own && !units.isAdmin)) throw AppError.notFound('Group not found');
        if (!(await chatFeatures(actor.companyId)).groups && !units.isAdmin) throw AppError.forbidden('Group chats are not part of your organization\'s plan');
        return { conversation, own, isAdmin: units.isAdmin, manages: own?.role === 'ADMIN' };
    }

    static async members(conversationId: string, actor: ChatActor, q: Page & { search?: string }) {
        let conversation: any;
        try {
            ({ conversation } = await ConversationAccessService.open(conversationId, actor));
        } catch (error: any) {
            if (error?.message !== 'FORBIDDEN_CONVERSATION_ACCESS') throw error;
            // A Company Admin who organizes the group; for anyone else the refusal stands.
            ({ conversation } = await this.group(conversationId, actor).catch(() => { throw error; }));
        }
        const rows: any[] = isUnitType(conversation.type) ? [] : await ConversationParticipant.find({ conversationId: conversation._id }).lean();
        const ids = isUnitType(conversation.type) ? await ChatPeople.membersOf(actor.companyId, conversation.type, unitIdOf(conversation)) : rows.map((r) => String(r.userId));
        const role = new Map(rows.map((r) => [String(r.userId), r]));
        const page = withPresence(await ChatPeople.page(actor.companyId, ids, { search: q.search ? buildSearchRegex(q.search) : null, page: q.page, limit: q.limit }));
        return { ...page, items: page.items.map((p) => ({ ...p, role: role.get(p.userId)?.role ?? 'MEMBER', joinedAt: role.get(p.userId)?.joinedAt ?? null })) };
    }

    static async addMembers(conversationId: string, actor: ChatActor, userIds: string[]) {
        const { conversation, manages } = await this.group(conversationId, actor);
        if (!manages) throw AppError.forbidden('Only group admins can add people');
        const policy = await ChatPolicyService.get(actor.companyId);
        const wanted = [...new Set(userIds)];
        await this.assertAddable(actor, wanted, policy);
        let added: string[] = [];
        await this.change(conversation, async (session) => {
            const current = (await ConversationParticipant.find({ conversationId: conversation._id }).session(session).distinct('userId')).map(String);
            added = wanted.filter((id) => !current.includes(id));
            if (current.length + added.length > policy.maxGroupMembers) throw AppError.badRequest(`A group can have at most ${policy.maxGroupMembers} members`);
            if (added.length) await ConversationParticipant.insertMany(added.map((userId) => ({ conversationId: conversation._id, userId, role: 'MEMBER' })) as any, { session });
            await this.record(conversation, added, actor, 'ADDED', session);
        });
        await this.changed(conversation, 'MEMBERS');
        return { added };
    }

    /** Runs a membership change. Changes to one group wait for each other, so limits and "last admin" hold. */
    private static async change(conversation: any, work: (session: mongoose.ClientSession) => Promise<void>) {
        await mongoose.connection.transaction(async (session) => {
            const { matchedCount } = await Conversation.updateOne({ _id: conversation._id, archivedAt: null }, { $set: { updatedAt: new Date() } }, { session });
            if (!matchedCount) throw AppError.notFound('Group not found');
            await work(session);
        });
    }
    private static async record(conversation: any, userIds: string[], actor: ChatActor, event: MemberEvent, session: mongoose.ClientSession) {
        if (userIds.length) await ConversationMemberEvent.insertMany(userIds.map((userId) => ({ conversationId: conversation._id, userId, actorId: actor.userId, event })), { session });
    }

    /** Removes somebody, or leaves when it is oneself. */
    static async removeMember(conversationId: string, actor: ChatActor, userId: string) {
        const { conversation, own, manages, isAdmin } = await this.group(conversationId, actor);
        const leaving = userId === actor.userId;
        if (leaving ? !own : !manages && !isAdmin) throw AppError.forbidden('Only group admins can remove people');
        await this.change(conversation, async (session) => {
            const { deletedCount } = await ConversationParticipant.deleteOne({ conversationId: conversation._id, userId }).session(session);
            if (!deletedCount) throw AppError.notFound('This person is not in the group');
            await this.record(conversation, [userId], actor, leaving ? 'LEFT' : 'REMOVED', session);
            const rest: any[] = await ConversationParticipant.find({ conversationId: conversation._id }).sort({ joinedAt: 1, _id: 1 }).session(session).lean();
            const active = await ChatPeople.active(actor.companyId, rest.map((r) => r.userId));
            const staying = rest.filter((r) => active.has(String(r.userId)));
            if (!staying.length) await Conversation.updateOne({ _id: conversation._id }, { $set: { archivedAt: new Date(), archivedBy: actor.userId } }, { session });
            else if (!staying.some((r) => r.role === 'ADMIN')) {
                // A group always has somebody who can manage it: the member who has been there longest.
                await ConversationParticipant.updateOne({ _id: staying[0]._id }, { $set: { role: 'ADMIN' } }, { session });
                await this.record(conversation, [String(staying[0].userId)], actor, 'MADE_ADMIN', session);
            }
        });
        emitToPeople(getSocketServer(), actor.companyId, [userId], 'conversation_updated', { conversationId, action: 'REMOVED' });
        await this.changed(conversation, 'MEMBERS');
    }

    static async setRole(conversationId: string, actor: ChatActor, userId: string, role: 'ADMIN' | 'MEMBER') {
        const { conversation, manages, isAdmin } = await this.group(conversationId, actor);
        if (!manages && !isAdmin) throw AppError.forbidden('Only group admins can change roles');
        await this.change(conversation, async (session) => {
            const before: any = await ConversationParticipant.findOneAndUpdate({ conversationId: conversation._id, userId }, { $set: { role } }, { session, returnDocument: 'before' }).lean();
            if (!before) throw AppError.notFound('This person is not in the group');
            if (before.role === role) return;
            if (role === 'MEMBER' && !(await ConversationParticipant.exists({ conversationId: conversation._id, role: 'ADMIN' }).session(session))) throw AppError.badRequest('A group needs at least one admin');
            await this.record(conversation, [userId], actor, role === 'ADMIN' ? 'MADE_ADMIN' : 'MADE_MEMBER', session);
        });
        await this.changed(conversation, 'MEMBERS');
    }

    /** Closes a group for everyone. Its messages are kept, but nobody can open it any more. */
    static async archiveGroup(conversationId: string, actor: ChatActor) {
        const { conversation, manages, isAdmin } = await this.group(conversationId, actor);
        if (!manages && !isAdmin) throw AppError.forbidden('Only group admins can archive the group');
        const audience = await ConversationAccessService.audience(conversation);
        await Conversation.updateOne({ _id: conversation._id }, { $set: { archivedAt: new Date(), archivedBy: actor.userId } });
        emitToPeople(getSocketServer(), actor.companyId, audience.members, 'conversation_updated', { conversationId, action: 'REMOVED' });
        await AuditLogService.log({
            action: AuditAction.CHAT_GROUP_ARCHIVED, actorId: actor.userId, companyId: actor.companyId,
            description: `Archived the group "${conversation.name}"`, metadata: { conversationId, members: audience.members.length },
        });
    }

    /** Who joined and left, newest first. */
    static async history(conversationId: string, actor: ChatActor, p: Page) {
        const { conversation } = await this.group(conversationId, actor);
        const [rows, total] = await Promise.all([
            ConversationMemberEvent.find({ conversationId: conversation._id }).sort({ createdAt: -1, _id: -1 }).skip((p.page - 1) * p.limit).limit(p.limit).lean(),
            ConversationMemberEvent.countDocuments({ conversationId: conversation._id }),
        ]);
        const people = await ChatPeople.describe(actor.companyId, rows.flatMap((r) => [r.userId, r.actorId]));
        const name = (id: unknown) => people.get(String(id))?.name ?? 'Former member';
        return { items: rows.map((r: any) => ({ id: String(r._id), event: r.event, userId: String(r.userId), name: name(r.userId), by: name(r.actorId), at: r.createdAt })), pagination: pagination(total, p) };
    }

    /** Every group of the organization for its Company Admins: names and sizes, never messages. */
    static async allGroups(actor: ChatActor, q: Page & { search?: string }) {
        if (!(await ChatPeople.units(actor)).isAdmin) throw AppError.forbidden('Only Company Admins can see all groups');
        const filter: any = { companyId: oid(actor.companyId), type: 'CUSTOM_GROUP', archivedAt: null, ...(q.search ? { name: buildSearchRegex(q.search) } : {}) };
        const [rows, total] = await Promise.all([
            Conversation.find(filter).select('name description createdBy createdAt lastMessageAt').sort({ lastMessageAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
            Conversation.countDocuments(filter),
        ]);
        const [counts, people] = await Promise.all([
            ConversationParticipant.aggregate([{ $match: { conversationId: { $in: rows.map((r) => r._id) } } }, { $group: { _id: '$conversationId', n: { $sum: 1 } } }]),
            ChatPeople.describe(actor.companyId, rows.map((r) => r.createdBy).filter(Boolean)),
        ]);
        const size = new Map(counts.map((c: any) => [String(c._id), c.n]));
        return {
            items: rows.map((r: any) => ({ conversationId: String(r._id), name: r.name, description: r.description ?? null, memberCount: size.get(String(r._id)) ?? 0, createdBy: people.get(String(r.createdBy))?.name ?? 'Former member', createdAt: r.createdAt, lastMessageAt: r.lastMessageAt })),
            pagination: pagination(total, q),
        };
    }

    // ── In a conversation ───────────────────────────────────────────────────────

    static async search(conversationId: string, actor: ChatActor, q: string) {
        const { conversation, access } = await ConversationAccessService.open(conversationId, actor);
        const rows: any[] = await Message.find({
            conversationId: conversation._id, deletedAt: null, text: buildSearchRegex(q), ...(access.visibleFrom ? { createdAt: { $gte: access.visibleFrom } } : {}),
        }).sort({ createdAt: -1 }).limit(50).maxTimeMS(5000).select('text messageType senderId createdAt').populate('senderId', 'name avatar').lean();
        return rows;
    }

    static async mute(conversationId: string, actor: ChatActor, muted: boolean) {
        const { conversation, access } = await ConversationAccessService.open(conversationId, actor);
        if (access.type === 'PRIVATE') throw AppError.badRequest('Project chats cannot be muted');
        const key = { conversationId: conversation._id, userId: actor.userId };
        if (isUnitType(access.type)) await ConversationReadState.updateOne(key, { $set: { muted } }, { upsert: true });
        else await ConversationParticipant.updateOne(key, { $set: { muted } });
        return { muted };
    }

    static async read(conversationId: string, actor: ChatActor) {
        const { conversation } = await ConversationAccessService.open(conversationId, actor);
        await markConversationRead(conversation, actor.userId);
        emitToPeople(getSocketServer(), actor.companyId, [actor.userId], 'unread_count_update', { conversationId, unreadCount: 0 });
    }

    /** The organization's chat settings, with what its plan includes. */
    static async policy(actor: ChatActor) {
        if (!(await ChatPeople.units(actor)).isAdmin) throw AppError.forbidden('Only Company Admins can manage chat settings');
        const [policy, features, groupsInUse] = await Promise.all([
            ChatPolicyService.get(actor.companyId), chatFeatures(actor.companyId), Conversation.countDocuments({ companyId: actor.companyId, type: 'CUSTOM_GROUP', archivedAt: null }),
        ]);
        return { policy, features, groupsInUse };
    }
}
