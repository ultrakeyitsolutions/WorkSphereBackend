import mongoose, { Types } from 'mongoose';
import { Shift } from './shift.model';
import { EmployeeShiftAssignment } from './employee-shift-assignment.model';
import {
    AssignShiftDto,
    BulkAssignShiftDto,
    ShiftAssignmentListQuery,
    ResolvedEmployeeShift,
    ShiftCalendarQuery,
    ShiftAssignmentStatus,
} from './shift.types';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import User from '../users/user.model';
import Team from '../teams/team.model';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { NotificationEventBus } from '../notifications/notification.event-bus';
import { TimezoneUtils } from '../attendance/utils/timezone.utils';

/**
 * Shift assignments.
 *
 * Dates: an assignment covers whole calendar days. `effectiveFrom` is stored as 00:00:00.000Z of its first
 * day and `effectiveTo` as 23:59:59.999Z of its last day (null = open-ended). Days are compared as calendar
 * dates (YYYY-MM-DD) in the company timezone, so "from 10 Dec" means 10 Dec regardless of server/browser TZ.
 *
 * Rule: a new assignment REPLACES whatever the employee had for that date range. Older assignments are
 * trimmed, split (when a temporary assignment sits inside a longer one) or cancelled (when fully covered),
 * so an employee never has two shifts on one day. Single and bulk assignment share this rule.
 *
 * Status: CANCELLED is stored; ACTIVE / SCHEDULED / EXPIRED are derived from the dates on read, so they are
 * always correct without a cron job.
 */

const DEFAULT_TZ = 'Asia/Kolkata';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Statuses that still describe a real schedule (past, present or future). */
const LIVE_STATUSES: ShiftAssignmentStatus[] = ['ACTIVE', 'SCHEDULED', 'EXPIRED'];
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const dateKey = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString().slice(0, 10) : null);

export class EmployeeShiftAssignmentService {
    // ─── Date helpers ──────────────────────────────────────────────────────────

    /** "YYYY-MM-DD" (or ISO) → 00:00:00.000Z of that calendar day. */
    private static parseStartDate(dateInput: string | Date): Date {
        const d = typeof dateInput === 'string' && DATE_ONLY.test(dateInput) ? new Date(`${dateInput}T00:00:00.000Z`) : new Date(dateInput);
        if (isNaN(d.getTime())) throw AppError.badRequest('Invalid date format for effectiveFrom.');
        d.setUTCHours(0, 0, 0, 0);
        return d;
    }

    /** "YYYY-MM-DD" (or ISO) → 23:59:59.999Z of that calendar day (null = open-ended). */
    private static parseEndDate(dateInput?: string | Date | null): Date | null {
        if (!dateInput) return null;
        const d = typeof dateInput === 'string' && DATE_ONLY.test(dateInput) ? new Date(`${dateInput}T00:00:00.000Z`) : new Date(dateInput);
        if (isNaN(d.getTime())) throw AppError.badRequest('Invalid date format for effectiveTo.');
        d.setUTCHours(23, 59, 59, 999);
        return d;
    }

    private static todayKey(timezone = DEFAULT_TZ): string {
        return TimezoneUtils.formatDateInTimezone(new Date(), timezone);
    }

    /** A calendar date as an instant safely inside the stored day (noon UTC). */
    private static dayProbe(key: string): Date {
        return new Date(`${key}T12:00:00.000Z`);
    }

    /** Status derived from the dates (CANCELLED is kept as stored). */
    static effectiveStatus(
        a: { status?: string; effectiveFrom: Date | string; effectiveTo?: Date | string | null },
        today = EmployeeShiftAssignmentService.todayKey()
    ): ShiftAssignmentStatus {
        if (a.status === 'CANCELLED') return 'CANCELLED';
        const from = dateKey(a.effectiveFrom)!;
        const to = dateKey(a.effectiveTo);
        if (from > today) return 'SCHEDULED';
        if (to && to < today) return 'EXPIRED';
        return 'ACTIVE';
    }

    private static withEffectiveStatus<T extends { status?: string; effectiveFrom: any; effectiveTo?: any }>(list: T[]): T[] {
        const today = this.todayKey();
        return list.map((a) => ({ ...a, status: this.effectiveStatus(a, today) }));
    }

