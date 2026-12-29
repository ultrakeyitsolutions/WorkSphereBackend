/**
 * Work and attendance of a unit, from the records and rules the manager dashboard and the reports
 * already use (manager-analytics.context, attendance roster), so every screen shows the same numbers.
 * Who may ask is decided before (unit-access.ts); no email or phone number is returned.
 *
 *   now         open, in progress, overdue, blocked, unassigned, workload, project health
 *   in period   created, completed, on time, attendance trend
 */
import { Attendance } from '../../attendance/attendance.model';
import { AttendanceRosterService } from '../../attendance/attendance-roster.service';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import {
    aggregatePreviousPeriod, aggregateTasks, buildManagerAnalyticsContext, changePct, type ClassifiedTask, classifyWorkload, groupBy, inRange,
    loadScopedTasks, type ManagerAnalyticsContext, type ManagerAnalyticsQuery,
} from '../../manager/services/manager-analytics.context';
import { buildProjectHealth } from '../../manager/services/manager-dashboard.service';
import { ManagerReportService } from '../../manager/services/manager-report.service';
import { attendanceTrend, taskTrend } from '../../manager/services/report-trends';
import type { ManagerAccessScope } from '../../manager/services/team-access.service';
import { Team } from '../../teams/team.model';
import type { UnitMember } from './unit.service';

export type Period = Pick<ManagerAnalyticsQuery, 'period' | 'startDate' | 'endDate'>;
export const TASK_STATES = ['open', 'in_progress', 'overdue', 'blocked', 'unassigned', 'completed'] as const;
export interface TaskQuery { state: (typeof TASK_STATES)[number]; teamId?: string; userId?: string; projectId?: string; search?: string; page: number; limit: number }
export const AVAILABILITY = ['WORKING', 'ON_BREAK', 'CHECKED_OUT', 'NOT_CHECKED_IN', 'ABSENT', 'ON_LEAVE', 'DAY_OFF'] as const;
export type Availability = (typeof AVAILABILITY)[number];
export interface AttendanceQuery extends Period { availability?: Availability; late?: boolean; search?: string; page: number; limit: number }

interface UnitPeople { people: UnitMember[]; teams: { id: string; name: string; status: string }[] }
type RosterRow = Awaited<ReturnType<typeof AttendanceRosterService.dayOf>>['rows'][number];

const page = <T>(rows: T[], q: { page: number; limit: number }) => ({
    items: rows.slice((q.page - 1) * q.limit, q.page * q.limit),
    pagination: { page: q.page, limit: q.limit, total: rows.length, totalPages: Math.ceil(rows.length / q.limit) },
});
const isState: Record<TaskQuery['state'], (t: ClassifiedTask) => boolean> = {
    open: (t) => t.isOpen, in_progress: (t) => t.state === 'in_progress', overdue: (t) => t.isOverdue, blocked: (t) => t.state === 'blocked',
    unassigned: (t) => t.isOpen && !t.task.assignedToId, completed: (t) => t.isCompleted,
};

export function availabilityOf(r: RosterRow): Availability {
    if (r.isOnBreak) return 'ON_BREAK';
    if (r.isWorking) return 'WORKING';
    if (r.checkIn) return 'CHECKED_OUT';
    if (r.status === 'LEAVE') return 'ON_LEAVE';
    if (r.status === 'HOLIDAY' || r.status === 'WEEK_OFF') return 'DAY_OFF';
    if (r.status === 'PRESENT' || r.status === 'HALF_DAY') return 'CHECKED_OUT';
    return r.status === 'ABSENT' ? 'ABSENT' : 'NOT_CHECKED_IN';
}

/** A team owns the tasks of its people and of its projects (the rule of the Team Productivity report). */
async function teamTasks(ctx: ManagerAnalyticsContext, tasks: ClassifiedTask[]) {
    const teams = await Team.find({ _id: { $in: ctx.teamIds }, companyId: ctx.companyId }).select('leadId memberIds projectIds').lean();
    const [people, projects] = [new Set(ctx.employeeIds.map(String)), new Set(ctx.projectIds.map(String))];
    return new Map(teams.map((t) => {
        const members = new Set([t.leadId, ...(t.memberIds ?? [])].filter(Boolean).map(String).filter((id) => people.has(id)));
        const own = new Set((t.projectIds ?? []).map(String).filter((id) => projects.has(id)));
        const list = tasks.filter((c) => members.has(String(c.task.assignedToId)) || own.has(String(c.task.projectId)));
        return [String(t._id), { members, projects: own, tasks: list }];
    }));
}

const projectRows = async (ctx: ManagerAnalyticsContext, tasks: ClassifiedTask[], ids = ctx.projectIds) => buildProjectHealth(
    await Project.find({ _id: { $in: ids }, companyId: ctx.companyId }).select('name status priority endDate progress').lean(),
    groupBy(tasks, (t) => (t.task.projectId ? String(t.task.projectId) : null)), ctx,
);
const RISK = ['delayed', 'at_risk', 'on_hold', 'on_track', 'completed'];

