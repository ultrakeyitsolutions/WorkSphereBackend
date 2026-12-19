import { buildSearchRegex } from '../../utils/regex';
import { Types } from 'mongoose';
import { Shift } from './shift.model';
import { EmployeeShiftAssignment } from './employee-shift-assignment.model';
import { CreateShiftDto, UpdateShiftDto, ShiftListQuery, ShiftOverviewCounts, ShiftAssignmentStatus } from './shift.types';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import User from '../users/user.model';
import { Attendance } from '../attendance/attendance.model';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { TimezoneUtils } from '../attendance/utils/timezone.utils';
import { normaliseSchedulePattern, isScheduledWorkingDay } from './work-schedule';
import { LeaveRequest } from '../attendance/leave.model';
import { LeaveStatus } from '../attendance/attendance.types';
import { HolidayResolver, EmployeeHolidayContext } from '../attendance/holiday-resolver';

const DEFAULT_TZ = 'Asia/Kolkata';
const LIVE_STATUSES: ShiftAssignmentStatus[] = ['ACTIVE', 'SCHEDULED', 'EXPIRED'];

/** Today's calendar date in the company timezone, as an instant inside the stored day (assignments store whole UTC days). */
const todayProbe = (timezone = DEFAULT_TZ) => new Date(`${TimezoneUtils.formatDateInTimezone(new Date(), timezone)}T12:00:00.000Z`);
/** Assignments covering `probe` (any non-cancelled status — status is derived from dates). */
const coveringFilter = (probe: Date) => ({
    status: { $in: LIVE_STATUSES },
    effectiveFrom: { $lte: probe },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: probe } }],
});

export class ShiftService {
    /**
     * Create a new Shift in the company.
     */
    static async createShift(companyId: string, userId: string, dto: CreateShiftDto) {
        const cleanCode = dto.code.trim().toUpperCase();

        const existing = await Shift.findOne({
            companyId: new Types.ObjectId(companyId),
            code: cleanCode,
        }).lean();

        if (existing) {
            throw AppError.conflict(`Shift with code "${cleanCode}" already exists in this company.`);
        }

        const [sH, sM] = dto.startTime.split(':').map(Number);
        const [eH, eM] = dto.endTime.split(':').map(Number);
        const crossesMidnight = (eH * 60 + eM) <= (sH * 60 + sM);

        if (dto.isDefault) {
            await Shift.updateMany(
                { companyId: new Types.ObjectId(companyId), isDefault: true },
                { $set: { isDefault: false } }
            );
        }

        const shift = await Shift.create({
            companyId: new Types.ObjectId(companyId),
            name: dto.name.trim(),
            code: cleanCode,
            startTime: dto.startTime.trim(),
            endTime: dto.endTime.trim(),
            crossesMidnight,
            timezone: dto.timezone || 'Asia/Kolkata',
            gracePeriodMinutes: dto.gracePeriodMinutes ?? 10,
            earlyCheckoutGracePeriodMinutes: dto.earlyCheckoutGracePeriodMinutes ?? 5,
            workingDays: dto.workingDays && dto.workingDays.length > 0 ? dto.workingDays : [1, 2, 3, 4, 5],
            breakDurationMinutes: dto.breakDurationMinutes ?? 0,
            halfDayThresholdMinutes: dto.halfDayThresholdMinutes ?? 240,
            fullDayThresholdMinutes: dto.fullDayThresholdMinutes ?? 480,
            overtimeThresholdMinutes: dto.overtimeThresholdMinutes ?? 0,
            ...normaliseSchedulePattern({ weekOffRules: dto.weekOffRules, rotation: dto.rotation }),
            isActive: dto.isDefault ? true : dto.isActive !== undefined ? dto.isActive : true,
            isDefault: dto.isDefault || false,
            description: dto.description || '',
            createdBy: new Types.ObjectId(userId),
            updatedBy: new Types.ObjectId(userId),
        });

        AuditLogService.log({
            action: AuditAction.SHIFT_CREATED,
            actorId: userId,
            companyId,
            metadata: { shiftId: shift._id.toString(), name: shift.name, code: shift.code },
            description: `Shift "${shift.name}" (${shift.code}) was created`,
        });

        return shift;
    }