    /** Limits a query to the people the caller may see (null: no limit). `$and` keeps other employee filters. */
    private static limitedTo(employeeIds: string[] | null): Record<string, any> {
        return employeeIds ? { $and: [{ employeeId: { $in: employeeIds.map((id) => new Types.ObjectId(id)) } }] } : {};
    }

    // ─── Validation helpers ────────────────────────────────────────────────────

    private static async getAssignableShift(companyObjId: Types.ObjectId, shiftId: string) {
        const shift = await Shift.findOne({ _id: new Types.ObjectId(shiftId), companyId: companyObjId, isActive: true }).lean();
        if (!shift) throw AppError.notFound('Shift not found or is currently inactive.');
        return shift;
    }

    /** The subset of ids that are active members of the company. */
    private static async filterActiveEmployees(companyObjId: Types.ObjectId, ids: Types.ObjectId[]): Promise<Set<string>> {
        const [members, users] = await Promise.all([
            CompanyMember.find({ companyId: companyObjId, userId: { $in: ids }, status: 'ACTIVE' }).select('userId').lean(),
            User.find({ _id: { $in: ids }, companyId: companyObjId, isActive: true }).select('_id').lean(),
        ]);
        const valid = new Set<string>();
        members.forEach((m: any) => valid.add(m.userId.toString()));
        users.forEach((u: any) => valid.add(u._id.toString()));
        return valid;
    }

    // ─── Core: replace a date range for a set of employees ─────────────────────

