import { INotification } from './notification.model';

/**
 * How a notification reads on the phone (lock screen, panel, heads-up banner).
 *
 * Every banner follows one pattern:
 *   title = who + what happened   ("Ravi Kumar checked in")
 *   body  = the detail to act on  ("On time · 18 Dec")
 *
 * The in-app inbox keeps the stored title/message; this only shapes the push.
 */

export type PushCopy = { title: string; body: string };

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());

/** Joins the non-empty parts with " · ". */
const parts = (...xs: unknown[]): string => xs.map(clean).filter(Boolean).join(' · ');

/** "18 Dec" (or "18 Dec 2027" outside the current year). */
function day(v: unknown): string {
    if (!v) return '';
    const d = new Date(v as any);
    if (Number.isNaN(d.getTime())) return clean(v);
    const sameYear = d.getUTCFullYear() === new Date().getUTCFullYear();
    return d.toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        ...(sameYear ? {} : { year: 'numeric' }),
        timeZone: 'UTC',
    });
}

function dateRange(start: unknown, end: unknown): string {
    const a = day(start);
    const b = day(end);
    if (!a) return b;
    if (!b || a === b) return a;
    return `${a} – ${b}`;
}

/** 568 → "9h 28m". */
function duration(minutes: unknown): string {
    const m = Math.round(Number(minutes));
    if (!Number.isFinite(m) || m <= 0) return '';
    const h = Math.floor(m / 60);
    const r = m % 60;
    return h > 0 ? (r > 0 ? `${h}h ${r}m` : `${h}h`) : `${r}m`;
}

const titleCase = (v: unknown) =>
    clean(v)
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());

/** Emoji and other pictographs out of push text (they render inconsistently across phones). */
const noEmoji = (s: string) => s.replace(/[\p{Extended_Pictographic}️]/gu, '').replace(/\s{2,}/g, ' ').trim();

export function buildPushCopy(n: Partial<INotification>, actorName?: string | null): PushCopy {
    const m: Record<string, any> = n.metadata || {};
    const who = clean(actorName) || clean(m.actorName) || 'Someone';
    const task = clean(m.taskName) || clean(m.taskTitle);
    const project = clean(m.projectName);
    const meeting = clean(m.meetingName) || clean(m.meetingTitle);

    // Fallback: the stored message already reads "who did what". Short enough for
    // one line → it is the title; otherwise the short label leads and the message
    // becomes the detail.
    const message = noEmoji(clean(n.message));
    const label = noEmoji(clean(n.title));
    const fallback: PushCopy =
        message && message.length <= 60
            ? { title: message, body: project && !message.includes(project) ? project : '' }
            : { title: label || message || 'WorkSphere', body: label ? message : '' };

    let copy: PushCopy;
    switch (n.type) {
        case 'CHECK_IN':
        case 'ATTENDANCE_CHECK_IN': {
            const late = Number(m.lateMinutes) || 0;
            copy = { title: `${who} checked in`, body: parts(late > 0 ? `Late by ${late < 60 ? `${late} min` : duration(late)}` : 'On time', day(m.date)) };
            break;
        }
        case 'CHECK_OUT':
        case 'ATTENDANCE_CHECK_OUT': {
            const worked = duration(m.workDurationMinutes);
            copy = { title: `${who} checked out`, body: parts(worked && `Worked ${worked}`, day(m.date)) };
            break;
        }
        case 'TASK_CREATED':
        case 'TASK_ASSIGNED':
            copy = { title: `${who} assigned you a task`, body: parts(task, m.dueDate && `Due ${day(m.dueDate)}`, project) };
            break;
        case 'TASK_COMPLETED':
            copy = { title: `${who} completed a task`, body: parts(task, project) };
            break;
        case 'LEAVE_REQUESTED': {
            const days = Number(m.totalDays);
            copy = {
                title: `${who} asked for leave`,
                body: parts(m.leaveType && `${titleCase(m.leaveType)} leave`, dateRange(m.startDate, m.endDate), days > 0 && `${days} day${days === 1 ? '' : 's'}`),
            };
            break;
        }
        case 'LEAVE_APPROVED':
            copy = { title: 'Your leave was approved', body: parts(dateRange(m.startDate, m.endDate), `By ${who}`) };
            break;
        case 'LEAVE_REJECTED':
            copy = { title: 'Your leave was declined', body: parts(dateRange(m.startDate, m.endDate)) };
            break;
        case 'MEETING_STARTING_SOON': {
            const mins = Number(m.minutesUntilStart);
            copy = {
                title: `${meeting || 'Your meeting'} starts in ${mins > 0 ? `${mins} min` : 'a moment'}`,
                body: m.meetingLink ? 'Tap to join' : 'Tap to open',
            };
            break;
        }
        case 'MEETING_STARTING':
        case 'MEETING_STARTED':
            copy = { title: `${meeting || 'Your meeting'} has started`, body: m.meetingLink ? 'Tap to join' : 'Tap to open' };
            break;
        case 'MEETING_CREATED':
        case 'MEETING_PARTICIPANT_ADDED':
            copy = { title: `${who} invited you to a meeting`, body: parts(meeting, day(m.scheduledStartAt)) };
            break;
        case 'MEETING_CANCELLED':
            copy = { title: `${who} cancelled a meeting`, body: parts(meeting) };
            break;
        case 'PROJECT_MEMBER_ADDED':
        case 'PROJECT_ASSIGNED':
            copy = { title: `You were added to ${project || 'a project'}`, body: `By ${who}` };
            break;
        case 'CHAT_MESSAGE':
        case 'MESSAGE_RECEIVED':
            // In a group or channel, say where.
            copy = { title: clean(m.conversationName) ? `${who} in ${clean(m.conversationName)}` : who, body: clean(m.messagePreview) || 'Sent you a message' };
            break;
        case 'CHAT_MENTION':
        case 'MENTION_RECEIVED':
            copy = { title: `${who} mentioned you`, body: clean(m.messagePreview) || 'In a message' };
            break;
        default:
            copy = fallback;
    }

    const title = noEmoji(copy.title).slice(0, 120) || 'WorkSphere';
    const body = noEmoji(copy.body).slice(0, 240);
    return { title, body };
}
