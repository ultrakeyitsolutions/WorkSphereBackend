import { Types } from 'mongoose';
import { PresenceService as GlobalPresenceService } from '../../../../sockets/presence.service';
import { EmployeeWorkStatus, IEmployeePresenceRecord } from '../live-monitoring.types';
import CompanyMember from '../../invitations/company-member.model';
import { Attendance } from '../../../attendance/attendance.model';
import AttendanceEvent from '../../../attendance/attendance-event.model';
import { AttendanceEventType, LeaveStatus } from '../../../attendance/attendance.types';
import { TimezoneUtils } from '../../../attendance/utils/timezone.utils';
import LeaveRequest from '../../../attendance/leave.model';
import { Task } from '../../../tasks/task.model';
import { Meeting } from '../../../meetings/models/meeting.model';
import { MeetingStatus } from '../../../meetings/meeting.types';
import { MeetingParticipant } from '../../../meetings/models/meeting-participant.model';
import { TimeTracking, TrackingState, IntervalType } from '../../../task-tracking/time-tracking.model';
import { and, buildTaskContext, TaskFilter } from '../../../dashboard/utils/dashboard-metrics';
import { sumBreakMinutes } from '../../detailed-monitoring/detailed-monitoring.utils';
import { LiveSignal } from './live-signal.service';

interface PresenceMetadata {
    lastSeenAt: Date;
    lastHeartbeatAt: Date;
}

const MS_PER_MIN = 60_000;
const ACTIVE_TRACKING = [TrackingState.TRACKING, TrackingState.PAUSED, TrackingState.ON_HOLD];

/**
 * Live state of one employee, derived ONLY from recorded data:
 *
 *   isCheckedIn      = today's attendance has a check-in and no check-out
 *                      (an overnight shift still open from yesterday also counts)
 *   breakMinutesToday= sum of BREAK_START → BREAK_END pairs; an open break runs to now / check-out
 *   workDurationMinutes = checked out → attendance worked minutes (check-out − check-in − breaks)
 *                         checked in  → now − check-in − breaks so far
 *   isLate / lateMinutes = attendance late minutes recorded at check-in
 *
 *   workStatus (first match wins):
 *     ON_LEAVE     approved leave today and not checked in
 *     IN_MEETING   joined an in-progress meeting and has not left it
 *     WORKING      a task timer is running
 *     ON_BREAK     checked in with an open break, or the task timer is paused / on hold
 *     IDLE         checked in, no task timer running
 *     CHECKED_OUT  checked in and out today
 *     OFFLINE      not checked in today
 *
 *   presenceStatus = ONLINE when the user has an open socket connection (independent of work status)
 */
export class EmployeePresenceService {
    private static presenceCache = new Map<string, PresenceMetadata>();
    private static presenceSnapshotCache = new Map<string, { data: IEmployeePresenceRecord[]; cachedAt: number }>();
    private static inFlightPresence = new Map<string, Promise<IEmployeePresenceRecord[]>>();
    private static readonly PRESENCE_CACHE_TTL_MS = 3000;

    public static recordHeartbeat(userId: string): void {
        const now = new Date();
        if (this.presenceCache.size > 50_000) this.presenceCache.clear(); // bounded memory
        const existing = this.presenceCache.get(userId);
        if (existing) {
            existing.lastHeartbeatAt = now;
            existing.lastSeenAt = now;
        } else {
            this.presenceCache.set(userId, { lastSeenAt: now, lastHeartbeatAt: now });
        }
    }

    public static recordDisconnect(userId: string): void {
        const now = new Date();
        const existing = this.presenceCache.get(userId);
        if (existing) existing.lastSeenAt = now;
        else this.presenceCache.set(userId, { lastSeenAt: now, lastHeartbeatAt: now });
    }

    public static isUserOnline(userId: string): boolean {
        return GlobalPresenceService.isUserOnline(userId);
    }

    public static getPresence(userId: string): { isOnline: boolean; lastSeenAt: Date | null } {
        const isOnline = this.isUserOnline(userId);
        const cached = this.presenceCache.get(userId);
        return { isOnline, lastSeenAt: cached?.lastSeenAt || (isOnline ? new Date() : null) };
    }

    /** Drop cached snapshots (called after attendance / tracking / meeting changes). */
    public static invalidate(companyId?: string): void {
        if (!companyId) {
            this.presenceSnapshotCache.clear();
            return;
        }
        for (const key of this.presenceSnapshotCache.keys()) {
            if (key.startsWith(`${companyId}:`)) this.presenceSnapshotCache.delete(key);
        }
    }