export class UnitInsightsService {
    static async work(scope: ManagerAccessScope, unit: UnitPeople, q: Period, withProjects: boolean) {
        const ctx = await buildManagerAnalyticsContext(scope, q);
        const tasks = await loadScopedTasks(ctx);
        const [owned, projects] = await Promise.all([teamTasks(ctx, tasks), withProjects ? projectRows(ctx, tasks) : null]);
        const total = aggregateTasks(tasks, ctx);
        const previous = aggregatePreviousPeriod(tasks, ctx);
        const byPerson = groupBy(tasks, (t) => (t.task.assignedToId ? String(t.task.assignedToId) : null));
        const people = unit.people.filter((p) => p.status === 'ACTIVE').map((p) => {
            const list = byPerson.get(p.userId) ?? [];
            const [open, overdue] = [list.filter((t) => t.isOpen).length, list.filter((t) => t.isOverdue).length];
            return {
                userId: p.userId, name: p.name, avatar: p.avatar, teams: p.teams, open, overdue, inProgress: list.filter((t) => t.state === 'in_progress').length,
                completedInPeriod: list.filter((t) => t.isCompleted && inRange(t.completedAt, ctx.range.startDate, ctx.range.endDate)).length, load: classifyWorkload(open, overdue),
            };
        }).sort((a, b) => b.open - a.open || b.overdue - a.overdue || (a.name ?? '').localeCompare(b.name ?? ''));
        const loadOf = new Map(people.map((p) => [p.userId, p.load]));
        const active = new Set(projects?.filter((p) => p.status === ProjectStatus.ACTIVE).map((p) => p.projectId));
        return {
            period: ctx.reportingPeriod,
            totals: {
                total: total.total, open: total.open, notStarted: total.notStarted, inProgress: total.inProgress, inReview: total.inReview, blocked: total.blocked, completed: total.completed,
                overdue: total.overdue, unassigned: total.unassigned, dueToday: total.dueToday, completionRate: total.completionRate,
                createdInPeriod: total.createdInPeriod, completedInPeriod: total.completedInPeriod, onTimeRate: total.onTimeRate,
                change: previous ? changePct(total.completedInPeriod, previous.completedInPeriod) : null,
                activeProjects: projects ? active.size : null, delayedProjects: projects ? projects.filter((p) => p.health === 'delayed').length : null,
            },
            trend: taskTrend(tasks, ctx).map(({ date, label, created, completed }) => ({ date, label, created, completed })),
            teams: unit.teams.map((t) => {
                const own = owned.get(t.id);
                const a = aggregateTasks(own?.tasks ?? [], ctx);
                return {
                    ...t, members: own?.members.size ?? 0, activeProjects: projects ? [...(own?.projects ?? [])].filter((id) => active.has(id)).length : null,
                    total: a.total, open: a.open, inProgress: a.inProgress, completed: a.completed, overdue: a.overdue, completedInPeriod: a.completedInPeriod,
                    completionRate: a.completionRate, onTimeRate: a.onTimeRate, overloaded: [...(own?.members ?? [])].filter((id) => loadOf.get(id) === 'overloaded').length,
                };
            }),
            people,
            projects: projects?.sort((a, b) => RISK.indexOf(a.health) - RISK.indexOf(b.health) || (a.daysToDeadline ?? 9999) - (b.daysToDeadline ?? 9999)) ?? null,
        };
    }

    static async tasks(scope: ManagerAccessScope, unit: UnitPeople, q: TaskQuery) {
        const ctx = await buildManagerAnalyticsContext(scope, { teamId: q.teamId, employeeId: q.userId, projectId: q.projectId });
        const text = q.search?.trim().toLowerCase();
        const rows = (await loadScopedTasks(ctx)).filter((t) => isState[q.state](t) && (!text || `${t.task.title ?? ''} ${t.task.taskNumber ?? ''}`.toLowerCase().includes(text)))
            .sort(q.state === 'completed' ? (a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0)
                : (a, b) => b.daysOverdue - a.daysOverdue || (a.dueDay ?? '9999').localeCompare(b.dueDay ?? '9999') || String(a.task._id).localeCompare(String(b.task._id)));
        const result = page(rows, q);
        const names = new Map(unit.people.map((p) => [p.userId, p.name]));
        const projects = new Map((await Project.find({ _id: { $in: result.items.map((t) => t.task.projectId).filter(Boolean) }, companyId: ctx.companyId } as any).select('name').lean()).map((p: any) => [String(p._id), p.name as string]));
        return {
            ...result,
            items: result.items.map(({ task: t, ...c }) => ({
                id: String(t._id), number: t.taskNumber ?? null, title: t.title ?? '', priority: t.priority ?? null, state: c.state, progress: t.progress ?? 0,
                dueDate: c.dueDay, overdue: c.isOverdue, daysOverdue: c.daysOverdue, completedDate: c.completedDay, project: t.projectId ? projects.get(String(t.projectId)) ?? null : null,
                // Someone from another department on a shared project is not named.
                assignee: t.assignedToId ? { userId: names.has(String(t.assignedToId)) ? String(t.assignedToId) : null, name: names.get(String(t.assignedToId)) ?? null } : null,
            })),
        };
    }