    /**
     * Get paginated shifts for a company with assigned employee counts.
     */
    static async getShifts(companyId: string, query: ShiftListQuery) {
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
        const skip = (page - 1) * limit;

        const filter: Record<string, any> = {
            companyId: new Types.ObjectId(companyId),
        };

        if (query.isActive !== undefined && query.isActive !== '') {
            filter.isActive = query.isActive === 'true' || query.isActive === true;
        }

        if (query.search && query.search.trim()) {
            const searchRegex = buildSearchRegex(query.search);
            filter.$or = [
                { name: searchRegex },
                { code: searchRegex },
                { description: searchRegex },
            ];
        }

        const sortField = query.sortBy || 'createdAt';
        const sortOrder = query.sortOrder === 'asc' ? 1 : -1;

        const [shifts, total] = await Promise.all([
            Shift.find(filter)
                .sort({ isDefault: -1, [sortField]: sortOrder })
                .skip(skip)
                .limit(limit)
                .populate('createdBy', 'name email')
                .populate('updatedBy', 'name email')
                .lean(),
            Shift.countDocuments(filter),
        ]);

        // Aggregate active assigned employee count per shift in one single query
        const shiftIds = shifts.map((s) => s._id);
        const probe = todayProbe();
        const countBy = (match: Record<string, any>) =>
            EmployeeShiftAssignment.aggregate([
                { $match: { companyId: new Types.ObjectId(companyId), shiftId: { $in: shiftIds }, ...match } },
                { $group: { _id: '$shiftId', ids: { $addToSet: '$employeeId' } } },
                { $project: { _id: 1, n: { $size: '$ids' } } },
            ]);

        // Working this shift today, and starting it on a future date
        const [currentCounts, upcomingCounts] = await Promise.all([
            countBy(coveringFilter(probe)),
            countBy({ status: { $in: LIVE_STATUSES }, effectiveFrom: { $gt: probe } }),
        ]);
        const currentMap = new Map<string, number>(currentCounts.map((c) => [c._id.toString(), c.n]));
        const upcomingMap = new Map<string, number>(upcomingCounts.map((c) => [c._id.toString(), c.n]));

        // People with no assignment of their own work the default shift: count them there too
        const hasDefault = shifts.some((s) => s.isDefault && s.isActive);
        const onDefault = hasDefault ? (await this.todayCoverage(companyId, probe)).onDefault.size : 0;

        const enrichedShifts = shifts.map((s) => {
            const assigned = currentMap.get(s._id.toString()) || 0;
            const viaDefault = s.isDefault && s.isActive ? onDefault : 0;
            return {
                ...s,
                assignedEmployeesCount: assigned,
                defaultEmployeesCount: viaDefault,
                totalStaffCount: assigned + viaDefault,
                upcomingEmployeesCount: upcomingMap.get(s._id.toString()) || 0,
            };
        });

        return {
            shifts: enrichedShifts,
            pagination: {
                total,
                page,
                limit,
                pages: Math.ceil(total / limit),
            },
        };
    }

    /**
     * Get a single shift by ID.
     */
    static async getShiftById(companyId: string, shiftId: string) {
        const shift = await Shift.findOne({
            _id: new Types.ObjectId(shiftId),
            companyId: new Types.ObjectId(companyId),
        })
            .populate('createdBy', 'name email')
            .populate('updatedBy', 'name email')
            .lean();

        if (!shift) {
            throw AppError.notFound('Shift not found in this company.');
        }

        const probe = todayProbe();
        const base = { companyId: new Types.ObjectId(companyId), shiftId: new Types.ObjectId(shiftId) };
        const [current, upcoming] = await Promise.all([
            EmployeeShiftAssignment.distinct('employeeId', { ...base, ...coveringFilter(probe) }),
            EmployeeShiftAssignment.distinct('employeeId', { ...base, status: { $in: LIVE_STATUSES }, effectiveFrom: { $gt: probe } }),
        ]);

        const viaDefault = shift.isDefault && shift.isActive ? (await this.todayCoverage(companyId, probe)).onDefault.size : 0;
        return {
            ...shift,
            assignedEmployeesCount: current.length,
            defaultEmployeesCount: viaDefault,
            totalStaffCount: current.length + viaDefault,
            upcomingEmployeesCount: upcoming.length,
        };
    }