    /**
     * Writes new assignments for `employeeIds` over [from, to] and reshapes their existing assignments so
     * nothing overlaps. All writes run in one transaction.
     */
    private static async replaceRange(params: {
        companyObjId: Types.ObjectId;
        employeeIds: Types.ObjectId[];
        shiftObjId: Types.ObjectId;
        from: Date;
        to: Date | null;
        actorObjId: Types.ObjectId;
        reason: string | null;
    }) {
        const { companyObjId, employeeIds, shiftObjId, from, to, actorObjId, reason } = params;
        const today = this.todayKey();
        const farFuture = new Date('2999-12-31T23:59:59.999Z');
        const dayBeforeFrom = new Date(from.getTime() - 1); // 23:59:59.999Z of the previous day
        const dayAfterTo = to ? new Date(to.getTime() + 1) : null; // 00:00:00.000Z of the next day
        const now = new Date();
        const ops: any[] = [];
        let replacedCount = 0;

        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                ops.length = 0;
                replacedCount = 0;

                const overlapping = await EmployeeShiftAssignment.find({
                    companyId: companyObjId,
                    employeeId: { $in: employeeIds },
                    status: { $in: LIVE_STATUSES },
                    effectiveFrom: { $lte: to || farFuture },
                    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: from } }],
                })
                    .session(session)
                    .lean();

                for (const e of overlapping) {
                    const eTo: Date | null = e.effectiveTo ? new Date(e.effectiveTo) : null;
                    const extendsPastNew = !!to && (eTo === null || eTo > to);

                    if (new Date(e.effectiveFrom) < from) {
                        // Starts before the new one → keep only the part before it
                        ops.push({
                            updateOne: {
                                filter: { _id: e._id },
                                update: {
                                    $set: {
                                        effectiveTo: dayBeforeFrom,
                                        status: this.effectiveStatus({ effectiveFrom: e.effectiveFrom, effectiveTo: dayBeforeFrom }, today),
                                        updatedAt: now,
                                    },
                                },
                            },
                        });
                        // New one is temporary and sits inside → the old shift resumes afterwards
                        if (extendsPastNew && dayAfterTo) {
                            ops.push({
                                insertOne: {
                                    document: {
                                        companyId: companyObjId,
                                        employeeId: e.employeeId,
                                        shiftId: e.shiftId,
                                        effectiveFrom: dayAfterTo,
                                        effectiveTo: eTo,
                                        // Same schedule the original admin set up; it just resumes after the temporary change
                                        assignedBy: e.assignedBy || actorObjId,
                                        reason: e.reason || 'Resumes after a temporary shift change',
                                        status: this.effectiveStatus({ effectiveFrom: dayAfterTo, effectiveTo: eTo }, today),
                                        createdAt: now,
                                        updatedAt: now,
                                    },
                                },
                            });
                        }
                    } else if (extendsPastNew && dayAfterTo) {
                        // Starts inside the new range but continues after it → start it after the new range
                        ops.push({
                            updateOne: {
                                filter: { _id: e._id },
                                update: {
                                    $set: {
                                        effectiveFrom: dayAfterTo,
                                        status: this.effectiveStatus({ effectiveFrom: dayAfterTo, effectiveTo: eTo }, today),
                                        updatedAt: now,
                                    },
                                },
                            },
                        });
                    } else {
                        // Fully covered by the new assignment → cancelled (kept in history)
                        ops.push({
                            updateOne: {
                                filter: { _id: e._id },
                                update: { $set: { status: 'CANCELLED', reason: 'Replaced by a newer assignment', updatedAt: now } },
                            },
                        });
                    }
                    replacedCount++;
                }

                const status = this.effectiveStatus({ effectiveFrom: from, effectiveTo: to }, today);
                for (const employeeId of employeeIds) {
                    ops.push({
                        insertOne: {
                            document: {
                                companyId: companyObjId,
                                employeeId,
                                shiftId: shiftObjId,
                                effectiveFrom: from,
                                effectiveTo: to,
                                assignedBy: actorObjId,
                                reason,
                                status,
                                createdAt: now,
                                updatedAt: now,
                            },
                        },
                    });
                }

                await EmployeeShiftAssignment.bulkWrite(ops, { ordered: true, session });
            });
        } finally {
            await session.endSession();
        }

        return { replacedCount };
    }

    // ─── Assign ────────────────────────────────────────────────────────────────

    /** Assign a shift to one employee. Replaces whatever they had for that date range. */
    static async assignShift(companyId: string, actorId: string, dto: AssignShiftDto) {
        const companyObjId = new Types.ObjectId(companyId);
        const employeeObjId = new Types.ObjectId(dto.employeeId);

        const valid = await this.filterActiveEmployees(companyObjId, [employeeObjId]);
        if (!valid.has(dto.employeeId)) throw AppError.notFound('Employee is not an active member of this company.');

        const shift = await this.getAssignableShift(companyObjId, dto.shiftId);
        const effectiveFrom = this.parseStartDate(dto.effectiveFrom);
        const effectiveTo = this.parseEndDate(dto.effectiveTo);
        if (effectiveTo && effectiveTo < effectiveFrom) {
            throw AppError.badRequest('effectiveTo date cannot be earlier than effectiveFrom date.');
        }

        const { replacedCount } = await this.replaceRange({
            companyObjId,
            employeeIds: [employeeObjId],
            shiftObjId: shift._id as Types.ObjectId,
            from: effectiveFrom,
            to: effectiveTo,
            actorObjId: new Types.ObjectId(actorId),
            reason: dto.reason?.trim() || null,
        });

        const assignment: any = await EmployeeShiftAssignment.findOne({
            companyId: companyObjId,
            employeeId: employeeObjId,
            shiftId: shift._id,
            effectiveFrom,
            status: { $ne: 'CANCELLED' },
        })
            .sort({ createdAt: -1 })
            .lean();
        const assignmentId = assignment?._id?.toString();

        AuditLogService.log({
            action: AuditAction.SHIFT_ASSIGNED,
            actorId,
            companyId,
            metadata: {
                assignmentId,
                employeeId: dto.employeeId,
                shiftId: dto.shiftId,
                shiftName: shift.name,
                effectiveFrom,
                effectiveTo,
                replacedCount,
            },
            description: `Assigned shift "${shift.name}" to employee`,
        });

        NotificationEventBus.getInstance().publish({
            type: 'SHIFT_ASSIGNED',
            companyId,
            actorId,
            entityId: assignmentId || shift._id.toString(),
            entityType: 'SHIFT',
            recipientIds: [dto.employeeId],
            metadata: {
                shiftName: shift.name,
                startTime: shift.startTime,
                endTime: shift.endTime,
                effectiveFrom: dateKey(effectiveFrom),
            },
        });

        return assignment ? { ...assignment, status: this.effectiveStatus(assignment), replacedCount } : null;
    }

    /** Assign a shift to many employees (and/or a whole team) in one transaction. */
    static async bulkAssignShift(companyId: string, actorId: string, dto: BulkAssignShiftDto) {
        const companyObjId = new Types.ObjectId(companyId);

        const candidateIds = Array.isArray(dto.employeeIds) ? [...dto.employeeIds] : [];
        if (dto.teamId) {
            const team = await Team.findOne({ _id: new Types.ObjectId(dto.teamId), companyId: companyObjId, isActive: true }).lean();
            if (!team) throw AppError.notFound('Team not found.');
            (team.memberIds || []).forEach((m: any) => candidateIds.push(m.toString()));
        }
        const uniqueIds = Array.from(new Set(candidateIds.map((id) => String(id).trim()).filter(Boolean)));
        if (uniqueIds.length === 0) {
            throw AppError.badRequest('Please provide at least one employee or a team with members.');
        }
        if (uniqueIds.length > 5000) throw AppError.badRequest('You can assign at most 5,000 employees at once.');

        const shift = await this.getAssignableShift(companyObjId, dto.shiftId);
        const effectiveFrom = this.parseStartDate(dto.effectiveFrom);
        const effectiveTo = this.parseEndDate(dto.effectiveTo);
        if (effectiveTo && effectiveTo < effectiveFrom) {
            throw AppError.badRequest('effectiveTo date cannot be earlier than effectiveFrom date.');
        }

        const employeeObjIds = uniqueIds.map((id) => new Types.ObjectId(id));
        const valid = await this.filterActiveEmployees(companyObjId, employeeObjIds);
        const invalidIds = uniqueIds.filter((id) => !valid.has(id));
        if (invalidIds.length > 0) {
            throw AppError.badRequest(
                `${invalidIds.length} selected ${invalidIds.length === 1 ? 'person is' : 'people are'} not active members of this company.`
            );
        }

        const { replacedCount } = await this.replaceRange({
            companyObjId,
            employeeIds: employeeObjIds,
            shiftObjId: shift._id as Types.ObjectId,
            from: effectiveFrom,
            to: effectiveTo,
            actorObjId: new Types.ObjectId(actorId),
            reason: dto.reason?.trim() || null,
        });

        AuditLogService.log({
            action: AuditAction.SHIFT_BULK_ASSIGNED,
            actorId,
            companyId,
            metadata: {
                shiftId: dto.shiftId,
                shiftName: shift.name,
                assignedCount: uniqueIds.length,
                replacedCount,
                employeeIds: uniqueIds,
                effectiveFrom,
                effectiveTo,
            },
            description: `Bulk assigned shift "${shift.name}" to ${uniqueIds.length} employees`,
        });

        NotificationEventBus.getInstance().publish({
            type: 'SHIFT_ASSIGNED',
            companyId,
            actorId,
            entityId: shift._id.toString(),
            entityType: 'SHIFT',
            recipientIds: uniqueIds,
            metadata: {
                shiftName: shift.name,
                startTime: shift.startTime,
                endTime: shift.endTime,
                effectiveFrom: dateKey(effectiveFrom),
            },
        });

        return {
            success: true,
            totalRequested: uniqueIds.length,
            assignedCount: uniqueIds.length,
            replacedCount,
            shiftName: shift.name,
            shiftCode: shift.code,
            effectiveFrom: dateKey(effectiveFrom),
            effectiveTo: dateKey(effectiveTo),
        };
    }

    // ─── Read ──────────────────────────────────────────────────────────────────

    /** Paginated assignments. `status` filters by the date-derived status; `date` = assignments covering that day. */
    static async getShiftAssignments(companyId: string, query: ShiftAssignmentListQuery, onlyEmployeeIds: string[] | null = null) {
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.min(500, Math.max(1, Number(query.limit) || 20));
        const skip = (page - 1) * limit;

        const filter: Record<string, any> = { companyId: new Types.ObjectId(companyId), ...this.limitedTo(onlyEmployeeIds) };
        if (query.shiftId) filter.shiftId = new Types.ObjectId(query.shiftId);
        if (query.employeeId) filter.employeeId = new Types.ObjectId(query.employeeId);

        const today = this.todayKey();
        const todayStart = new Date(`${today}T00:00:00.000Z`);
        const todayEnd = new Date(`${today}T23:59:59.999Z`);

        switch (query.status) {
            case 'CANCELLED':
                filter.status = 'CANCELLED';
                break;
            case 'ACTIVE':
                filter.status = { $in: LIVE_STATUSES };
                filter.effectiveFrom = { $lte: todayEnd };
                filter.$or = [{ effectiveTo: null }, { effectiveTo: { $gte: todayStart } }];
                break;
            case 'SCHEDULED':
                filter.status = { $in: LIVE_STATUSES };
                filter.effectiveFrom = { $gt: todayEnd };
                break;
            case 'EXPIRED':
                filter.status = { $in: LIVE_STATUSES };
                filter.effectiveTo = { $lt: todayStart };
                break;
        }

        if (query.date && /^\d{4}-\d{2}-\d{2}/.test(query.date)) {
            const probe = this.dayProbe(query.date.slice(0, 10));
            if (!filter.status) filter.status = { $in: LIVE_STATUSES };
            filter.effectiveFrom = { $lte: probe };
            filter.$or = [{ effectiveTo: null }, { effectiveTo: { $gte: probe } }];
        }

        const [assignments, total] = await Promise.all([
            EmployeeShiftAssignment.find(filter)
                .sort({ effectiveFrom: -1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate('employeeId', 'name email avatar status')
                .populate('shiftId', 'name code startTime endTime crossesMidnight timezone workingDays weekOffRules rotation gracePeriodMinutes breakDurationMinutes isActive')
                .populate('assignedBy', 'name email')
                .lean(),
            EmployeeShiftAssignment.countDocuments(filter),
        ]);

        return {
            assignments: this.withEffectiveStatus(assignments as any[]),
            pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        };
    }

    /** Full shift history for one employee (newest first). */
    static async getEmployeeShiftHistory(companyId: string, employeeId: string) {
        const assignments = await EmployeeShiftAssignment.find({
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(employeeId),
        })
            .sort({ effectiveFrom: -1, createdAt: -1 })
            .populate('shiftId', 'name code startTime endTime crossesMidnight timezone workingDays weekOffRules rotation isDefault isActive')
            .populate('assignedBy', 'name email')
            .lean();

        return this.withEffectiveStatus(assignments as any[]);
    }

    private static toResolved(s: any, extra: Partial<ResolvedEmployeeShift>): ResolvedEmployeeShift {
        return {
            shiftId: s._id.toString(),
            name: s.name,
            code: s.code,
            startTime: s.startTime,
            endTime: s.endTime,
            crossesMidnight: s.crossesMidnight,
            timezone: s.timezone || DEFAULT_TZ,
            gracePeriodMinutes: s.gracePeriodMinutes ?? 10,
            earlyCheckoutGracePeriodMinutes: s.earlyCheckoutGracePeriodMinutes ?? 5,
            workingDays: s.workingDays?.length ? s.workingDays : [1, 2, 3, 4, 5],
            weekOffRules: s.weekOffRules || [],
            rotation: s.rotation || { type: 'NONE' },
            breakDurationMinutes: s.breakDurationMinutes ?? 0,
            halfDayThresholdMinutes: s.halfDayThresholdMinutes ?? 240,
            fullDayThresholdMinutes: s.fullDayThresholdMinutes ?? 480,
            overtimeThresholdMinutes: s.overtimeThresholdMinutes ?? 0,
            isAssigned: false,
            ...extra,
        };
    }

    /**
     * The shift that applies to an employee on the calendar day of `targetDate` (in `timezone`).
     * Order: their own assignment → company default shift → oldest active shift.
     * Past (expired) assignments count too, so recalculating an old day uses the shift they had then.
     */
    static async resolveEmployeeShift(
        companyId: string,
        employeeId: string,
        targetDate: Date = new Date(),
        timezone = DEFAULT_TZ
    ): Promise<ResolvedEmployeeShift | null> {
        return this.resolveEmployeeShiftForDate(companyId, employeeId, TimezoneUtils.formatDateInTimezone(targetDate, timezone));
    }

    /** Same as resolveEmployeeShift, for a calendar date key ("YYYY-MM-DD"). */
    static async resolveEmployeeShiftForDate(companyId: string, employeeId: string, dayKey: string): Promise<ResolvedEmployeeShift | null> {
        const companyObjId = new Types.ObjectId(companyId);
        const probe = this.dayProbe(dayKey);

        const assignment = await EmployeeShiftAssignment.findOne({
            companyId: companyObjId,
            employeeId: new Types.ObjectId(employeeId),
            status: { $in: LIVE_STATUSES },
            effectiveFrom: { $lte: probe },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: probe } }],
        })
            .populate('shiftId')
            .sort({ effectiveFrom: -1, createdAt: -1 })
            .lean();

        const s: any = assignment?.shiftId;
        if (assignment && s?.isActive) {
            return this.toResolved(s, {
                isAssigned: true,
                source: 'ASSIGNMENT',
                assignmentId: assignment._id.toString(),
                effectiveFrom: dateKey(assignment.effectiveFrom) ?? undefined,
                effectiveTo: dateKey(assignment.effectiveTo),
            });
        }

        const defaultShift = await Shift.findOne({ companyId: companyObjId, isDefault: true, isActive: true }).lean();
        if (defaultShift) return this.toResolved(defaultShift, { isAssigned: false, source: 'DEFAULT' });

        const anyShift = await Shift.findOne({ companyId: companyObjId, isActive: true }).sort({ createdAt: 1 }).lean();
        if (anyShift) return this.toResolved(anyShift, { isAssigned: false, source: 'FALLBACK' });

        return null;
    }

    /**
     * The shift for every day in [startKey, endKey] (same rules as resolveEmployeeShiftForDate),
     * with one assignment query instead of one per day. Used by calendars and reports.
     */
    static async resolveShiftsForRange(
        companyId: string,
        employeeId: string,
        startKey: string,
        endKey: string
    ): Promise<Map<string, ResolvedEmployeeShift | null>> {
        const companyObjId = new Types.ObjectId(companyId);
        const [assignments, defaultShift] = await Promise.all([
            EmployeeShiftAssignment.find({
                companyId: companyObjId,
                employeeId: new Types.ObjectId(employeeId),
                status: { $in: LIVE_STATUSES },
                effectiveFrom: { $lte: new Date(`${endKey}T23:59:59.999Z`) },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: new Date(`${startKey}T00:00:00.000Z`) } }],
            })
                .populate('shiftId')
                .sort({ effectiveFrom: -1, createdAt: -1 })
                .lean(),
            Shift.findOne({ companyId: companyObjId, isDefault: true, isActive: true }).lean(),
        ]);
        const anyShift = defaultShift ? null : await Shift.findOne({ companyId: companyObjId, isActive: true }).sort({ createdAt: 1 }).lean();
        const fallback = defaultShift
            ? this.toResolved(defaultShift, { isAssigned: false, source: 'DEFAULT' })
            : anyShift
              ? this.toResolved(anyShift, { isAssigned: false, source: 'FALLBACK' })
              : null;

        const out = new Map<string, ResolvedEmployeeShift | null>();
        for (let key = startKey; key <= endKey; key = TimezoneUtils.addDaysToDateString(key, 1)) {
            const a: any = (assignments as any[]).find((x) => {
                const from = dateKey(x.effectiveFrom)!;
                const to = dateKey(x.effectiveTo);
                return from <= key && (!to || to >= key) && x.shiftId?.isActive;
            });
            out.set(
                key,
                a
                    ? this.toResolved(a.shiftId, {
                          isAssigned: true,
                          source: 'ASSIGNMENT',
                          assignmentId: a._id.toString(),
                          effectiveFrom: dateKey(a.effectiveFrom) ?? undefined,
                          effectiveTo: dateKey(a.effectiveTo),
                      })
                    : fallback
            );
        }
        return out;
    }

    /**
     * The shifts of many people over [startKey, endKey] (same rules as resolveEmployeeShiftForDate)
     * with one assignment query. `fallback` is what people without an assignment work.
     */
    static async loadSchedule(companyId: string, employeeIds: string[], startKey: string, endKey: string) {
        const companyObjId = new Types.ObjectId(companyId);
        const [assignments, defaultShift] = await Promise.all([
            EmployeeShiftAssignment.find({
                companyId: companyObjId,
                employeeId: { $in: employeeIds.map((id) => new Types.ObjectId(id)) },
                status: { $in: LIVE_STATUSES },
                effectiveFrom: { $lte: new Date(`${endKey}T23:59:59.999Z`) },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: new Date(`${startKey}T00:00:00.000Z`) } }],
            })
                .populate('shiftId')
                .sort({ effectiveFrom: -1, createdAt: -1 })
                .lean(),
            Shift.findOne({ companyId: companyObjId, isDefault: true, isActive: true }).lean(),
        ]);
        const usual = defaultShift ?? (await Shift.findOne({ companyId: companyObjId, isActive: true }).sort({ createdAt: 1 }).lean());
        const fallback = usual ? this.toResolved(usual, { isAssigned: false, source: defaultShift ? 'DEFAULT' : 'FALLBACK' }) : null;

        const byEmployee = new Map<string, Array<{ from: string; to: string | null; shift: ResolvedEmployeeShift }>>();
        for (const a of assignments as any[]) {
            if (!a.shiftId?.isActive) continue;
            const key = String(a.employeeId);
            const list = byEmployee.get(key) || [];
            list.push({ from: dateKey(a.effectiveFrom)!, to: dateKey(a.effectiveTo), shift: this.toResolved(a.shiftId, { isAssigned: true, source: 'ASSIGNMENT' }) });
            byEmployee.set(key, list);
        }
        return {
            fallback,
            shiftOn: (employeeId: string, key: string): ResolvedEmployeeShift | null =>
                byEmployee.get(employeeId)?.find((a) => a.from <= key && (!a.to || a.to >= key))?.shift ?? fallback,
        };
    }

    /**
     * End an assignment.
     *  - Not started yet → CANCELLED.
     *  - Running → its last day becomes today (kept as history, so past attendance still uses it).
     */
    static async endAssignment(companyId: string, assignmentId: string, actorId: string, reason?: string) {
        const assignment = await EmployeeShiftAssignment.findOne({
            _id: new Types.ObjectId(assignmentId),
            companyId: new Types.ObjectId(companyId),
        });
        if (!assignment) throw AppError.notFound('Shift assignment not found.');
        if (assignment.status === 'CANCELLED') throw AppError.badRequest('This assignment is already cancelled.');

        const today = this.todayKey();
        const currentStatus = this.effectiveStatus(assignment, today);
        if (currentStatus === 'EXPIRED') throw AppError.badRequest('This assignment has already ended.');

        if (currentStatus === 'SCHEDULED') {
            assignment.status = 'CANCELLED';
        } else {
            assignment.effectiveTo = new Date(`${today}T23:59:59.999Z`);
            assignment.status = 'ACTIVE'; // reads as EXPIRED from tomorrow
        }
        if (reason) assignment.reason = reason.trim().slice(0, 500);
        await assignment.save();

        AuditLogService.log({
            action: AuditAction.SHIFT_ASSIGNMENT_ENDED,
            actorId,
            companyId,
            metadata: {
                assignmentId,
                employeeId: assignment.employeeId.toString(),
                mode: currentStatus === 'SCHEDULED' ? 'cancelled' : 'ended',
            },
            description: currentStatus === 'SCHEDULED' ? 'Cancelled a scheduled shift assignment' : 'Ended shift assignment for employee',
        });

        const plain: any = assignment.toObject();
        return { ...plain, status: this.effectiveStatus(plain, today) };
    }

    /** Assignments overlapping a date window, for the calendar (daily / weekly / monthly). */
    static async getScheduleCalendar(companyId: string, query: ShiftCalendarQuery, onlyEmployeeIds: string[] | null = null) {
        const companyObjId = new Types.ObjectId(companyId);
        const [y, m] = this.todayKey().split('-').map(Number);

        const start = query.startDate ? this.parseStartDate(query.startDate) : new Date(Date.UTC(y, m - 1, 1));
        const end = (query.endDate ? this.parseEndDate(query.endDate) : null) || new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
        if (end < start) throw AppError.badRequest('endDate cannot be earlier than startDate.');
        if (end.getTime() - start.getTime() > 93 * DAY_MS) throw AppError.badRequest('Calendar range can be at most 3 months.');

        const filter: Record<string, any> = {
            companyId: companyObjId,
            ...this.limitedTo(onlyEmployeeIds),
            status: { $in: LIVE_STATUSES },
            effectiveFrom: { $lte: end },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }],
        };
        if (query.shiftId) filter.shiftId = new Types.ObjectId(query.shiftId);
        if (query.employeeId) filter.employeeId = new Types.ObjectId(query.employeeId);
        if (query.teamId) {
            const team = await Team.findOne({ _id: new Types.ObjectId(query.teamId), companyId: companyObjId }).lean();
            filter.employeeId = { $in: team?.memberIds || [] };
        }

        const [assignments, defaultShift] = await Promise.all([
            EmployeeShiftAssignment.find(filter)
                .populate('employeeId', 'name fullName email avatar department designation status')
                .populate('shiftId', 'name code startTime endTime crossesMidnight timezone workingDays weekOffRules rotation breakDurationMinutes isDefault isActive')
                .sort({ effectiveFrom: 1 })
                .lean(),
            Shift.findOne({ companyId: companyObjId, isDefault: true, isActive: true }).lean(),
        ]);

        return {
            startDate: dateKey(start),
            endDate: dateKey(end),
            assignments: this.withEffectiveStatus(assignments as any[]),
            defaultShift: defaultShift || null,
        };
    }
}
