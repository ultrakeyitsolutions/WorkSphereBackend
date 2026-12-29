/**
 * Who sees meetings as a manager (PR 7, rule: manager-permissions; permission MANAGER_MEETINGS_MANAGE).
 *
 * Today the meeting pages trust the system role MANAGER: invited or promoted managers whose
 * system role is EMPLOYEE are refused, and anyone with role MANAGER sees every company meeting.
 *
 *   off      as today
 *   shadow   as today; differences are logged
 *   enforce  "manager" means: manager identity in this company, not suspended, holding
 *            MANAGER_MEETINGS_MANAGE. Team views stay limited to the manager's scope (the
 *            service already filters by it). The company-wide list is for Company Admins only.
 *
 * Meeting ownership (organizer actions: cancel, reschedule) is unchanged.
 */
import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { sendError } from '../../utils/response';
import { applyRule, noteRuleDifference } from '../access-control/access-rules';
import { ManagerPermissionGate, MANAGER_PERMISSIONS_RULE } from '../access-control/manager-permission-gate';
import { TeamAccessService } from '../manager/services/team-access.service';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';

/** Exactly the old route check: authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN', 'MANAGER'). */
const TODAY_ADMIN_ROLES = ['COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'];
const ROLE_REFUSAL = 'Forbidden: Insufficient role permissions';

export interface MeetingRequest extends AuthenticatedRequest {
    /** The role the meeting services should use for this person (set in enforce). */
    meetingRole?: string;
}


/** Whether this person is a meeting manager under the corrected rule. */
async function managesMeetings(companyId: string, userId: string): Promise<boolean> {
    try {
        const scope = await TeamAccessService.resolveScope(companyId, userId);
        if (scope.isCompanyAdmin || scope.isSuperAdmin) return true;
        return scope.isManagerIdentity && !scope.isSuspended && scope.permissions.includes(MANAGER_PERMISSIONS.MEETINGS_MANAGE);
    } catch {
        return false;
    }
}

/**
 * @param view  'team': manager views. 'company': the company-wide list. 'self-or-team': pages
 *              open to everyone whose content depends on being a manager (summary, reports).
 */
export const meetingManagerAccess = (view: 'team' | 'company' | 'self-or-team') =>
    async (req: MeetingRequest, res: Response, next: NextFunction) => {
        const role = String(req.user?.role || '');
        const companyId = String(req.user?.companyId || '');
        const userId = String(req.user?.userId || '');
        const roleAdmin = TODAY_ADMIN_ROLES.includes(role);
        const todayManager = role === 'MANAGER';
        const mode = ManagerPermissionGate.mode();

        if (mode === 'off' || !companyId || !userId) {
            if (view !== 'self-or-team' && !roleAdmin && !todayManager) return sendError(res, ROLE_REFUSAL, 403);
            return next();
        }

        // Admins as today (the company-role rule already corrects req.user.role per company).
        if (roleAdmin) return next();
        const nowManager = await managesMeetings(companyId, userId);
        const context = { userId, companyId, resourceType: 'MEETINGS' };

        if (view === 'company') {
            // Company-wide meetings ignore a manager's scope: Company Admins only.
            if (!todayManager) return sendError(res, ROLE_REFUSAL, 403);
            if (!applyRule(MANAGER_PERMISSIONS_RULE, false, { ...context, reason: 'COMPANY_MEETINGS_BY_MANAGER_ROLE' })) {
                return sendError(res, 'Forbidden: Company-wide meetings are available to Company Admins. Use Team meetings.', 403);
            }
            return next();
        }

        if (nowManager === todayManager) {
            if (mode === 'enforce') req.meetingRole = nowManager ? 'MANAGER' : role === 'MANAGER' ? 'EMPLOYEE' : role;
            if (view === 'team' && !nowManager) return sendError(res, ROLE_REFUSAL, 403);
            return next();
        }
        if (!nowManager) {
            // Role MANAGER without identity, permission, or while suspended.
            const allowed = applyRule(MANAGER_PERMISSIONS_RULE, false, { ...context, reason: 'MEETINGS_MANAGE_NOT_HELD' });
            if (!allowed) {
                req.meetingRole = 'EMPLOYEE';
                if (view === 'team') return sendError(res, 'Forbidden: Your manager permissions do not include team meetings', 403);
            }
            return next();
        }
        // A manager by identity and permission whose system role is not MANAGER.
        noteRuleDifference(MANAGER_PERMISSIONS_RULE, { ...context, reason: 'MEETINGS_MANAGE_WOULD_ALLOW' });
        if (mode === 'enforce') {
            req.meetingRole = 'MANAGER';
            return next();
        }
        if (view === 'team') return sendError(res, ROLE_REFUSAL, 403);
        return next();
    };
