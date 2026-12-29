/** How an organization uses chat: set by its Company Admins, or by the Super Admin, who can also lock it. */
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { CompanySettings } from '../companyadmin/settings/company-settings.model';
import { CompanySettingsService } from '../companyadmin/settings/company-settings.service';
import type { ConversationType } from './chat.types';

export const DIRECT_MESSAGE_RULES = ['EVERYONE', 'SHARED_UNITS', 'OFF'] as const;
export const GROUP_CREATORS = ['EVERYONE', 'LEADERS', 'ADMINS'] as const;

export interface ChatPolicy {
    /** SHARED_UNITS: people in the same project, department or team, and Company Admins. */
    directMessages: (typeof DIRECT_MESSAGE_RULES)[number];
    groupCreators: (typeof GROUP_CREATORS)[number];
    projectChannels: boolean;
    departmentChannels: boolean;
    teamChannels: boolean;
    operatorsManageTeams: boolean;
    newMembersSeeHistory: boolean;
    maxGroupMembers: number;
}
export type StoredChatPolicy = ChatPolicy & { locked: boolean };

export const DEFAULT_CHAT_POLICY: StoredChatPolicy = {
    directMessages: 'SHARED_UNITS', groupCreators: 'EVERYONE', projectChannels: true, departmentChannels: true, teamChannels: true,
    operatorsManageTeams: true, newMembersSeeHistory: true, maxGroupMembers: 100, locked: false,
};

const policyFields = {
    directMessages: z.enum(DIRECT_MESSAGE_RULES), groupCreators: z.enum(GROUP_CREATORS),
    projectChannels: z.boolean(), departmentChannels: z.boolean(), teamChannels: z.boolean(),
    operatorsManageTeams: z.boolean(), newMembersSeeHistory: z.boolean(),
    maxGroupMembers: z.number().int('Enter a whole number').min(2, 'A group needs at least 2 members').max(1000, 'A group can have at most 1000 members'),
};
export const chatPolicySchema = z.object(policyFields).partial().strict();
export const platformChatPolicySchema = z.object({ ...policyFields, locked: z.boolean() }).partial().strict();

export const policyAllows = (p: ChatPolicy, type: ConversationType): boolean =>
    type === 'PROJECT' ? p.projectChannels : type === 'DEPARTMENT' ? p.departmentChannels : type === 'TEAM' ? p.teamChannels : true;

export class ChatPolicyService {
    static async get(companyId: string): Promise<StoredChatPolicy> {
        const settings: any = await CompanySettings.findOne({ companyId }).select('communication').lean();
        return { ...DEFAULT_CHAT_POLICY, ...(settings?.communication ?? {}) };
    }

    static async update(companyId: string, changes: Partial<StoredChatPolicy>, actor: { userId: string; platform: boolean }): Promise<StoredChatPolicy> {
        const before = await this.get(companyId);
        if (before.locked && !actor.platform) throw AppError.forbidden('These settings are managed by the platform. Contact support to change them.');
        await CompanySettingsService.getSettings(companyId); // creates the settings record when missing
        const set = Object.fromEntries(Object.entries(changes).map(([k, v]) => [`communication.${k}`, v]));
        if (Object.keys(set).length) {
            await CompanySettings.updateOne({ companyId }, { $set: { ...set, updatedBy: new Types.ObjectId(actor.userId) } }, { runValidators: true });
        }
        const after = await this.get(companyId);
        await AuditLogService.log({
            action: AuditAction.CHAT_POLICY_UPDATED, actorId: actor.userId, companyId,
            description: `${actor.platform ? 'Super Admin changed' : 'Changed'} the chat settings`, metadata: { before, after },
        });
        return after;
    }
}
