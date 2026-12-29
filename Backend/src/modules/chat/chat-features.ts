/**
 * Chat add-ons as plan features. CHAT opens the module (project chats and project channels); these
 * three are sold and switched on their own in Super Admin > Plans, or for one company as an exception.
 * The key names avoid TEAM, USER, PROJECT...: the older plan lookup matches keys by partial text.
 */
import mongoose from 'mongoose';
import { EntitlementService } from '../../services/entitlement.service';
import { isOrganizationFoundationEnabled } from '../organization/organization-rollout';
import { Feature } from '../super-admin/features/features.model';
import { PlanFeature } from '../super-admin/plan-features/plan-features.model';
import { Plan } from '../super-admin/plans/plans.model';
import type { ConversationType } from './chat.types';

export const DIRECT_MESSAGES = 'DIRECT_MESSAGES';
export const ORGANIZATION_CHAT = 'ORGANIZATION_CHAT';
export const CHAT_GROUPS = 'CHAT_GROUPS';

type PlanSetting = { enabled: boolean; limitType: 'NONE' | 'LIMITED' | 'UNLIMITED'; value: number | null };
const ON: PlanSetting = { enabled: true, limitType: 'NONE', value: null };
const OFF: PlanSetting = { enabled: false, limitType: 'NONE', value: null };

export const CHAT_ADDON_FEATURES = [
    {
        key: DIRECT_MESSAGES, name: 'Direct Messages', category: 'communication', type: 'BOOLEAN' as const, unit: 'NONE' as const,
        description: 'One-to-one chats between members of the organization, outside projects',
        initial: (_paid: boolean) => ON,
    },
    {
        key: ORGANIZATION_CHAT, name: 'Department and Team Chat', category: 'communication', type: 'BOOLEAN' as const, unit: 'NONE' as const,
        description: 'A chat channel for every department and every team',
        initial: (paid: boolean) => (paid ? ON : OFF),
    },
    {
        key: CHAT_GROUPS, name: 'Group Chats', category: 'communication', type: 'LIMIT' as const, unit: 'COUNT' as const,
        description: 'Number of custom group chats an organization can have at the same time',
        initial: (paid: boolean): PlanSetting => (paid ? { enabled: true, limitType: 'UNLIMITED', value: null } : { enabled: true, limitType: 'LIMITED', value: 3 }),
    },
];

/**
 * Creates the add-ons the first time and sets them on the plans that include chat. A feature that
 * exists is left alone, plans too: a missing setting is the Super Admin's choice.
 */
export async function ensureChatFeatures(): Promise<number> {
    const missing: typeof CHAT_ADDON_FEATURES = [];
    for (const f of CHAT_ADDON_FEATURES) if (!(await Feature.exists({ key: f.key }))) missing.push(f);
    if (!missing.length) return 0;
    const chat: any = await Feature.findOne({ key: 'CHAT' }).select('_id').lean();
    const withChat = chat ? await PlanFeature.find({ featureId: chat._id, enabled: true }).distinct('planId') : [];
    const plans: any[] = await Plan.find({ _id: { $in: withChat } }).select('price').lean();
    // Together or not at all: a feature without its plan settings would never be completed later.
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            const created: any[] = await Feature.create(missing.map(({ initial: _initial, ...definition }) => ({ ...definition, isActive: true })) as any, { session, ordered: true });
            const settings = created.flatMap((feature, i) => plans.map((plan) => ({ planId: plan._id, featureId: feature._id, ...missing[i].initial(Number(plan.price) > 0) })));
            if (settings.length) await PlanFeature.insertMany(settings, { session });
        });
    } catch (err: any) {
        if (err?.code === 11000) return 0; // another server created them at the same moment
        throw err;
    } finally {
        await session.endSession();
    }
    EntitlementService.clearAllCache();
    return missing.length;
}

export interface ChatFeatures {
    direct: boolean;
    teams: boolean;
    departments: boolean;
    groups: boolean;
    /** null: no limit. */
    groupLimit: number | null;
}

export async function chatFeatures(companyId: string): Promise<ChatFeatures> {
    const [direct, units, groups] = await Promise.all([
        EntitlementService.hasFeature(companyId, DIRECT_MESSAGES),
        EntitlementService.hasFeature(companyId, ORGANIZATION_CHAT),
        EntitlementService.getEntitlementDetails(companyId, CHAT_GROUPS, { cached: true }),
    ]);
    return {
        direct, teams: units, departments: units && isOrganizationFoundationEnabled(companyId),
        groups: groups.enabled, groupLimit: !groups.enabled ? 0 : groups.limitType === 'LIMITED' ? groups.value ?? 0 : null,
    };
}

export const featureAllows = (f: ChatFeatures, type: ConversationType): boolean =>
    ({ PRIVATE: true, PROJECT: true, DEPARTMENT: f.departments, TEAM: f.teams, DIRECT: f.direct, CUSTOM_GROUP: f.groups })[type];