    /** Today's date (YYYY-MM-DD) in the company's timezone — the key attendance is stored under. */
    public static async resolveCompanyToday(companyId: string): Promise<{ timezone: string; today: string; yesterday: string }> {
        const timezone = await TimezoneUtils.getCompanyTimezone(companyId);
        const now = new Date();
        return {
            timezone,
            today: TimezoneUtils.formatDateInTimezone(now, timezone),
            yesterday: TimezoneUtils.formatDateInTimezone(new Date(now.getTime() - 24 * 60 * MS_PER_MIN), timezone),
        };
    }

    /**
     * Live state for every active member of the company. The `_todayStr` argument is
     * ignored: "today" is always resolved in the company timezone.
     */
    public static async resolveCompanyEmployeesPresence(companyId: string, _todayStr?: string): Promise<IEmployeePresenceRecord[]> {
        const cacheKey = `${companyId}:live`;
        const cached = this.presenceSnapshotCache.get(cacheKey);
        if (cached && Date.now() - cached.cachedAt < this.PRESENCE_CACHE_TTL_MS) return cached.data;

        const existing = this.inFlightPresence.get(cacheKey);
        if (existing) return existing;

        const p = (async () => {
            try {
                const result = await this.resolveInternal(companyId);
                this.presenceSnapshotCache.set(cacheKey, { data: result, cachedAt: Date.now() });
                return result;
            } finally {
                this.inFlightPresence.delete(cacheKey);
            }
        })();
        this.inFlightPresence.set(cacheKey, p);
        return p;
    }