    /**
     * Update an existing shift.
     */
    static async updateShift(companyId: string, shiftId: string, userId: string, dto: UpdateShiftDto) {
        const shift = await Shift.findOne({
            _id: new Types.ObjectId(shiftId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!shift) {
            throw AppError.notFound('Shift not found.');
        }

        if (dto.code) {
            const cleanCode = dto.code.trim().toUpperCase();
            if (cleanCode !== shift.code) {
                const duplicate = await Shift.findOne({
                    companyId: new Types.ObjectId(companyId),
                    code: cleanCode,
                    _id: { $ne: shift._id },
                }).lean();

                if (duplicate) {
                    throw AppError.conflict(`Shift with code "${cleanCode}" already exists in this company.`);
                }
                shift.code = cleanCode;
            }
        }

        if (dto.name) shift.name = dto.name.trim();
        if (dto.startTime) shift.startTime = dto.startTime.trim();
        if (dto.endTime) shift.endTime = dto.endTime.trim();

        if (dto.startTime || dto.endTime) {
            const [sH, sM] = shift.startTime.split(':').map(Number);
            const [eH, eM] = shift.endTime.split(':').map(Number);
            shift.crossesMidnight = (eH * 60 + eM) <= (sH * 60 + sM);
        }

        if (dto.timezone) shift.timezone = dto.timezone;
        if (dto.gracePeriodMinutes !== undefined) shift.gracePeriodMinutes = dto.gracePeriodMinutes;
        if (dto.earlyCheckoutGracePeriodMinutes !== undefined) shift.earlyCheckoutGracePeriodMinutes = dto.earlyCheckoutGracePeriodMinutes;
        if (dto.workingDays && dto.workingDays.length > 0) shift.workingDays = dto.workingDays;
        if (dto.breakDurationMinutes !== undefined) shift.breakDurationMinutes = dto.breakDurationMinutes;
        if (dto.halfDayThresholdMinutes !== undefined) shift.halfDayThresholdMinutes = dto.halfDayThresholdMinutes;
        if (dto.fullDayThresholdMinutes !== undefined) shift.fullDayThresholdMinutes = dto.fullDayThresholdMinutes;
        if (dto.overtimeThresholdMinutes !== undefined) shift.overtimeThresholdMinutes = dto.overtimeThresholdMinutes;
        if (dto.weekOffRules !== undefined || dto.rotation !== undefined) {
            const next = normaliseSchedulePattern({
                weekOffRules: dto.weekOffRules !== undefined ? dto.weekOffRules : (shift.weekOffRules as any),
                rotation: dto.rotation !== undefined ? dto.rotation : (shift.rotation as any),
            });
            shift.weekOffRules = next.weekOffRules as any;
            shift.rotation = next.rotation as any;
        }
        if (dto.isActive !== undefined) shift.isActive = dto.isActive;
        if (dto.description !== undefined) shift.description = dto.description;

        if (dto.isDefault && !shift.isDefault) {
            await Shift.updateMany(
                { companyId: new Types.ObjectId(companyId), isDefault: true },
                { $set: { isDefault: false } }
            );
            shift.isDefault = true;
        } else if (dto.isDefault === false) {
            shift.isDefault = false;
        }

        // The company default is what everyone without an assignment works, so it must stay active.
        if (shift.isDefault && dto.isActive === false) {
            throw AppError.badRequest('The default shift cannot be deactivated. Make another shift the default first.');
        }
        if (shift.isDefault) shift.isActive = true;

        shift.updatedBy = new Types.ObjectId(userId);
        await shift.save();

        AuditLogService.log({
            action: AuditAction.SHIFT_UPDATED,
            actorId: userId,
            companyId,
            metadata: { shiftId: shift._id.toString(), name: shift.name, code: shift.code },
            description: `Shift "${shift.name}" (${shift.code}) was updated`,
        });

        return shift;
    }

    /**
     * Soft delete or deactivate a shift.
     */
    static async deactivateShift(companyId: string, shiftId: string, userId: string) {
        const shift = await Shift.findOne({
            _id: new Types.ObjectId(shiftId),
            companyId: new Types.ObjectId(companyId),
        });

        if (!shift) {
            throw AppError.notFound('Shift not found.');
        }

        if (shift.isDefault) {
            throw AppError.badRequest('The default shift cannot be deactivated. Make another shift the default first.');
        }

        shift.isActive = false;
        shift.updatedBy = new Types.ObjectId(userId);
        await shift.save();

        AuditLogService.log({
            action: AuditAction.SHIFT_DEACTIVATED,
            actorId: userId,
            companyId,
            metadata: { shiftId: shift._id.toString(), name: shift.name, code: shift.code },
            description: `Shift "${shift.name}" (${shift.code}) was deactivated`,
        });

        return shift;
    }

    /** Active people of the company (members ∪ active users), as id strings. */
    private static async activeEmployeeIds(companyObjId: Types.ObjectId): Promise<Set<string>> {
        const [memberIds, userIds] = await Promise.all([
            CompanyMember.distinct('userId', { companyId: companyObjId, status: 'ACTIVE' }),
            User.distinct('_id', { companyId: companyObjId, isActive: true, isDeleted: false }),
        ]);
        return new Set([...memberIds, ...userIds].map(String));
    }

    /**
     * Who works which shift on the probe day: their own assignment (to an active shift), else the default.
     * `onDefault` = active people with no assignment of their own (they work the default shift, if there is one).
     */
    private static async todayCoverage(companyId: string, probe: Date) {
        const companyObjId = new Types.ObjectId(companyId);
        const [active, assignments] = await Promise.all([
            this.activeEmployeeIds(companyObjId),
            EmployeeShiftAssignment.find({ companyId: companyObjId, ...coveringFilter(probe) })
                .select('employeeId shiftId effectiveFrom createdAt')
                .populate('shiftId', 'isActive')
                .sort({ effectiveFrom: -1, createdAt: -1 })
                .lean(),
        ]);
        const byEmployee = new Map<string, string>(); // employeeId → shiftId
        for (const a of assignments as any[]) {
            const emp = String(a.employeeId);
            if (!active.has(emp) || byEmployee.has(emp) || !a.shiftId?.isActive) continue;
            byEmployee.set(emp, String(a.shiftId._id));
        }
        const onDefault = new Set([...active].filter((id) => !byEmployee.has(id)));
        return { active, byEmployee, onDefault };
    }

    /**
     * Shift overview for today (company timezone):
     *  - assignedEmployees: people with their own assignment today; noAssignment: people on the default shift
     *    (or, with no default shift, people without any shift).
     *  - notCheckedIn: people whose shift works today (week-off rules / rotations applied), who are not on a
     *    holiday or approved full-day leave, and have not checked in.
     *  - upcomingShifts: active shifts working today that start later today (in their own timezone).
     */
    static async getShiftOverview(companyId: string): Promise<ShiftOverviewCounts> {
        const companyObjId = new Types.ObjectId(companyId);
        const now = new Date();
        const tz = await TimezoneUtils.getCompanyTimezone(companyId);
        const todayStr = TimezoneUtils.formatDateInTimezone(now, tz);
        const probe = todayProbe(tz);

        const [totalShifts, activeShiftDocs, coverage, checkedIn, currentlyWorking, leaves, holidayList] = await Promise.all([
            Shift.countDocuments({ companyId: companyObjId }),
            Shift.find({ companyId: companyObjId, isActive: true }).lean(),
            this.todayCoverage(companyId, probe),
            Attendance.distinct('employeeId', { companyId: companyObjId, date: todayStr, 'actual.firstCheckIn': { $ne: null } }),
            Attendance.countDocuments({
                companyId: companyObjId,
                date: todayStr,
                'actual.firstCheckIn': { $ne: null },
                'actual.lastCheckOut': null,
            }),
            LeaveRequest.find({
                companyId: companyObjId,
                status: LeaveStatus.APPROVED,
                startDate: { $lte: todayStr },
                endDate: { $gte: todayStr },
            })
                .select('employeeId durationType')
                .lean(),
            HolidayResolver.loadRange(companyId, todayStr, todayStr),
        ]);

        const shiftsById = new Map(activeShiftDocs.map((s: any) => [String(s._id), s]));
        const defaultShift: any = activeShiftDocs.find((s: any) => s.isDefault) || null;
        const worksToday = (shift: any) => !!shift && isScheduledWorkingDay(shift, todayStr);

        // Holiday context only when there is a holiday today (scoped holidays need team / designation)
        const contexts = new Map<string, EmployeeHolidayContext>();
        const anyHolidayToday = holidayList.length > 0;
        const contextFor = async (empId: string) => {
            if (!contexts.has(empId)) contexts.set(empId, await HolidayResolver.employeeContext(companyId, empId));
            return contexts.get(empId)!;
        };

        const checkedInSet = new Set(checkedIn.map(String));
        const onLeave = new Set(leaves.filter((l: any) => l.durationType !== 'HALF_DAY').map((l: any) => String(l.employeeId)));

        let notCheckedIn = 0;
        for (const empId of coverage.active) {
            if (checkedInSet.has(empId) || onLeave.has(empId)) continue;
            const shiftId = coverage.byEmployee.get(empId);
            const shift = shiftId ? shiftsById.get(shiftId) : defaultShift;
            if (!shift) continue;
            let day = { holiday: null as any, workingDay: null as any };
            if (anyHolidayToday) day = HolidayResolver.pick(holidayList, todayStr, await contextFor(empId), String(shift._id));
            if (day.holiday && !day.holiday.isHalfDay) continue;
            if (!day.workingDay && !worksToday(shift)) continue;
            notCheckedIn++;
        }

        const upcomingShifts = activeShiftDocs.filter((s: any) => {
            const stz = s.timezone || tz;
            const localDay = TimezoneUtils.formatDateInTimezone(now, stz);
            if (!isScheduledWorkingDay(s, localDay)) return false;
            return TimezoneUtils.constructDateTimeInTimezone(localDay, s.startTime, stz).getTime() > now.getTime();
        }).length;

        return {
            totalShifts,
            activeShifts: activeShiftDocs.length,
            assignedEmployees: coverage.byEmployee.size,
            currentlyWorking,
            notCheckedIn,
            upcomingShifts,
            noAssignment: coverage.onDefault.size,
            overnightShifts: activeShiftDocs.filter((s: any) => s.crossesMidnight).length,
            defaultShiftName: defaultShift?.name || null,
        };
    }
}
