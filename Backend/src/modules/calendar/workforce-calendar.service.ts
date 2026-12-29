/**
 * The workforce side of the calendar: working days, holidays, weekly offs, shifts, leave and
 * attendance in one feed. Read-only. It owns no data: shifts come from
 * EmployeeShiftAssignmentService, day rules from HolidayResolver, leave and attendance from
 * their own collections. Each part is returned only when its module is open to the viewer.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { WorkforceScope } from '../access-control/workforce-scope.service';
import { Attendance } from '../attendance/attendance.model';
import { LeaveStatus } from '../attendance/attendance.types';
import { EmployeeHolidayContext, HolidayDay, HolidayResolver } from '../attendance/holiday-resolver';
import { LeaveRequest } from '../attendance/leave.model';
import { OptionalHolidaySelection } from '../attendance/optional-holiday-selection.model';
import { TimezoneUtils } from '../attendance/utils/timezone.utils';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import { TeamAccessService } from '../manager/services/team-access.service';
import { Department } from '../organization/department.model';
import { DepartmentMembership } from '../organization/department-membership.model';
import { EmployeeShiftAssignmentService } from '../shifts/employee-shift-assignment.service';
import { Shift } from '../shifts/shift.model';
import type { ResolvedEmployeeShift } from '../shifts/shift.types';
import { Team } from '../teams/team.model';
import User from '../users/user.model';
import { DayKind, dayKind, ScheduleStatus, shiftPeriod, ShiftPeriod } from './workforce-calendar';

const MAX_RANGE_DAYS = 93;
/** People named per shift or leave list in a range; one day on its own returns everyone. */
const PREVIEW_PEOPLE = 4;

export interface WorkforceModules {
    shifts: boolean;
    shiftRequests: boolean;
    leave: boolean;
    attendance: boolean;
}

export interface WorkforceFilters {
    startDate: string;
    endDate: string;
    employeeIds?: string[];
    departmentIds?: string[];
    teamIds?: string[];
    managerIds?: string[];
    shiftIds?: string[];
    periods?: ShiftPeriod[];
    statuses?: ScheduleStatus[];
}

export type WorkforcePeopleFilters = Pick<WorkforceFilters, 'employeeIds' | 'departmentIds' | 'teamIds' | 'managerIds'>;

interface Person {
    id: string;
    name: string;
    email: string;
    avatar: string | null;
    designation: string;
    designationId: string | null;
    departmentIds: string[];
    department: string;
    teamIds: string[];
    isManager: boolean;
}

const oid = (id: string) => new Types.ObjectId(id);

