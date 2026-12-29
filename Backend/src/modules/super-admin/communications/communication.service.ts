/**
 * Chat across organizations for the platform team: who has which add-on, how much it is used, and the
 * chat settings of one organization. Numbers and settings only: messages, attachments and the names of
 * the people who talk to each other are never read here.
 */
import { AppError } from '../../../utils/AppError';
import { buildSearchRegex } from '../../../utils/regex';
import { chatFeatures } from '../../chat/chat-features';
import { ChatPolicyService, type StoredChatPolicy } from '../../chat/chat-policy';
import { CONVERSATION_TYPES, type ConversationType } from '../../chat/chat.types';
import { Conversation } from '../../chat/conversation.model';
import { Message } from '../../chat/message.model';
import { CompanySettings } from '../../companyadmin/settings/company-settings.model';
import { FeatureAccessService } from '../../companyadmin/settings/feature-access.service';
import { Company } from '../companies/company.model';
import { FeatureOverrideService } from '../feature-overrides/feature-override.service';
import { Feature } from '../features/features.model';
import { PlanFeature } from '../plan-features/plan-features.model';
import { Plan } from '../plans/plans.model';
import { objectId, paged } from '../shared/parse-body';

const DAY = 24 * 60 * 60 * 1000;
export const CHAT_FEATURE_KEYS = ['CHAT', 'DIRECT_MESSAGES', 'ORGANIZATION_CHAT', 'CHAT_GROUPS'];
type Counts = Record<ConversationType, number>;
const counts = (rows: { type: ConversationType; n: number }[]): Counts =>
    Object.fromEntries(CONVERSATION_TYPES.map((type) => [type, rows.filter((r) => r.type === type).reduce((sum, r) => sum + r.n, 0)])) as Counts;

export class CommunicationService {
    static async overview() {
        const since = new Date(Date.now() - 7 * DAY);
        const [byType, activeCompanies, activeConversations, messages, features, plans, lockedCompanies] = await Promise.all([
            Conversation.aggregate([{ $match: { archivedAt: null } }, { $group: { _id: '$type', n: { $sum: 1 } } }]),
            Conversation.find({ lastMessageAt: { $gte: since }, lastMessage: { $ne: null } }).distinct('companyId'),
            Conversation.countDocuments({ lastMessageAt: { $gte: since }, lastMessage: { $ne: null } }),
            Message.estimatedDocumentCount(),
            Feature.find({ key: { $in: CHAT_FEATURE_KEYS } }).select('key name description isActive').lean(),
            Plan.find({}).select('name').lean(),
            CompanySettings.countDocuments({ 'communication.locked': true }),
        ]);
        const settings = await PlanFeature.find({ featureId: { $in: features.map((f) => f._id) }, enabled: true }).select('planId featureId limitType value').lean();
        const plan = new Map(plans.map((p: any) => [String(p._id), p.name as string]));
        return {
            conversations: counts(byType.map((r: any) => ({ type: r._id, n: r.n }))), messages, activeConversations, activeCompanies: activeCompanies.length, lockedCompanies,
            addOns: CHAT_FEATURE_KEYS.flatMap((key) => features.filter((f: any) => f.key === key)).map((f: any) => ({
                key: f.key, name: f.name, description: f.description, isActive: f.isActive,
                plans: settings.filter((s: any) => String(s.featureId) === String(f._id) && plan.has(String(s.planId)))
                    .map((s: any) => ({ name: plan.get(String(s.planId)), limit: s.limitType === 'LIMITED' ? s.value : null })),
            })),
        };
    }

    static async companies(q: { search?: string; page: number; limit: number; skip: number }) {
        const filter: any = { status: { $ne: 'DELETED' }, ...(q.search ? { name: buildSearchRegex(q.search) } : {}) };
        const [companies, total] = await Promise.all([Company.find(filter).select('name status').sort({ name: 1, _id: 1 }).skip(q.skip).limit(q.limit).lean(), Company.countDocuments(filter)]);
        const usage = await this.usage(companies.map((c) => c._id));
        const items = await Promise.all(companies.map(async (c: any) => {
            const id = String(c._id);
            const [chat, features, policy] = await Promise.all([FeatureAccessService.checkAccess(id, 'enableChat'), chatFeatures(id), ChatPolicyService.get(id)]);
            return { companyId: id, name: c.name, status: c.status, chatEnabled: chat.allowed, features, locked: policy.locked, ...usage(id) };
        }));
        return paged(items, total, q);
    }

    private static async usage(companyIds: any[]) {
        const rows: any[] = await Conversation.aggregate([
            { $match: { companyId: { $in: companyIds }, archivedAt: null } },
            { $group: { _id: { company: '$companyId', type: '$type' }, n: { $sum: 1 }, last: { $max: { $cond: [{ $ifNull: ['$lastMessage', false] }, '$lastMessageAt', null] } } } },
        ]);
        return (id: string) => {
            const own = rows.filter((r) => String(r._id.company) === id);
            const last = Math.max(0, ...own.map((r) => (r.last ? +new Date(r.last) : 0)));
            return { conversations: counts(own.map((r) => ({ type: r._id.type, n: r.n }))), lastActivityAt: last ? new Date(last) : null };
        };
    }

    static async company(companyId: string) {
        const id = objectId(companyId, 'Company');
        const company: any = await Company.findOne({ _id: id, status: { $ne: 'DELETED' } }).select('name status').lean();
        if (!company) throw AppError.notFound('Company not found');
        const since = new Date(Date.now() - 30 * DAY);
        const [usage, chat, features, policy, exceptions, recent] = await Promise.all([
            this.usage([company._id]), FeatureAccessService.checkAccess(id, 'enableChat'), chatFeatures(id), ChatPolicyService.get(id), FeatureOverrideService.list(id),
            Conversation.find({ companyId: id, lastMessageAt: { $gte: since } }).distinct('_id'),
        ]);
        const [activity] = recent.length ? await Message.aggregate([
            { $match: { conversationId: { $in: recent }, createdAt: { $gte: since } } },
            { $group: { _id: '$senderId', n: { $sum: 1 }, files: { $sum: { $cond: [{ $ifNull: ['$fileId', false] }, 1, 0] } } } },
            { $group: { _id: null, people: { $sum: 1 }, messages: { $sum: '$n' }, attachments: { $sum: '$files' } } },
        ]) : [];
        return {
            companyId: id, name: company.name, status: company.status, chatEnabled: chat.allowed, chatMessage: chat.allowed ? null : chat.message ?? null, features, policy,
            ...usage(id), last30Days: { messages: activity?.messages ?? 0, people: activity?.people ?? 0, attachments: activity?.attachments ?? 0 },
            planName: exceptions.planName, planRunning: exceptions.planRunning,
            addOns: CHAT_FEATURE_KEYS.flatMap((key) => exceptions.features.filter((f) => f.key === key)),
        };
    }

    static async updatePolicy(companyId: string, changes: Partial<StoredChatPolicy>, actorId: string) {
        const { companyId: id } = await this.company(companyId);
        await ChatPolicyService.update(id, changes, { userId: actorId, platform: true });
        return this.company(id);
    }
}
