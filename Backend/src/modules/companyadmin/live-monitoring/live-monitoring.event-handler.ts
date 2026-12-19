import { NotificationEventBus } from '../../notifications/notification.event-bus';
import { NotificationEventPayload } from '../../notifications/notification.types';
import { RealtimeEventService } from './services/realtime-event.service';
import { LiveSignal } from './services/live-signal.service';
import { MonitoringEventType } from './live-monitoring.types';
import { User } from '../../users/user.model';

export class LiveMonitoringEventHandler {
    private static instance: LiveMonitoringEventHandler;
    private isInitialized = false;

    public static getInstance(): LiveMonitoringEventHandler {
        if (!LiveMonitoringEventHandler.instance) {
            LiveMonitoringEventHandler.instance = new LiveMonitoringEventHandler();
        }
        return LiveMonitoringEventHandler.instance;
    }

    public initialize(): void {
        if (this.isInitialized) return;

        const bus = NotificationEventBus.getInstance();

        bus.on('*', (payload: NotificationEventPayload) => {
            setImmediate(() => {
                this.handleDomainEvent(payload).catch((err) => {
                    console.error(`[LiveMonitoringEventHandler] Error processing domain event ${payload?.type}:`, err);
                });
            });
        });

        this.isInitialized = true;
        console.log('[LiveMonitoringEventHandler] Live monitoring event handler initialized.');
    }

    private async handleDomainEvent(payload: NotificationEventPayload): Promise<void> {
        if (!payload || !payload.companyId) return;

        const companyId = String(payload.companyId);
        const actorId = payload.actorId || '';
        const m = payload.metadata || {};
        const taskName = m.taskTitle || m.taskName || 'a task';
        const projectName = m.projectName || 'a project';
        const firstRecipient = payload.recipientIds?.[0] ? String(payload.recipientIds[0]) : undefined;

        // Map the event first: most bus events (chat, billing…) don't concern Live Monitoring,
        // and those return before any database work.
        let eventType: MonitoringEventType | null = null;
        let summary: (actor: string) => string = () => '';
        let employeeId: string | undefined = actorId || undefined;

        switch (payload.type) {
            case 'TASK_CREATED':
                eventType = MonitoringEventType.TASK_ASSIGNED;
                summary = (a) => `${a} created "${taskName}"`;
                break;
            case 'TASK_ASSIGNED':
                eventType = MonitoringEventType.TASK_ASSIGNED;
                summary = (a) => `${a} assigned "${taskName}"${m.assigneeName ? ` to ${m.assigneeName}` : ''}`;
                employeeId = firstRecipient || employeeId;
                break;
            case 'TASK_STATUS_CHANGED':
                eventType = MonitoringEventType.TASK_STATUS_CHANGED;
                summary = (a) => `${a} moved "${taskName}" to ${m.newStatus || 'a new status'}`;
                break;
            case 'TASK_COMPLETED':
                eventType = MonitoringEventType.TASK_COMPLETED;
                summary = (a) => `${a} finished "${taskName}"`;
                break;
            case 'TASK_REVIEW_REQUESTED':
                eventType = MonitoringEventType.TASK_SUBMITTED_FOR_REVIEW;
                summary = (a) => `${a} sent "${taskName}" for review`;
                break;
            // Attendance publishes ATTENDANCE_CHECK_IN / _OUT (older code used the un-split names)
            case 'ATTENDANCE_CHECK_IN':
            case 'ATTENDANCE_CHECKIN':
                eventType = MonitoringEventType.ATTENDANCE_CHECKED_IN;
                summary = (a) => (m.lateMinutes > 0 ? `${a} checked in (${m.lateMinutes} min late)` : `${a} checked in`);
                break;
            case 'ATTENDANCE_CHECK_OUT':
            case 'ATTENDANCE_CHECKOUT':
                eventType = MonitoringEventType.ATTENDANCE_CHECKED_OUT;
                summary = (a) => `${a} checked out`;
                break;
            case 'PROJECT_CREATED':
                eventType = MonitoringEventType.PROJECT_STATUS_CHANGED;
                summary = (a) => `${a} created project "${projectName}"`;
                employeeId = undefined;
                break;
            case 'PROJECT_STATUS_CHANGED':
                eventType = MonitoringEventType.PROJECT_STATUS_CHANGED;
                summary = () => `Project "${projectName}" is now ${m.newStatus || 'updated'}`;
                employeeId = undefined;
                break;
            case 'LEAVE_APPROVED':
                eventType = MonitoringEventType.EMPLOYEE_STATUS_CHANGED;
                // The actor is the approver; the person on leave is the recipient.
                employeeId = (m.employeeId as string) || firstRecipient;
                summary = (a) => `${a} approved ${m.employeeName ? `${m.employeeName}'s` : 'a'} leave`;
                break;
            default:
                return;
        }

        let actorName = 'System';
        let actorAvatar: string | undefined;
        if (actorId) {
            const user = (await User.findById(actorId).select('name avatar').lean()) as any;
            if (user) {
                actorName = user.name || 'Team member';
                actorAvatar = user.avatar || undefined;
            }
        }

        // Counters may have moved: drop cached snapshots and push one batched update.
        LiveSignal.employeeChanged(companyId, employeeId);
        await RealtimeEventService.publishEvent(companyId, eventType, {
            actor: { userId: actorId, displayName: actorName, avatar: actorAvatar },
            summary: summary(actorName),
            projectId: payload.projectId,
            taskId: payload.taskId,
            employeeId,
            metadata: payload.metadata,
        });
    }
}

// Auto-initialize on import
LiveMonitoringEventHandler.getInstance().initialize();