export class WorkforceCalendarService {
    /** Active people of the company the viewer may see (clients are not staff). */
    private static async loadPeople(companyId: string, scope: WorkforceScope) {
        const company = oid(companyId);
        const only = scope.employeeIds ? { $in: scope.employeeIds.map(oid) } : null;
        const [members, accounts, teams, departments, memberships] = await Promise.all([
            CompanyMember.find({ companyId: company, ...(only ? { userId: only } : {}) })
                .select('userId designationId memberType status')
                .populate('designationId', 'name')
                .lean(),
            User.find({ companyId: company, isActive: true, isDeleted: false, ...(only ? { _id: only } : {}) }).select('name email avatar').lean(),
            Team.find({ companyId: company, isActive: true, isArchived: false }).select('name memberIds leadId').lean(),
            Department.find({ companyId: company, status: 'ACTIVE' }).select('name').lean(),
            DepartmentMembership.find({ companyId: company, status: 'ACTIVE' }).select('companyMemberId departmentId isPrimary').lean(),
        ]);

        // Members whose home company is another one are not in `accounts`.
        const accountById = new Map((accounts as any[]).map((u) => [String(u._id), u]));
        const elsewhere = (members as any[]).filter((m) => m.status === 'ACTIVE' && !accountById.has(String(m.userId))).map((m) => m.userId);
        if (elsewhere.length) {
            const others = await User.find({ _id: { $in: elsewhere }, isActive: true, isDeleted: false }).select('name email avatar').lean();
            for (const u of others as any[]) accountById.set(String(u._id), u);
        }

        const memberByUser = new Map((members as any[]).map((m) => [String(m.userId), m]));
        const departmentName = new Map((departments as any[]).map((d) => [String(d._id), d.name as string]));
        const departmentsOf = new Map<string, string[]>();
        for (const m of [...(memberships as any[])].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))) {
            if (!departmentName.has(String(m.departmentId))) continue;
            const key = String(m.companyMemberId);
            departmentsOf.set(key, [...(departmentsOf.get(key) || []), String(m.departmentId)]);
        }
        const teamsOf = new Map<string, string[]>();
        for (const t of teams as any[]) {
            for (const id of new Set([...(t.memberIds || []), ...(t.leadId ? [t.leadId] : [])].map(String))) {
                teamsOf.set(id, [...(teamsOf.get(id) || []), String(t._id)]);
            }
        }

        const people: Person[] = [];
        for (const [id, user] of accountById) {
            const member = memberByUser.get(id);
            if (member && (member.status !== 'ACTIVE' || member.memberType === 'CLIENT')) continue;
            const departmentIds = member ? departmentsOf.get(String(member._id)) || [] : [];
            const designation = member?.designationId?.name || '';
            people.push({
                id,
                name: user.name || user.email || 'Team member',
                email: user.email || '',
                avatar: user.avatar || null,
                designation,
                designationId: member?.designationId?._id ? String(member.designationId._id) : null,
                // Companies that have not set up departments use designations as before.
                departmentIds: departmentName.size ? departmentIds : member?.designationId?._id ? [String(member.designationId._id)] : [],
                department: departmentName.size ? departmentName.get(departmentIds[0]) || '' : designation,
                teamIds: teamsOf.get(id) || [],
                isManager: member?.memberType === 'MANAGER',
            });
        }
        people.sort((a, b) => a.name.localeCompare(b.name));
        return { people, teams: teams as any[], departmentName };
    }

    /** What the filter menus offer: only people, teams and departments the viewer may see. */
    static async getOptions(companyId: string, scope: WorkforceScope, modules: WorkforceModules) {
        const [{ people, teams, departmentName }, shifts] = await Promise.all([
            this.loadPeople(companyId, scope),
            modules.shifts
                ? Shift.find({ companyId: oid(companyId), isActive: true }).sort({ startTime: 1, name: 1 }).lean()
                : Promise.resolve([]),
        ]);
        const inTeams = new Set(people.flatMap((p) => p.teamIds));
        const departments = new Map<string, string>();
        for (const p of people) {
            for (const id of p.departmentIds) departments.set(id, departmentName.get(id) || p.designation);
        }
        const others = scope.kind !== 'self';
        return {
            people: others ? people.map(({ id, name, email, avatar, designation, department }) => ({ id, name, email, avatar, designation, department })) : [],
            departments: others ? [...departments].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)) : [],
            teams: others ? teams.filter((t) => inTeams.has(String(t._id))).map((t) => ({ id: String(t._id), name: t.name as string })).sort((a, b) => a.name.localeCompare(b.name)) : [],
            managers: scope.kind === 'company' ? people.filter((p) => p.isManager).map((p) => ({ id: p.id, name: p.name })) : [],
            shifts: (shifts as any[]).map((s) => ({ ...s, _id: String(s._id), period: shiftPeriod(s) })),
        };
    }

    /** Active staff the viewer may see, narrowed by employee, department, team or manager. */
    static async listPeople(companyId: string, scope: WorkforceScope, f: WorkforcePeopleFilters): Promise<Person[]> {
        return this.applyFilters(companyId, (await this.loadPeople(companyId, scope)).people, f);
    }

    private static async applyFilters(companyId: string, people: Person[], f: WorkforcePeopleFilters): Promise<Person[]> {
        let list = people;
        const keep = (ids: string[] | undefined, of: (p: Person) => string[]) => {
            if (!ids?.length) return;
            const wanted = new Set(ids);
            list = list.filter((p) => of(p).some((id) => wanted.has(id)));
        };
        keep(f.employeeIds, (p) => [p.id]);
        keep(f.departmentIds, (p) => p.departmentIds);
        keep(f.teamIds, (p) => p.teamIds);
        if (f.managerIds?.length) {
            const managers = new Set(people.filter((p) => p.isManager).map((p) => p.id));
            const scopes = await Promise.all(f.managerIds.filter((id) => managers.has(id)).map((id) => TeamAccessService.resolveScope(companyId, id)));
            const managed = new Set(scopes.flatMap((s) => s.allAccessibleEmployeeIds.map(String)));
            list = list.filter((p) => managed.has(p.id));
        }
        return list;
    }

    static async getCalendar(companyId: string, scope: WorkforceScope, modules: WorkforceModules, f: WorkforceFilters) {
        if (f.endDate < f.startDate) throw AppError.badRequest('endDate cannot be earlier than startDate.');
        const dates = TimezoneUtils.getDateRangeArray(f.startDate, f.endDate);
        if (dates.length > MAX_RANGE_DAYS) throw AppError.badRequest('Calendar range can be at most 3 months.');
        const company = oid(companyId);
        const detail = dates.length === 1;

        const [{ people: visible }, holidays, timezone] = await Promise.all([
            this.loadPeople(companyId, scope),
            HolidayResolver.loadRange(companyId, f.startDate, f.endDate),
            TimezoneUtils.getCompanyTimezone(companyId),
        ]);
        const people = await this.applyFilters(companyId, visible, f);
        const ids = people.map((p) => oid(p.id));

        const [schedule, leaves, attendance, picks] = await Promise.all([
            EmployeeShiftAssignmentService.loadSchedule(companyId, people.map((p) => p.id), f.startDate, f.endDate),
            modules.leave
                ? LeaveRequest.find({
                      companyId: company, employeeId: { $in: ids }, status: { $in: [LeaveStatus.APPROVED, LeaveStatus.PENDING] },
                      startDate: { $lte: f.endDate }, endDate: { $gte: f.startDate },
                  }).select('employeeId leaveType durationType halfDayPeriod startDate endDate status').lean()
                : Promise.resolve([]),
            modules.attendance && detail
                ? Attendance.find({ companyId: company, employeeId: { $in: ids }, date: f.startDate }).select('employeeId status actual metrics').lean()
                : Promise.resolve([]),
            holidays.some((h) => h.type === 'OPTIONAL')
                ? OptionalHolidaySelection.find({ companyId: company, employeeId: { $in: ids } }).select('employeeId holidayId date').lean()
                : Promise.resolve([]),
        ]);

        const picksOf = new Map<string, Set<string>>();
        for (const p of picks as any[]) {
            const key = String(p.employeeId);
            if (!picksOf.has(key)) picksOf.set(key, new Set());
            picksOf.get(key)!.add(`${p.holidayId}|${p.date}`);
        }
        const contexts = new Map<string, EmployeeHolidayContext>(people.map((p) => [p.id, {
            teamIds: new Set(p.teamIds), designationId: p.designationId, optionalPicks: picksOf.get(p.id) || new Set<string>(),
        }]));
        const leavesOf = new Map<string, any[]>();
        for (const l of leaves as any[]) leavesOf.set(String(l.employeeId), [...(leavesOf.get(String(l.employeeId)) || []), l]);
        const attendanceOf = new Map((attendance as any[]).map((a) => [String(a.employeeId), a]));

        const wantedShifts = f.shiftIds?.length ? new Set(f.shiftIds) : null;
        const wantedPeriods = f.periods?.length ? new Set(f.periods) : null;
        const shows = (status: ScheduleStatus) => !f.statuses?.length || f.statuses.includes(status);
        const matchesShift = (s: ResolvedEmployeeShift | null) =>
            (!wantedShifts || (!!s && wantedShifts.has(s.shiftId))) && (!wantedPeriods || (!!s && wantedPeriods.has(shiftPeriod(s))));

        // One person in view: their own working days. Several: the company's.
        const single = people.length === 1 ? people[0] : null;
        const shiftsSeen = new Map<string, ResolvedEmployeeShift>();
        const patternCache = new Map<string, DayKind>();
        const ref = (p: Person) => ({ id: p.id, name: p.name, avatar: p.avatar, department: p.department });

        const days = dates.map((date) => {
            const todays = holidays.filter((h) => h.date === date);
            const personalDay = (p: Person, shift: ResolvedEmployeeShift | null): HolidayDay | undefined =>
                todays.length ? HolidayResolver.pick(todays, date, contexts.get(p.id)!, shift?.shiftId) : undefined;
            const kindFor = (shift: ResolvedEmployeeShift | null, day: HolidayDay | undefined): DayKind => {
                if (day?.holiday || day?.workingDay) return dayKind(shift, date, day);
                const key = `${shift?.shiftId}|${date}`;
                if (!patternCache.has(key)) patternCache.set(key, dayKind(shift, date, undefined));
                return patternCache.get(key)!;
            };

            const groups = new Map<string, any>();
            const onLeave: any[] = [];
            const off: any[] = [];
            for (const p of people) {
                const shift = schedule.shiftOn(p.id, date);
                if (!matchesShift(shift)) continue;
                if (kindFor(shift, personalDay(p, shift)) !== 'working') {
                    if (shows('off')) off.push(ref(p));
                    continue;
                }
                const leave = (leavesOf.get(p.id) || []).find((l) => l.startDate <= date && l.endDate >= date);
                if (leave) {
                    if (shows(leave.status === LeaveStatus.APPROVED ? 'on_leave' : 'leave_pending')) onLeave.push({
                        id: String(leave._id), person: ref(p), leaveType: leave.leaveType, durationType: leave.durationType,
                        halfDayPeriod: leave.halfDayPeriod || null, status: leave.status, startDate: leave.startDate, endDate: leave.endDate,
                    });
                    if (leave.status === LeaveStatus.APPROVED && leave.durationType === 'FULL_DAY') continue;
                }
                if (!modules.shifts || !shift || !shows('scheduled')) continue;
                shiftsSeen.set(shift.shiftId, shift);
                const group = groups.get(shift.shiftId) || { shiftId: shift.shiftId, count: 0, people: [] };
                group.count++;
                if (detail || group.people.length < PREVIEW_PEOPLE) {
                    const a = attendanceOf.get(p.id);
                    group.people.push({
                        ...ref(p),
                        isAssigned: shift.isAssigned,
                        ...(a ? { attendance: { status: a.status, checkIn: a.actual?.firstCheckIn || null, checkOut: a.actual?.lastCheckOut || null, lateMinutes: a.metrics?.lateMinutes || 0 } } : {}),
                    });
                }
                groups.set(shift.shiftId, group);
            }

            const viewShift = single ? schedule.shiftOn(single.id, date) : schedule.fallback;
            const viewDay = single ? personalDay(single, viewShift) : todays.length ? HolidayResolver.pick(todays, date, null) : undefined;
            const applied = viewDay?.holiday || viewDay?.workingDay || null;
            return {
                date,
                kind: kindFor(viewShift, viewDay),
                holiday: applied ? { id: String(applied._id), name: applied.name, type: applied.type, isHalfDay: applied.isHalfDay, halfDayPeriod: applied.halfDayPeriod } : null,
                shifts: [...groups.values()].sort((a, b) =>
                    shiftsSeen.get(a.shiftId)!.startTime.localeCompare(shiftsSeen.get(b.shiftId)!.startTime)),
                leaveCount: onLeave.length,
                leaves: detail ? onLeave : onLeave.slice(0, PREVIEW_PEOPLE),
                offCount: off.length,
                ...(detail ? { off } : {}),
            };
        });

        return {
            startDate: f.startDate,
            endDate: f.endDate,
            today: TimezoneUtils.formatDateInTimezone(new Date(), timezone),
            timezone,
            peopleCount: people.length,
            shifts: [...shiftsSeen.values()].map((s) => ({
                id: s.shiftId, name: s.name, code: s.code, startTime: s.startTime, endTime: s.endTime,
                crossesMidnight: !!s.crossesMidnight, period: shiftPeriod(s),
            })),
            days,
            permissions: {
                scope: scope.kind,
                canManageShifts: scope.kind === 'company' && modules.shifts,
                canManageHolidays: scope.kind === 'company',
                canRequestShiftChange: scope.kind !== 'company' && modules.shiftRequests,
                canRequestLeave: scope.kind !== 'company' && modules.leave,
            },
        };
    }
}

export default WorkforceCalendarService;