    private static async resolveInternal(companyId: string): Promise<IEmployeePresenceRecord[]> {
        const companyObjId = new Types.ObjectId(companyId);
        const now = new Date();
        const { today, yesterday } = await this.resolveCompanyToday(companyId);

        const members = await CompanyMember.find({ companyId: companyObjId, status: 'ACTIVE' })
            .populate<{ userId: { _id: Types.ObjectId; name: string; email: string; avatar?: string; isActive?: boolean; status?: string } }>(
                'userId',
                'name email avatar isActive status'
            )
            .populate<{ designationId: { _id: Types.ObjectId; name: string; department?: string } }>('designationId', 'name department')
            .lean();

        // One row per real, active user
        const seen = new Set<string>();
        const activeMembers = members.filter((m: any) => {
            const u = m.userId;
            if (!u || !u._id || u.isActive === false || u.status === 'DEACTIVATED') return false;
            const id = u._id.toString();
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
        });
        if (!activeMembers.length) return [];
        const userIds = activeMembers.map((m: any) => m.userId._id as Types.ObjectId);

        const ctx = await buildTaskContext(companyObjId);
        const S = ctx.statuses;

        const [attendances, approvedLeaves, liveMeetings, activeTrackings, latestOpenTasks] = await Promise.all([
            Attendance.find({ companyId: companyObjId, employeeId: { $in: userIds }, date: { $in: [today, yesterday] } })
                .select('employeeId date status punchStatus actual metrics')
                .lean(),
            LeaveRequest.find({
                companyId: companyObjId as any,
                employeeId: { $in: userIds },
                status: LeaveStatus.APPROVED,
                startDate: { $lte: today },
                endDate: { $gte: today },
            })
                .select('employeeId durationType')
                .lean(),
            Meeting.find({ companyId: companyObjId, status: MeetingStatus.IN_PROGRESS }).select('_id title').lean(),
            TimeTracking.find({ companyId: companyObjId, userId: { $in: userIds }, state: { $in: ACTIVE_TRACKING } })
                .select('userId taskId projectId state intervals')
                .populate<{ taskId: any }>('taskId', 'title taskNumber statusId progress priority')
                .populate<{ projectId: any }>('projectId', 'name')
                .lean(),
            // Most recently touched OPEN task per person (fallback "current task" when no timer runs).
            // Grouped in the database: one small row per person instead of every open task in the company.
            Task.aggregate([
                { $match: and(ctx.taskBase, TaskFilter.open(S), { assignedToId: { $in: userIds }, deletedAt: null }) },
                { $sort: { updatedAt: -1 } },
                {
                    $group: {
                        _id: '$assignedToId',
                        taskId: { $first: '$_id' },
                        title: { $first: '$title' },
                        taskNumber: { $first: '$taskNumber' },
                        statusId: { $first: '$statusId' },
                        progress: { $first: '$progress' },
                        priority: { $first: '$priority' },
                        projectId: { $first: '$projectId' },
                    },
                },
                { $lookup: { from: 'projects', localField: 'projectId', foreignField: '_id', as: 'project', pipeline: [{ $project: { name: 1 } }] } },
            ]),
        ]);

        // Today's record, or yesterday's record that is still open (overnight shift)
        const attendanceByUser = new Map<string, any>();
        for (const a of attendances as any[]) {
            const uid = a.employeeId.toString();
            if (a.date === today) attendanceByUser.set(uid, a);
        }
        for (const a of attendances as any[]) {
            const uid = a.employeeId.toString();
            if (a.date === yesterday && !attendanceByUser.has(uid) && a.actual?.firstCheckIn && !a.actual?.lastCheckOut) {
                attendanceByUser.set(uid, a);
            }
        }

        const attendanceIds = [...attendanceByUser.values()].map((a) => a._id);
        const meetingTitle = new Map((liveMeetings as any[]).map((m) => [String(m._id), m.title as string]));
        const [breakEvents, participants] = await Promise.all([
            attendanceIds.length
                ? AttendanceEvent.find({
                      attendanceId: { $in: attendanceIds },
                      type: { $in: [AttendanceEventType.BREAK_START, AttendanceEventType.BREAK_END] },
                  })
                      .select('attendanceId type timestamp')
                      .lean()
                : Promise.resolve([] as any[]),
            liveMeetings.length
                ? MeetingParticipant.find({
                      meetingId: { $in: liveMeetings.map((m: any) => m._id) },
                      userId: { $in: userIds },
                      joinedAt: { $ne: null },
                      leftAt: null,
                  })
                      .select('userId meetingId')
                      .lean()
                : Promise.resolve([] as any[]),
        ]);

        // Break events belong to an attendance record (not just a person), so yesterday's
        // overnight record and today's never mix.
        const breaksByAttendance = new Map<string, any[]>();
        for (const ev of breakEvents as any[]) {
            const k = String(ev.attendanceId);
            if (!breaksByAttendance.has(k)) breaksByAttendance.set(k, []);
            breaksByAttendance.get(k)!.push(ev);
        }

        const fullDayLeave = new Set<string>();
        for (const l of approvedLeaves as any[]) fullDayLeave.add(l.employeeId.toString());
        const inMeeting = new Map<string, string>();
        for (const p of participants as any[]) inMeeting.set(p.userId.toString(), meetingTitle.get(String(p.meetingId)) || 'Meeting');

        const trackingByUser = new Map<string, any>();
        for (const t of activeTrackings as any[]) {
            const uid = t.userId?.toString();
            if (!uid) continue;
            // Prefer a running timer over a paused one if several exist
            const prev = trackingByUser.get(uid);
            if (!prev || (t.state === TrackingState.TRACKING && prev.state !== TrackingState.TRACKING)) trackingByUser.set(uid, t);
        }
        const latestOpenTask = new Map<string, any>();
        for (const t of latestOpenTasks as any[]) {
            latestOpenTask.set(String(t._id), {
                _id: t.taskId,
                title: t.title,
                taskNumber: t.taskNumber,
                statusId: t.statusId,
                progress: t.progress,
                priority: t.priority,
                projectId: t.project?.[0] ? { _id: t.project[0]._id, name: t.project[0].name } : t.projectId,
            });
        }

        const records: IEmployeePresenceRecord[] = [];
        for (const member of activeMembers as any[]) {
            const user = member.userId;
            const uid = user._id.toString();
            const isOnline = this.isUserOnline(uid);
            const meta = this.presenceCache.get(uid);
            const att = attendanceByUser.get(uid);
            const tracking = trackingByUser.get(uid);

            const checkIn: Date | null = att?.actual?.firstCheckIn ? new Date(att.actual.firstCheckIn) : null;
            const checkOut: Date | null = att?.actual?.lastCheckOut ? new Date(att.actual.lastCheckOut) : null;
            const isCheckedIn = !!checkIn && !checkOut;

            // Breaks (an open break runs until check-out, or now while still checked in)
            const breakEvs = att ? breaksByAttendance.get(String(att._id)) ?? [] : [];
            const brk = sumBreakMinutes(breakEvs, checkOut ?? (isCheckedIn ? now : null));
            let breakStartedAt: Date | null = null;
            if (brk.isOnBreak) {
                const starts = breakEvs.filter((e: any) => e.type === AttendanceEventType.BREAK_START).map((e: any) => new Date(e.timestamp).getTime());
                breakStartedAt = starts.length ? new Date(Math.max(...starts)) : null;
            }
            const isOnAttendanceBreak = isCheckedIn && brk.isOnBreak;
            const breakMinutesToday = brk.minutes;
            const breakMs = brk.minutes * MS_PER_MIN;

            let workDurationMinutes = 0;
            if (checkIn && checkOut) {
                workDurationMinutes = att.actual?.workedMinutes || Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime() - breakMs) / MS_PER_MIN));
            } else if (checkIn) {
                workDurationMinutes = Math.max(0, Math.round((now.getTime() - checkIn.getTime() - breakMs) / MS_PER_MIN));
            }

            const lateMinutes = att?.metrics?.lateMinutes || 0;
            const onLeave = fullDayLeave.has(uid) && !checkIn;

            let workStatus: EmployeeWorkStatus;
            if (onLeave) workStatus = 'ON_LEAVE';
            else if (inMeeting.has(uid)) workStatus = 'IN_MEETING';
            else if (tracking?.state === TrackingState.TRACKING) workStatus = 'WORKING';
            else if (isOnAttendanceBreak || (tracking && tracking.state !== TrackingState.TRACKING)) workStatus = 'ON_BREAK';
            else if (isCheckedIn) workStatus = 'IDLE';
            else if (checkIn && checkOut) workStatus = 'CHECKED_OUT';
            else workStatus = 'OFFLINE';

            let attendanceStatus: string;
            if (onLeave) attendanceStatus = 'ON_LEAVE';
            else if (checkIn) attendanceStatus = att.status && att.status !== 'PENDING' ? att.status : 'PRESENT';
            else if (att?.status && !['PENDING', 'PRESENT'].includes(att.status)) attendanceStatus = att.status; // ABSENT / HOLIDAY / WEEK_OFF
            else attendanceStatus = 'NOT_CHECKED_IN';

            // Current task: the running/paused timer's task, else most recently updated open task
            const taskDoc = tracking?.taskId && typeof tracking.taskId === 'object' ? tracking.taskId : latestOpenTask.get(uid);
            let currentTask: IEmployeePresenceRecord['currentTask'] = null;
            let timerStartedAt: string | null = null;
            if (taskDoc) {
                const proj = tracking?.projectId && typeof tracking.projectId === 'object' ? tracking.projectId : taskDoc.projectId;
                const statusName = taskDoc.statusId ? S.nameById.get(String(taskDoc.statusId))?.name : undefined;
                currentTask = {
                    taskId: taskDoc._id.toString(),
                    id: taskDoc._id.toString(),
                    taskTitle: taskDoc.title,
                    title: taskDoc.title,
                    taskNumber: taskDoc.taskNumber,
                    taskStatus: statusName || 'Open',
                    status: statusName || 'Open',
                    projectId: proj?._id?.toString() || proj?.toString() || '',
                    projectName: proj?.name || '—',
                    progress: typeof taskDoc.progress === 'number' ? taskDoc.progress : null,
                    priority: taskDoc.priority || 'MEDIUM',
                };
            }
            if (tracking?.state === TrackingState.TRACKING) {
                const running = (tracking.intervals || []).find((i: any) => i.type === IntervalType.WORK && !i.endedAt);
                timerStartedAt = running?.startedAt ? new Date(running.startedAt).toISOString() : null;
            }

            records.push({
                employeeId: uid,
                name: user.name || 'Unknown',
                email: user.email,
                avatar: user.avatar || null,
                department: member.designationId?.department || null,
                designation: member.designationId?.name || null,
                presenceStatus: isOnline ? 'ONLINE' : 'OFFLINE',
                workStatus,
                attendanceStatus,
                checkInTime: checkIn ? checkIn.toISOString() : null,
                checkOutTime: checkOut ? checkOut.toISOString() : null,
                workDurationMinutes,
                isCheckedIn,
                breakMinutesToday,
                lateMinutes,
                isLate: lateMinutes > 0 || att?.punchStatus === 'LATE',
                timerStartedAt,
                breakStartedAt: isOnAttendanceBreak && breakStartedAt ? breakStartedAt.toISOString() : null,
                meetingTitle: workStatus === 'IN_MEETING' ? inMeeting.get(uid) || null : null,
                lastSeenAt: meta?.lastSeenAt ? meta.lastSeenAt.toISOString() : isOnline ? now.toISOString() : null,
                lastHeartbeatAt: meta?.lastHeartbeatAt ? meta.lastHeartbeatAt.toISOString() : null,
                connectionCount: isOnline ? 1 : 0,
                currentProject: currentTask?.projectId ? { id: currentTask.projectId, name: currentTask.projectName || '—' } : null,
                currentTask,
                attendance: att
                    ? {
                          status: attendanceStatus,
                          firstCheckIn: checkIn ? checkIn.toISOString() : null,
                          lastCheckOut: checkOut ? checkOut.toISOString() : null,
                          workedMinutes: workDurationMinutes,
                          isOnBreak: isOnAttendanceBreak,
                      }
                    : null,
            });
        }
        return records;
    }

    /** Work status of one user — same rules as the full roster (served from the short-lived snapshot). */
    public static async resolveWorkStatus(companyId: string, userId: string, _isOnline?: boolean): Promise<EmployeeWorkStatus> {
        const all = await this.resolveCompanyEmployeesPresence(companyId);
        return all.find((e) => e.employeeId === userId)?.workStatus ?? 'OFFLINE';
    }
}
// Any real action (check-in, break, timer, meeting…) drops this company's snapshot.
LiveSignal.onInvalidate((companyId) => EmployeePresenceService.invalidate(companyId));

export default EmployeePresenceService;
