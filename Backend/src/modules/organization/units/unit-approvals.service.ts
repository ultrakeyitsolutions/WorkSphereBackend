/**
 * Leave and attendance corrections waiting in a unit. The decision itself is the existing service
 * (balances, attendance, notifications and audit as for an admin). Here only who may decide: the
 * switch (unit-access.ts), someone of this unit, never oneself and never a person of the same or a
 * higher position in it. How leave days are counted stays with Company Admins.
 */
import { AttendanceAdjustment } from '../../attendance/attendance-adjustment.model';
import { AttendanceAdjustmentService } from '../../attendance/attendance-adjustment.service';
import { AdjustmentStatus, LeaveStatus } from '../../attendance/attendance.types';
import { LeaveRequest } from '../../attendance/leave.model';
import { LeaveService } from '../../attendance/leave.service';
import { AppError } from '../../../utils/AppError';
import type { ChartViewer } from '../chart/org-chart.service';
import { fail } from '../department-management.service';
import { RANK, type UnitMember } from './unit.service';

export type ApprovalKind = 'leave' | 'corrections';
const LIMIT = 50;
const PENDING = { leave: { $in: [LeaveStatus.PENDING, LeaveStatus.CHANGES_REQUESTED] }, corrections: AdjustmentStatus.PENDING };
const NOT_MEMBER = 9;

/** The people whose requests the viewer may decide in this unit. */
function reviewable(viewer: ChartViewer, unitId: string, people: UnitMember[]): Map<string, UnitMember> {
    const rankOf = (p: UnitMember) => Math.min(NOT_MEMBER, ...p.roles.filter((r) => r.unitId === unitId).map((r) => RANK[r.position]));
    const me = people.find((p) => p.userId === viewer.userId);
    // Without a position here the viewer leads a unit above this one (or is an admin).
    const mine = me && me.roles.some((r) => r.unitId === unitId) ? rankOf(me) : -1;
    return new Map(people.filter((p) => p.userId !== viewer.userId && rankOf(p) > mine).map((p) => [p.userId, p]));
}

export class UnitApprovalsService {
    static async list(viewer: ChartViewer, unitId: string, people: UnitMember[], kind: ApprovalKind) {
        const allowed = reviewable(viewer, unitId, people);
        const filter: any = { companyId: viewer.companyId, employeeId: { $in: [...allowed.keys()] }, status: PENDING[kind] };
        const Model: any = kind === 'leave' ? LeaveRequest : AttendanceAdjustment;
        const [rows, total] = await Promise.all([Model.find(filter).sort({ createdAt: 1 }).limit(LIMIT).lean(), Model.countDocuments(filter)]);
        return {
            total: total as number,
            items: (rows as any[]).map((r) => {
                const p = allowed.get(String(r.employeeId))!;
                return {
                    id: String(r._id), person: { userId: p.userId, name: p.name, avatar: p.avatar, designation: p.designation }, reason: r.reason ?? null, requestedAt: r.appliedAt ?? r.createdAt ?? null,
                    ...(kind === 'leave'
                        ? { leaveType: r.leaveType, startDate: r.startDate, endDate: r.endDate, totalDays: r.totalDays }
                        : { date: r.date, checkIn: r.requestedValues?.firstCheckIn ?? null, checkOut: r.requestedValues?.lastCheckOut ?? null, status: r.requestedValues?.status ?? null }),
                };
            }),
        };
    }

    static async decide(viewer: ChartViewer, unitId: string, people: UnitMember[], kind: ApprovalKind, requestId: string, approve: boolean, reason?: string) {
        const Model: any = kind === 'leave' ? LeaveRequest : AttendanceAdjustment;
        const item = await Model.findOne({ _id: requestId, companyId: viewer.companyId }).select('employeeId').lean();
        const employee = item ? String(item.employeeId) : '';
        // A request from outside the unit looks the same as one that does not exist.
        if (!people.some((p) => p.userId === employee)) throw fail(404, 'Request not found', 'REQUEST_NOT_FOUND');
        if (!reviewable(viewer, unitId, people).has(employee)) throw AppError.forbidden('You cannot decide your own request or that of someone in the same or a higher position.');
        const { companyId, userId } = viewer;
        if (kind === 'leave') await (approve ? LeaveService.approveLeave(companyId, requestId, userId) : LeaveService.rejectLeave(companyId, requestId, userId, reason));
        else await (approve ? AttendanceAdjustmentService.approveAdjustment(companyId, requestId, userId) : AttendanceAdjustmentService.rejectAdjustment(companyId, requestId, userId, reason));
    }
}
