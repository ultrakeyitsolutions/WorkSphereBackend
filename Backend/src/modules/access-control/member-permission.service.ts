/**
 * Per-member permissions (PR 7, rule: member-permissions).
 *
 * Not another permission system: the effective permissions are the existing ones
 * (computeEffectivePermissions: company role + default-on + granted − revoked), read in the
 * company of the session through ProjectAccessService.actor. This file only connects the
 * permissions that were stored but not checked, and guards how they are edited:
 *
 *   QUICK_MEETING_CREATE   every quick-meeting creation (calendar quick meeting, instant meeting,
 *                          meeting request). Off: not checked (as before). Enforce: a member an
 *                          admin switched it off for is refused.
 *   editing permissions    grants and revokes are stored on the account, so they apply in every
 *                          company the person belongs to (company-specific storage: PR 9). Enforce:
 *                          refused for people who belong to more than one company.
 *
 * LIVE_MONITORING_READ and USER_REVIEW_READ are not connected here: for members, Module Access
 * decides those screens; a second switch for the same action would contradict it.
 */
import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import { AuthenticatedRequest } from '../auth/auth.types';
import { sendError } from '../../utils/response';
import { applyRule, getRuleMode, RuleMode } from './access-rules';
import { ProjectAccessService } from './project-access.service';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { AccessControlService } from './access-control.service';
import { decideThroughEngine } from './access-engine-rollout';
import { allow, deny } from './access-decision';
import { SWITCHED_OFF_MESSAGE, switchesOn, switchOf } from './access-switches';

export const MEMBER_PERMISSIONS_RULE = 'member-permissions' as const;

const REFUSALS: Record<string, string> = {
    QUICK_MEETING_CREATE: 'Forbidden: Your administrator has turned off creating quick meetings for you',
};

export class MemberPermissionService {
    static mode(): RuleMode {
        return getRuleMode(MEMBER_PERMISSIONS_RULE);
    }

    /** Whether this person holds `permission` in the company of the session (admins: yes). */
    static async holds(user: { userId: string; companyId?: unknown; role?: string }, permission: string): Promise<boolean> {
        const actor = await ProjectAccessService.actor(user as any);
        if (actor.isAdmin) return true;
        return actor.hasAccess && actor.effective.has(permission);
    }

    /** The person's On / Off switch for `permission` is off (access-switches.ts); false until the company starts the switches. */
    private static async isSwitchedOff(user: any, permission: string): Promise<boolean> {
        return await switchesOn(user.companyId) && switchOf(await ProjectAccessService.actor(user), permission) === 'OFF';
    }

    /** Which of `permissions` are switched off for this person: their screens hide those buttons. Empty until the company uses the switches. */
    static async switchedOffAmong(user: any, permissions: string[]): Promise<string[]> {
        if (!await switchesOn(user.companyId)) return [];
        const actor = await ProjectAccessService.actor(user);
        return permissions.filter((permission) => switchOf(actor, permission) === 'OFF');
    }

    /** Route guard for an action that only an On / Off switch controls. */
    static requireSwitch(permission: string) {
        return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
            try {
                if (req.user && await this.isSwitchedOff(req.user, permission)) {
                    return sendError(res, SWITCHED_OFF_MESSAGE, 403, { code: 'SWITCHED_OFF' } as any);
                }
                return next();
            } catch (error) {
                return next(error);
            }
        };
    }

    /** Route guard for a member permission that was stored but not checked before PR 7. */
    static require(permission: string) {
        return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
            if (!req.user) return next();
            // The company's On / Off switches apply whatever the rule's mode (access-switches.ts).
            try {
                if (await this.isSwitchedOff(req.user, permission)) {
                    return sendError(res, SWITCHED_OFF_MESSAGE, 403, { code: 'SWITCHED_OFF' } as any);
                }
            } catch (error) {
                return next(error);
            }
            if (this.mode() === 'off') return next();
            let allowed = true;
            try {
                // Whether the permission is held, through the access engine (rule access-engine);
                // applying this rule and its logging stays here, once.
                const user = req.user as any;
                const decision = await decideThroughEngine(
                    'MemberPermissionService.require',
                    user,
                    async () => (await this.holds(user, permission))
                        ? allow({ layer: 'PERMISSION', policy: 'MEMBER_PERMISSION', permission })
                        : deny('MISSING_PERMISSION', { layer: 'PERMISSION', policy: 'MEMBER_PERMISSION', permission }),
                    () => AccessControlService.decideMemberPermissionHeld(user, permission)
                );
                allowed = decision.allowed;
            } catch {
                // A failed lookup must not lock everyone out in shadow; enforce refuses.
                allowed = this.mode() !== 'enforce';
            }
            if (!applyRule(MEMBER_PERMISSIONS_RULE, allowed, {
                reason: `${permission}_NOT_HELD`, userId: req.user.userId, companyId: req.user.companyId,
            })) {
                return sendError(res, REFUSALS[permission] || `Forbidden: Missing permission ${permission}`, 403);
            }
            return next();
        };
    }

    /**
     * People whose permission changes would also apply in another company (account-level storage).
     * @returns the ids among `userIds` that belong to more than one company.
     */
    static async sharedAcrossCompanies(userIds: string[]): Promise<Set<string>> {
        const ids = userIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
        if (ids.length === 0) return new Set();
        const rows = await CompanyMember.aggregate([
            // Any membership, active or not: account-level grants apply there too if it is restored.
            { $match: { userId: { $in: ids } } },
            { $group: { _id: '$userId', companies: { $addToSet: '$companyId' } } },
            { $match: { 'companies.1': { $exists: true } } },
        ]);
        return new Set(rows.map((row: any) => String(row._id)));
    }
}
