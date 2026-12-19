import { TimelineEventDto } from '../performance.types';

const MEETING_VERB: Record<string, string> = {
    organizer: 'Organized',
    accepted: 'Attended',
    tentative: 'Tentatively invited to',
    pending: 'Invited to',
};

export class TimelineService {
    /**
     * Merges attendance, tracking sessions, task activities and meetings into one
     * chronological list (newest first). Only events inside [from, to] are kept.
     */
    public static buildTimeline(
        attendanceLogs: any[],
        trackingLogs: any[],
        taskActivities: any[],
        meetingLogs: any[],
        window: { from: Date; to: Date; userId: string }
    ): TimelineEventDto[] {
        const events: TimelineEventDto[] = [];
        const inWindow = (d: Date) => d >= window.from && d <= window.to;
        const push = (e: TimelineEventDto) => {
            if (!isNaN(e.timestamp.getTime()) && inWindow(e.timestamp)) events.push(e);
        };

        // 1. Attendance (stored as actual.firstCheckIn / actual.lastCheckOut)
        for (const a of attendanceLogs) {
            const checkIn = a.actual?.firstCheckIn;
            const checkOut = a.actual?.lastCheckOut;
            if (checkIn) {
                push({
                    timestamp: new Date(checkIn),
                    type: 'ATTENDANCE',
                    title: 'Work Check-In',
                    description: 'Checked in for work',
                    category: 'ATTENDANCE',
                    metadata: { attendanceId: a._id, date: a.date, status: a.status },
                });
            }
            if (checkOut) {
                push({
                    timestamp: new Date(checkOut),
                    type: 'ATTENDANCE',
                    title: 'Work Check-Out',
                    description: `Checked out from work (${Math.round(a.actual?.workedMinutes || 0)} min worked)`,
                    category: 'ATTENDANCE',
                    metadata: { attendanceId: a._id, date: a.date, status: a.status, workedMinutes: a.actual?.workedMinutes || 0 },
                });
            }
        }

        // 2. Time tracking sessions
        for (const t of trackingLogs) {
            const taskTitle = t.taskId?.title || 'Task';
            const taskId = t.taskId?._id || t.taskId;
            if (t.startedAt) {
                push({
                    timestamp: new Date(t.startedAt),
                    type: 'TRACKING',
                    title: `Started Tracking: ${taskTitle}`,
                    description: `Started work on task ${taskTitle}`,
                    category: 'TRACKING',
                    metadata: { trackingId: t._id, taskId, state: t.state },
                });
            }
            if (t.endedAt) {
                push({
                    timestamp: new Date(t.endedAt),
                    type: 'TRACKING',
                    title: `Stopped Tracking: ${taskTitle}`,
                    description: `Logged ${Math.round((t.workedSeconds || 0) / 60)} minutes on task ${taskTitle}`,
                    category: 'TRACKING',
                    metadata: { trackingId: t._id, taskId, workedSeconds: t.workedSeconds || 0 },
                });
            }
        }

        // 3. Task activities
        for (const act of taskActivities) {
            const taskTitle = act.taskId?.title || 'Task';
            push({
                timestamp: new Date(act.createdAt),
                type: 'TASK_ACTIVITY',
                title: `${String(act.type || 'ACTIVITY').replace(/_/g, ' ')} on ${taskTitle}`,
                description: act.content || `Activity performed on task ${taskTitle}`,
                category: 'TASK',
                metadata: { activityId: act._id, taskId: act.taskId?._id || act.taskId, activityType: act.type },
            });
        }

        // 4. Meetings (declined invitations are already excluded by the query)
        for (const m of meetingLogs) {
            if (!m.startTime) continue;
            const isOrganizer = String(m.organizer?.userId) === window.userId;
            const status = isOrganizer
                ? 'organizer'
                : (m.participants || []).find((p: any) => String(p.userId) === window.userId)?.status || 'pending';
            push({
                timestamp: new Date(m.startTime),
                type: 'MEETING',
                title: `Meeting: ${m.title}`,
                description: `${MEETING_VERB[status] || 'Invited to'} meeting ${m.title}`,
                category: 'MEETING',
                metadata: { meetingId: m._id, meetingUrl: m.meetingUrl, provider: m.provider, myStatus: status },
            });
        }

        events.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
        return events;
    }
}
