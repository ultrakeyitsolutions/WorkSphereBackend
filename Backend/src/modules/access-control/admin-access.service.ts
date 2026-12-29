/**
 * Who may use administrative endpoints in a company (rule: admin-endpoints).
 *
 * Not another permission system: the person's role in the company comes from
 * CompanyActorService (rule company-role's resolver), a manager's people from
 * TeamAccessService, and a Team Lead's authorization from the manager permissions an
 * admin saved for them. This file only combines them and applies the rule:
 *
 *   off      today's behaviour, nothing is looked up
 *   shadow   today's behaviour; a different result is logged
 *   enforce  the result here decides
 *
 * Department permissions can be added in `reviewScope` (another source of people a
 * reviewer may see) without changing the endpoints that use it.
 */
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { AppError } from '../../utils/AppError';
import { isAdminRoleName } from '../permissions/effective-permissions';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';
import { ManagerPermission } from '../manager/models/manager-permission.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { Team } from '../teams/team.model';
import { CompanyActorService } from './actor.service';
import { applyRule, getRuleMode, noteRuleDifference, RuleMode } from './access-rules';

const RULE = 'admin-endpoints' as const;

/** The manager permission that opens other people's status updates (default for managers). */
export const STATUS_REVIEW_PERMISSION: string = MANAGER_PERMISSIONS.REPORTS_TEAM_VIEW;

/** Member type of people outside the organization. */
const CLIENT_MEMBER_TYPE = 'CLIENT';
const MANAGER_ROLE = 'MANAGER';

/** The fields of `req.user` used here. */
export interface SessionUser {
    userId: string;
    companyId?: string;
    role?: string;
}

/** Whose status updates someone may review. */
export type ReviewScope =
    | { kind: 'company' }
    /** The people in their scope; their own updates are always theirs to see. */
    | { kind: 'team'; employeeIds: string[]; source: 'MANAGER_SCOPE' | 'TEAM_LEAD' }
    | { kind: 'none'; reason: string };

const NONE = (reason: string): ReviewScope => ({ kind: 'none', reason });
const upper = (value: unknown): string => String(value || '').toUpperCase();

export class AdminAccessService {
    static mode(): RuleMode {
        return getRuleMode(RULE);
    }

    /**
     * Company Admin of the session's company: the session role says admin AND the role is
     * held in this company (an admin of another company is only a member here). Super
     * Admins count as admins. Impersonation sessions are checked as the person impersonated.
     */
    static async isCompanyAdmin(user: SessionUser): Promise<boolean> {
        if (upper(user.role) === 'SUPER_ADMIN') return true;
        if (!isAdminRoleName(user.role) || !user.companyId) return false;
        const actor = await CompanyActorService.resolveById(user.userId, String(user.companyId));
        return !!actor?.hasAccess && isAdminRoleName(actor.role);
    }

    /**
     * For endpoints only Company Admins may use. Off: nothing happens. Shadow: a non-admin
     * is logged and continues. Enforce: a non-admin is refused with 403.
     */
    static async requireCompanyAdmin(
        user: SessionUser,
        context: { reason: string; resourceType: string },
        message = 'Only company admins can do this.'
    ): Promise<void> {
        if (this.mode() === 'off') return;
        const allowed = await this.guarded(() => this.isCompanyAdmin(user), true);
        if (!applyRule(RULE, allowed, { ...context, userId: user.userId, companyId: user.companyId })) {
            throw AppError.forbidden(message);
        }
    }

    /** Whether the server will accept a change from this person (shown to clients as `canManage`). */
    static async canManageCompanySettings(user: SessionUser): Promise<boolean> {
        if (this.mode() !== 'enforce') return true;
        return this.isCompanyAdmin(user);
    }

