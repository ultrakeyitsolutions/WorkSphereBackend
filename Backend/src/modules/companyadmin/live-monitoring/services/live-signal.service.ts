/**
 * LiveSignal — the one place real actions tell Live Monitoring "someone's state changed".
 *
 * Called from check-in/out, breaks, task timers, meeting join/leave and task status
 * changes. It is built to be cheap and safe on hot paths:
 *
 *   - never throws into the caller and never blocks the request (all work is deferred)
 *   - no database reads for the push itself: cached snapshots are dropped and ONE small
 *     `monitoring:employee:updated` message per company is sent every FLUSH_MS at most,
 *     listing the people who changed (a burst of 50 punches = 1 push, not 50)
 *   - dashboards then refetch only what they show (cached for a few seconds server-side)
 *
 * `activity()` additionally records a line in the activity feed (one insert per real
 * human action). Socket / feed modules are loaded lazily to avoid import cycles with the
 * attendance, task and meeting services that call this.
 */
import { MonitoringEventType, MONITORING_SOCKET_EVENTS } from '../live-monitoring.types';

type Invalidator = (companyId: string) => void;

const invalidators: Invalidator[] = [];
const pending = new Map<string, { ids: Set<string>; timer: ReturnType<typeof setTimeout> }>();
const people = new Map<string, { name: string; avatar?: string; at: number }>();
const PEOPLE_TTL_MS = 10 * 60_000;
const PEOPLE_MAX = 5000;

export const LIVE_SIGNAL_FLUSH_MS = 800;

async function flush(companyId: string) {
    const entry = pending.get(companyId);
    pending.delete(companyId);
    if (!entry || !entry.ids.size) return;
    try {
        const [{ getSocketServer }, { FeatureAccessService }] = await Promise.all([
            import('../../../../sockets/socket-server.js'),
            import('../../settings/feature-access.service.js'),
        ]);
        const io = getSocketServer();
        if (!io || !(await FeatureAccessService.canAccess(companyId, 'enableLiveMonitoring'))) return;
        const employeeIds = [...entry.ids].filter((id) => id !== '*');
        const envelope = {
            eventId: `sig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            schemaVersion: 1,
            type: MONITORING_SOCKET_EVENTS.EMPLOYEE_UPDATED,
            companyId,
            occurredAt: new Date().toISOString(),
            // Not a persisted activity: carries no sequence, so it never breaks resume replay.
            sequence: 0,
            data: { employeeIds },
        };
        io.to(`company:${companyId}:monitoring`).emit(MONITORING_SOCKET_EVENTS.EMPLOYEE_UPDATED, envelope);
        for (const id of employeeIds) {
            io.to(`company:${companyId}:employee:${id}`).emit(MONITORING_SOCKET_EVENTS.EMPLOYEE_UPDATED, { ...envelope, data: { employeeId: id, employeeIds } });
        }
    } catch (err: any) {
        console.warn('[LiveSignal] push failed:', err?.message);
    }
}

async function personOf(userId: string): Promise<{ name: string; avatar?: string }> {
    const hit = people.get(userId);
    if (hit && Date.now() - hit.at < PEOPLE_TTL_MS) return hit;
    try {
        const { User } = await import('../../../users/user.model.js');
        const u: any = await User.findById(userId).select('name avatar').lean();
        const v = { name: u?.name || 'Someone', avatar: u?.avatar || undefined, at: Date.now() };
        if (people.size >= PEOPLE_MAX) people.clear();
        people.set(userId, v);
        return v;
    } catch {
        return { name: 'Someone' };
    }
}

export const LiveSignal = {
    /** Live Monitoring registers its snapshot caches here (keeps this file dependency-free). */
    onInvalidate(fn: Invalidator) {
        invalidators.push(fn);
    },

    /** Drop cached snapshots only (the caller already pushed its own message). */
    invalidate(companyId: string | null | undefined) {
        if (!companyId) return;
        for (const fn of invalidators) {
            try {
                fn(String(companyId));
            } catch {
                /* ignore */
            }
        }
    },

    /** Someone's live state changed. Safe to call anywhere, any number of times. */
    employeeChanged(companyId: string | null | undefined, employeeId?: string | null) {
        try {
            if (!companyId) return;
            const cid = String(companyId);
            for (const fn of invalidators) {
                try {
                    fn(cid);
                } catch {
                    /* a cache must never break the caller */
                }
            }
            let entry = pending.get(cid);
            if (!entry) {
                const timer = setTimeout(() => void flush(cid), LIVE_SIGNAL_FLUSH_MS);
                timer.unref?.();
                entry = { ids: new Set(), timer };
                pending.set(cid, entry);
            }
            entry.ids.add(employeeId ? String(employeeId) : '*');
        } catch {
            /* never throw into the caller */
        }
    },

    /**
     * Record a feed line for a real action and push the change. Fire-and-forget:
     * `summary` receives the person's name (looked up once and cached).
     */
    activity(params: {
        companyId: string | null | undefined;
        employeeId: string | null | undefined;
        eventType: MonitoringEventType;
        summary: (name: string) => string;
        projectId?: string | null;
        taskId?: string | null;
        metadata?: Record<string, unknown>;
    }) {
        const { companyId, employeeId } = params;
        if (!companyId || !employeeId) return;
        LiveSignal.employeeChanged(companyId, employeeId);
        void (async () => {
            try {
                const [who, { RealtimeEventService }] = await Promise.all([
                    personOf(String(employeeId)),
                    import('./realtime-event.service.js'),
                ]);
                await RealtimeEventService.publishActivity({
                    companyId: String(companyId),
                    eventType: params.eventType,
                    actorId: String(employeeId),
                    actorName: who.name,
                    actorAvatar: who.avatar,
                    employeeId: String(employeeId),
                    projectId: params.projectId ? String(params.projectId) : null,
                    taskId: params.taskId ? String(params.taskId) : null,
                    summary: params.summary(who.name),
                    metadata: params.metadata as Record<string, any> | undefined,
                });
            } catch (err: any) {
                console.warn('[LiveSignal] activity failed:', err?.message);
            }
        })();
    },

    /** Test helper: drop queued pushes and cached names. */
    _reset() {
        for (const e of pending.values()) clearTimeout(e.timer);
        pending.clear();
        people.clear();
    },
};

export default LiveSignal;
