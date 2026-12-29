import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { TimezoneUtils } from '../attendance/utils/timezone.utils';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { isCompanyAdminRole } from '../deletion-log/deletion-log.service';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import { Company } from '../super-admin/companies/company.model';
import { User } from '../users/user.model';
import { WorkforceScope } from '../access-control/workforce-scope.service';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { EmployeeShiftAssignmentService } from './employee-shift-assignment.service';
import { Shift } from './shift.model';
import { ShiftChangeRequest, ShiftChangeStatus } from './shift-change-request.model';

const todayOf = async (companyId: string) =>
    TimezoneUtils.formatDateInTimezone(new Date(), await TimezoneUtils.getCompanyTimezone(companyId));

/** The company's admins: the people who can review these requests. */
const adminIdsOf = async (companyId: string): Promise<string[]> => {
    const company = new Types.ObjectId(companyId);
    const isAdmin = (role: any) => !!role?.name && isCompanyAdminRole(role.name);
    const [owner, users, members] = await Promise.all([
        Company.findById(company).select('adminId').lean() as Promise<any>,
        // An admin's account belongs to the company and often has no membership record.
        User.find({ companyId: company }).select('role').populate('role', 'name').lean() as Promise<any[]>,
        CompanyMember.find({ companyId: company, status: 'ACTIVE' }).select('userId roleId').populate('roleId', 'name').lean() as Promise<any[]>,
    ]);
    const ids = [
        owner?.adminId,
        ...users.filter((u) => isAdmin(u.role)).map((u) => u._id),
        ...members.filter((m) => isAdmin(m.roleId)).map((m) => m.userId),
    ];
    return [...new Set(ids.filter(Boolean).map(String))];
};

const notify = (
    type: 'SHIFT_CHANGE_REQUESTED' | 'SHIFT_CHANGE_APPROVED' | 'SHIFT_CHANGE_REJECTED',
    request: { _id: unknown; companyId: unknown; fromDate: string; toDate: string; reason: string },
    actorId: string, recipientIds: string[], shiftName: string, actionUrl: string
) => {
    if (!recipientIds.length) return;
    NotificationEventBus.getInstance().publish({
        type, companyId: String(request.companyId), actorId, recipientIds, actionUrl,
        entityId: String(request._id), entityType: 'SHIFT_CHANGE_REQUEST',
        metadata: { shiftName, startDate: request.fromDate, endDate: request.toDate, reason: request.reason, excludeActor: true },
    });
};

export class ShiftChangeRequestService {
    static async create(companyId: string, employeeId: string, dto: { shiftId: string; fromDate: string; toDate: string; reason: string }) {
        if (dto.fromDate < (await todayOf(companyId))) throw AppError.badRequest('A shift change cannot start in the past.');
        const company = new Types.ObjectId(companyId);
        const employee = new Types.ObjectId(employeeId);
        const shift = await Shift.findOne({ _id: new Types.ObjectId(dto.shiftId), companyId: company, isActive: true }).lean();
        if (!shift) throw AppError.notFound('Shift not found.');

        const pending = 'You already have a shift change waiting for review.';
        if (await ShiftChangeRequest.exists({ companyId: company, employeeId: employee, status: 'PENDING' })) throw AppError.conflict(pending);
        const request = await ShiftChangeRequest.create({ ...dto, companyId: company, employeeId: employee }).catch((error: any) => {
            throw error?.code === 11000 ? AppError.conflict(pending) : error;
        });
        AuditLogService.log({
            action: AuditAction.SHIFT_CHANGE_REQUESTED, actorId: employeeId, companyId,
            metadata: { requestId: String(request._id), shiftId: dto.shiftId, fromDate: dto.fromDate, toDate: dto.toDate },
            description: `Requested a change to shift "${shift.name}"`,
        });
        // The request is saved; a problem telling the admins must not fail it.
        adminIdsOf(companyId)
            .then((admins) => notify('SHIFT_CHANGE_REQUESTED', request, employeeId, admins, shift.name, '/companyadmin/pages/shifts?tab=requests'))
            .catch((err) => console.error('[ShiftChangeRequest] could not notify the admins:', err?.message));
        return request;
    }

    /** Admins: everyone's. Others: their own (a manager may see a schedule but does not review these). */
    static async list(companyId: string, scope: WorkforceScope, status?: ShiftChangeStatus) {
        return ShiftChangeRequest.find({
            companyId: new Types.ObjectId(companyId),
            ...(scope.kind === 'company' ? {} : { employeeId: new Types.ObjectId(scope.userId) }),
            ...(status ? { status } : {}),
        })
            .populate('employeeId', 'name email avatar')
            .populate('shiftId', 'name code startTime endTime crossesMidnight')
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();
    }

    static async cancel(companyId: string, employeeId: string, id: string) {
        const request = await ShiftChangeRequest.findOneAndUpdate(
            { _id: id, companyId, employeeId, status: 'PENDING' }, { status: 'CANCELLED' }, { new: true }
        );
        if (!request) throw AppError.notFound('No pending request found.');
        return request;
    }

    static async review(companyId: string, reviewerId: string, id: string, approve: boolean, note?: string) {
        // Claimed first, so two reviewers cannot both decide it.
        const request = await ShiftChangeRequest.findOneAndUpdate(
            { _id: id, companyId, status: 'PENDING' },
            { status: approve ? 'APPROVED' : 'REJECTED', reviewedBy: new Types.ObjectId(reviewerId), reviewedAt: new Date(), reviewNote: note || null },
            { new: true }
        );
        if (!request) throw AppError.notFound('No pending request found.');

        if (approve) {
            try {
                const today = await todayOf(companyId);
                if (request.toDate < today) throw AppError.badRequest('These dates have already passed.');
                await EmployeeShiftAssignmentService.assignShift(companyId, reviewerId, {
                    employeeId: String(request.employeeId),
                    shiftId: String(request.shiftId),
                    effectiveFrom: request.fromDate < today ? today : request.fromDate,
                    effectiveTo: request.toDate,
                    reason: 'Approved shift change request',
                });
            } catch (error) {
                await ShiftChangeRequest.updateOne({ _id: request._id }, { status: 'PENDING', reviewedBy: null, reviewedAt: null, reviewNote: null });
                throw error;
            }
        }
        AuditLogService.log({
            action: approve ? AuditAction.SHIFT_CHANGE_APPROVED : AuditAction.SHIFT_CHANGE_REJECTED, actorId: reviewerId, companyId,
            metadata: { requestId: id, employeeId: String(request.employeeId), shiftId: String(request.shiftId) },
            description: approve ? 'Approved a shift change request' : 'Rejected a shift change request',
        });
        const shift = await Shift.findOne({ _id: request.shiftId, companyId: request.companyId }).select('name').lean().catch(() => null);
        notify(
            approve ? 'SHIFT_CHANGE_APPROVED' : 'SHIFT_CHANGE_REJECTED', request, reviewerId,
            [String(request.employeeId)], shift?.name || 'the shift', '/main/calendar'
        );
        return request;
    }
}

export default ShiftChangeRequestService;