    /** Whose status updates this person may review, whatever the rule's mode. */
    static async reviewScope(user: SessionUser): Promise<ReviewScope> {
        if (!user.companyId) return NONE('NO_COMPANY');
        const companyId = String(user.companyId);
        if (await this.isCompanyAdmin(user)) return { kind: 'company' };

        const actor = await CompanyActorService.resolveById(user.userId, companyId);
        if (!actor?.hasAccess) return NONE('NO_ACCESS_TO_COMPANY');
        if (actor.memberType === CLIENT_MEMBER_TYPE) return NONE('CLIENT');

        if (upper(actor.role) === MANAGER_ROLE || actor.memberType === MANAGER_ROLE) {
            const scope = await TeamAccessService.resolveScope(companyId, user.userId, actor.role);
            if (scope.isSuspended) return NONE('MANAGER_SUSPENDED');
            if (!scope.isCompanyAdmin && !scope.permissions.includes(STATUS_REVIEW_PERMISSION)) return NONE('MISSING_PERMISSION');
            return { kind: 'team', employeeIds: scope.allAccessibleEmployeeIds.map(String), source: 'MANAGER_SCOPE' };
        }

        // A Team Lead who is not a manager: only when an admin granted the permission to
        // them explicitly (a saved manager-permission record), and only the teams they lead.
        const companyObjId = new Types.ObjectId(companyId);
        const userObjId = new Types.ObjectId(user.userId);
        const grant: any = await ManagerPermission.findOne(
            { companyId: companyObjId, managerId: userObjId },
            'permissions restrictions isSuspended',
            { lean: true }
        );
        const granted = !!grant && !grant.isSuspended
            && (grant.permissions || []).includes(STATUS_REVIEW_PERMISSION)
            && !(grant.restrictions || []).includes(STATUS_REVIEW_PERMISSION);
        if (!granted) return NONE('NOT_A_REVIEWER');

        const teams: any[] = await Team.find(
            { companyId: companyObjId, leadId: userObjId, isActive: true, isArchived: false },
            'memberIds',
            { lean: true }
        );
        if (teams.length === 0) return NONE('NOT_A_REVIEWER');
        const employeeIds = new Set<string>();
        for (const team of teams) for (const id of team.memberIds || []) employeeIds.add(String(id));
        return { kind: 'team', employeeIds: [...employeeIds], source: 'TEAM_LEAD' };
    }

    /**
     * Whose status updates a list, count or summary may include.
     * @returns `null` for the whole company (today), or the employee ids to limit it to.
     *          Refused (enforce) with 403 when the person reviews no one.
     */
    static async statusUpdateFilter(user: SessionUser, resourceType: string): Promise<string[] | null> {
        const mode = this.mode();
        if (mode === 'off') return null;
        const scope = await this.guarded(() => this.reviewScope(user), { kind: 'company' } as ReviewScope);
        const context = { userId: user.userId, companyId: user.companyId, resourceType };
        if (scope.kind === 'company') return null;
        if (scope.kind === 'none') {
            if (!applyRule(RULE, false, { ...context, reason: `STATUS_REVIEW_${scope.reason}` })) {
                throw AppError.forbidden('You can only see your own status updates.');
            }
            return null;
        }
        if (mode === 'shadow') {
            noteRuleDifference(RULE, { ...context, reason: 'STATUS_UPDATES_LIMITED_TO_SCOPE' });
            return null;
        }
        return [...new Set([...scope.employeeIds, user.userId])];
    }

    /**
     * Opening or giving feedback on one status update.
     * @param todayAllowed what the endpoint decides today
     * @param ownerMayAct whether the author may do this to their own update
     */
    static async canActOnStatusUpdate(
        user: SessionUser,
        ownerId: string,
        todayAllowed: boolean,
        action: 'VIEW' | 'FEEDBACK',
        updateId: string,
        ownerMayAct: boolean
    ): Promise<boolean> {
        if (this.mode() === 'off') return todayAllowed;
        const decide = async () => {
            if (ownerMayAct && ownerId === user.userId) return true;
            const scope = await this.reviewScope(user);
            return scope.kind === 'company' || (scope.kind === 'team' && scope.employeeIds.includes(ownerId));
        };
        const allowed = await this.guarded(decide, todayAllowed);
        if (allowed === todayAllowed) return todayAllowed;
        const context = { userId: user.userId, companyId: user.companyId, resourceType: 'STATUS_UPDATE', resourceId: updateId };
        if (!allowed) return applyRule(RULE, false, { ...context, reason: `STATUS_UPDATE_${action}_OUTSIDE_SCOPE` });
        // Allowed now but refused today: a manager opening someone in their scope.
        noteRuleDifference(RULE, { ...context, reason: `STATUS_UPDATE_${action}_IN_SCOPE` });
        return this.mode() === 'enforce';
    }

    /** Shadow never changes a response, even when a lookup fails; enforce reports the failure. */
    private static async guarded<T>(check: () => Promise<T>, shadowFallback: T): Promise<T> {
        try {
            return await check();
        } catch (error: any) {
            if (this.mode() === 'enforce') throw error;
            logger.warn({ accessRule: RULE, mode: this.mode(), errorName: error?.name }, '[AccessRules] Admin access lookup failed; request not affected');
            return shadowFallback;
        }
    }
}

export default AdminAccessService;