    static async activity(scope: ManagerAccessScope, q: Period) {
        const { data } = await ManagerReportService.getTeamActivityReport(scope, q);
        return { total: data.summary.totalActivities as number, items: (data.records as any[]).slice(0, 50) };
    }

    private static readonly person = (r: RosterRow) => ({
        userId: r.employee.id, name: r.employee.name, avatar: r.employee.avatar, designation: r.employee.designation || null, availability: availabilityOf(r),
        checkIn: r.checkIn, checkOut: r.checkOut, workedMinutes: r.workedMinutes, lateMinutes: r.checkIn ? r.lateMinutes : 0,
        shift: r.shift ? { name: r.shift.name, startTime: r.shift.startTime, endTime: r.shift.endTime } : null,
    });

    /** The last day of the period person by person, and the whole period as a trend. */
    static async attendance(scope: ManagerAccessScope, q: AttendanceQuery) {
        const ctx = await buildManagerAnalyticsContext(scope, { period: q.period, startDate: q.startDate, endDate: q.endDate });
        const day = ctx.range.endDateStr < ctx.todayYmd ? ctx.range.endDateStr : ctx.todayYmd;
        const [roster, records] = await Promise.all([
            AttendanceRosterService.dayOf(String(ctx.companyId), day, ctx.employeeIds.map(String), ctx.now),
            Attendance.find({ companyId: ctx.companyId, employeeId: { $in: ctx.employeeIds }, date: { $gte: ctx.range.startDateStr, $lte: ctx.range.endDateStr } }).select('date status actual').lean(),
        ]);
        const rows = roster.rows.map(this.person);
        const text = q.search?.trim().toLowerCase();
        return {
            period: ctx.reportingPeriod, date: roster.date, isToday: roster.date === ctx.todayYmd, timezone: roster.timezone,
            summary: {
                total: rows.length, present: rows.filter((r) => ['WORKING', 'ON_BREAK', 'CHECKED_OUT'].includes(r.availability)).length, late: rows.filter((r) => r.lateMinutes > 0).length,
                ...Object.fromEntries(AVAILABILITY.map((a) => [a, rows.filter((r) => r.availability === a).length])) as Record<Availability, number>,
            },
            trend: attendanceTrend(records as any[], ctx),
            ...page(rows.filter((r) => (!q.availability || r.availability === q.availability) && (!q.late || r.lateMinutes > 0)
                && (!text || [r.name, r.designation].some((v) => v?.toLowerCase().includes(text)))), q),
        };
    }

    /** Today's availability of a few people (one page of a list). */
    static async availability(companyId: string, userIds: string[]): Promise<Map<string, ReturnType<typeof UnitInsightsService.person>>> {
        if (!userIds.length) return new Map();
        return new Map((await AttendanceRosterService.dayOf(companyId, null, userIds)).rows.map((r) => [r.employee.id, this.person(r)]));
    }

    static async personWork(scope: ManagerAccessScope, userId: string, withProjects: boolean) {
        const ctx = await buildManagerAnalyticsContext(scope, { period: 'last_30_days' });
        // A project's health comes from all its tasks here, so it reads the same as in the unit's list.
        const all = await loadScopedTasks(ctx);
        const tasks = all.filter((t) => String(t.task.assignedToId) === userId);
        const a = aggregateTasks(tasks, ctx);
        const open = tasks.filter((t) => t.isOpen).map((t) => t.task.projectId).filter(Boolean) as ManagerAnalyticsContext['projectIds'];
        return {
            total: a.total, open: a.open, inProgress: a.inProgress, completed: a.completed, overdue: a.overdue, completionRate: a.completionRate, completedInPeriod: a.completedInPeriod,
            load: classifyWorkload(a.open, a.overdue), projects: withProjects ? (await projectRows(ctx, all, open)).map((p) => ({ id: p.projectId, name: p.name, health: p.health })) : null,
        };
    }

    static async personAttendance(scope: ManagerAccessScope, userId: string) {
        const [today, report] = await Promise.all([
            this.availability(String(scope.companyId), [userId]),
            ManagerReportService.getAttendanceTimesheetReport(scope, { employeeId: userId, period: 'last_30_days' }),
        ]);
        const r = report.data.records[0];
        return { today: today.get(userId) ?? null, last30Days: r ? { present: r.presentDays, absent: r.absentDays, leave: r.leaveDays, late: r.lateCheckIns, hours: r.totalWorkingHours } : null };
    }
}
