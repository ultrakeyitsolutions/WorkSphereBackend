/**
 * Leave and attendance-correction reviews by managers (PR 7, rule: manager-permissions).
 *
 * The decisions themselves are the existing services (LeaveService, AttendanceAdjustmentService):
 * balances, attendance synchronization, notifications and audit work exactly as for an admin.
 * This controller only decides WHO may call them:
 *   - the Manager Workspace (router: feature, module grant, identity, suspension)
 *   - MANAGER_LEAVES_REVIEW / MANAGER_ATTENDANCE_CORRECTIONS_REVIEW, held and not restricted
 *   - the request's employee inside the manager's scope, at a level allowing the key
 *     (READ_ONLY never; LIMITED only if listed; explicit assignments win)
 *   - never their own request.
 * Off and shadow: these endpoints answer 403 "not active yet" (shadow logs what enforce would allow).
 * Changing how leave days are counted (paid / unpaid / loss of pay) stays with Company Admins.
 */
import { Response } from 'express';
import { Types } from 'mongoose';
import { catchAsync } from '../../../utils/catchAsync';
import { sendError, sendSuccess } from '../../../utils/response';
import { ManagerRequest } from '../middleware/manager-access.middleware';
import { MANAGER_PERMISSIONS } from '../constants/manager.constants';
import { LeaveRequest } from '../../attendance/leave.model';
import { AttendanceAdjustment } from '../../attendance/attendance-adjustment.model';
import { LeaveService } from '../../attendance/leave.service';
import { AttendanceAdjustmentService } from '../../attendance/attendance-adjustment.service';
import { LeaveStatus, AdjustmentStatus } from '../../attendance/attendance.types';
import {
    ManagerPermissionGate,
    MANAGER_PERMISSIONS_RULE,
    decideManagerAct,
    managerRefusalMessage,
} from '../../access-control/manager-permission-gate';
import { noteRuleDifference } from '../../access-control/access-rules';

type Kind = 'LEAVE' | 'ATTENDANCE_CORRECTION';
const PERMISSION: Record<Kind, string> = {
    LEAVE: MANAGER_PERMISSIONS.LEAVES_REVIEW,
    ATTENDANCE_CORRECTION: MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW,
};
const NOT_ACTIVE = 'This manager permission is not active yet in this organization';

const clampInt = (value: unknown, fallback: number, max: number) => {
    const n = parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
};

/** Pending items of the employees this manager may review, each with `canReview`. */
const list = (kind: Kind) => catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    if (ManagerPermissionGate.mode() !== 'enforce' && !scope.isCompanyAdmin) return sendError(res, NOT_ACTIVE, 403);
    const permission = PERMISSION[kind];
    const self = String(scope.managerId);
    const employeeIds = scope.allAccessibleEmployeeIds.filter((id) => String(id) !== self);
    const page = clampInt(req.query.page, 1, 10_000);
    const limit = clampInt(req.query.limit, 20, 100);
    const filter: Record<string, unknown> = {
        companyId: new Types.ObjectId(String(scope.companyId)),
        employeeId: { $in: employeeIds },
        status: kind === 'LEAVE' ? { $in: [LeaveStatus.PENDING, LeaveStatus.CHANGES_REQUESTED] } : AdjustmentStatus.PENDING,
    };
    const Model: any = kind === 'LEAVE' ? LeaveRequest : AttendanceAdjustment;
    const fields = kind === 'LEAVE'
        ? 'employeeId leaveType durationType halfDayPeriod startDate endDate totalDays reason status appliedAt'
        : 'employeeId date oldValues requestedValues reason status createdAt';
    const [items, total] = await Promise.all([
        Model.find(filter, fields, { lean: true })
            .populate('employeeId', 'name email avatar')
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit),
        Model.countDocuments(filter),
    ]);
    const data = (items as any[]).map((item) => {
        const employeeId = String(item.employeeId?._id ?? item.employeeId);
        const decision = decideManagerAct(scope, permission, { employeeIds: [employeeId] }, { forbidSelf: true });
        return { ...item, canReview: decision.allowed, reviewBlockedBy: decision.reason };
    });
    return sendSuccess(res, 'Requests retrieved successfully', {
        data,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
});

/** Approve or reject one item, through the existing service. */
const decide = (kind: Kind, action: 'APPROVE' | 'REJECT') => catchAsync(async (req: ManagerRequest, res: Response) => {
    const scope = req.managerScope!;
    const companyId = String(scope.companyId);
    const userId = String(scope.managerId);
    const id = String(req.params.id || '');
    if (!Types.ObjectId.isValid(id)) return sendError(res, 'Invalid request id', 400);
    const Model: any = kind === 'LEAVE' ? LeaveRequest : AttendanceAdjustment;
    const item: any = await Model.findOne({ _id: new Types.ObjectId(id), companyId: new Types.ObjectId(companyId) }, 'employeeId', { lean: true });
    if (!item) return sendError(res, kind === 'LEAVE' ? 'Leave request not found.' : 'Adjustment request not found.', 404);

    const permission = PERMISSION[kind];
    const employeeId = String(item.employeeId);
    const decision = decideManagerAct(scope, permission, { employeeIds: [employeeId] }, { forbidSelf: true });
    const mode = ManagerPermissionGate.mode();
    if (mode !== 'enforce' && !scope.isCompanyAdmin) {
        if (decision.allowed) {
            noteRuleDifference(MANAGER_PERMISSIONS_RULE, {
                reason: `${permission}_WOULD_ALLOW`, userId, companyId, resourceType: kind, resourceId: id,
            });
        }
        return sendError(res, NOT_ACTIVE, 403);
    }
    if (!decision.allowed) return sendError(res, managerRefusalMessage(decision.reason), 403);

    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 1000) : undefined;
    if (kind === 'LEAVE') {
        const leave = action === 'APPROVE'
            ? await LeaveService.approveLeave(companyId, id, userId)
            : await LeaveService.rejectLeave(companyId, id, userId, reason);
        return sendSuccess(res, action === 'APPROVE' ? 'Leave request approved.' : 'Leave request rejected.', { leave });
    }
    if (action === 'APPROVE') {
        const result = await AttendanceAdjustmentService.approveAdjustment(companyId, id, userId);
        return sendSuccess(res, 'Attendance adjustment approved.', result);
    }
    const adjustment = await AttendanceAdjustmentService.rejectAdjustment(companyId, id, userId, reason);
    return sendSuccess(res, 'Attendance adjustment rejected.', { adjustment });
});

export const getLeaveRequests = list('LEAVE');
export const approveLeave = decide('LEAVE', 'APPROVE');
export const rejectLeave = decide('LEAVE', 'REJECT');
export const getAttendanceCorrections = list('ATTENDANCE_CORRECTION');
export const approveAttendanceCorrection = decide('ATTENDANCE_CORRECTION', 'APPROVE');
export const rejectAttendanceCorrection = decide('ATTENDANCE_CORRECTION', 'REJECT');
