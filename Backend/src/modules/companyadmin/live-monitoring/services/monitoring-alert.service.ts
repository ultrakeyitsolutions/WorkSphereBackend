import { Types } from 'mongoose';
import {
    AlertType,
    AlertSeverity,
    AlertStatus,
    IMonitoringAlertDto,
    MONITORING_SOCKET_EVENTS,
} from '../live-monitoring.types';
import { MonitoringAlert } from '../models/monitoring-alert.model';
import { Task } from '../../../tasks/task.model';
import { Project } from '../../projects/project.model';
import { ProjectStatus } from '../../projects/project.types';
import { RealtimeEventService } from './realtime-event.service';
import { AppError } from '../../../../utils/AppError';
import { and, buildTaskContext, liveProjectMatch, TaskFilter } from '../../../dashboard/utils/dashboard-metrics';
import { TaskCriticality } from '../../../tasks/task.model';

const OPEN_STATUSES = [AlertStatus.ACTIVE, AlertStatus.ACKNOWLEDGED];
/** Re-check alert rules at most this often per company (background, never on the request path). */
const EVALUATE_EVERY_MS = 3 * 60_000;
/** Cap on new alerts per rule per run, so a backlog can't flood the inbox in one go. */
const MAX_NEW_PER_RULE = 50;
const fmtDay = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

interface Candidate {
    dedupKey: string;
    alertType: AlertType;
    severity: AlertSeverity;
    title: string;
    summary: string;
    resourceType: 'TASK' | 'PROJECT';
    resourceId: Types.ObjectId;
    metadata: Record<string, unknown>;
}

export class MonitoringAlertService {
    private static lastRun = new Map<string, number>();
    private static running = new Set<string>();

    /** Fire-and-forget evaluation, throttled per company. Safe to call on every page load. */
    public static evaluateInBackground(companyId: string): void {
        const last = this.lastRun.get(companyId) || 0;
        if (Date.now() - last < EVALUATE_EVERY_MS || this.running.has(companyId)) return;
        this.lastRun.set(companyId, Date.now());
        setImmediate(() => {
            this.evaluateAndGenerateAlerts(companyId).catch((err) => console.error('[MonitoringAlertService] background check failed:', err?.message));
        });
    }

    /**
     * Checks the rules and keeps alerts in step with reality:
     *   - Overdue task      : open (not done / cancelled), not deleted, due date passed
     *   - Unassigned critical: open, CRITICAL, nobody assigned
     *   - Deadline soon     : active project ending within 3 days
     * New problems open one alert each (deduplicated). Alerts whose problem is gone
     * (task done, reassigned, deadline moved) are resolved automatically.
     */
    public static async evaluateAndGenerateAlerts(companyId: string): Promise<IMonitoringAlertDto[]> {
        if (!companyId || !Types.ObjectId.isValid(companyId) || this.running.has(companyId)) return [];
        this.running.add(companyId);
        this.lastRun.set(companyId, Date.now());
        const created: IMonitoringAlertDto[] = [];
        try {
            const companyObjId = new Types.ObjectId(companyId);
            const now = new Date();
            const ctx = await buildTaskContext(companyObjId);
            const S = ctx.statuses;
            const liveTask = and(ctx.taskBase, { isActive: { $ne: false }, deletedAt: null });
            const threeDays = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

            const [overdue, unassigned, projects] = await Promise.all([
                Task.find(and(liveTask, TaskFilter.overdue(S, now)))
                    .select('title taskNumber dueDate deliveryDate assignedToId projectId')
                    .populate<{ assignedToId: { _id: Types.ObjectId; name: string } }>('assignedToId', 'name')
                    .populate<{ projectId: { _id: Types.ObjectId; name: string } }>('projectId', 'name')
                    .sort({ dueDate: 1 })
                    .limit(500)
                    .lean(),
                Task.find(and(liveTask, TaskFilter.open(S), { criticality: TaskCriticality.CRITICAL, $or: [{ assignedToId: null }, { assignedToId: { $exists: false } }] }))
                    .select('title taskNumber projectId')
                    .populate<{ projectId: { _id: Types.ObjectId; name: string } }>('projectId', 'name')
                    .limit(200)
                    .lean(),
                Project.find({ ...liveProjectMatch(companyObjId), status: ProjectStatus.ACTIVE, endDate: { $gt: now, $lte: threeDays } })
                    .select('name endDate')
                    .limit(100)
                    .lean(),
            ]);

            const candidates: Candidate[] = [];
            for (const t of overdue as any[]) {
                const due = t.dueDate || t.deliveryDate;
                candidates.push({
                    dedupKey: `overdue_task_${t._id}`,
                    alertType: AlertType.OVERDUE_TASK,
                    severity: AlertSeverity.HIGH,
                    title: `Overdue: ${t.taskNumber ? `${t.taskNumber} · ` : ''}${t.title}`,
                    summary: `"${t.title}" was due on ${fmtDay(due)} and isn't finished${t.assignedToId?.name ? ` (assigned to ${t.assignedToId.name})` : ''}.`,
                    resourceType: 'TASK',
                    resourceId: t._id,
                    metadata: {
                        taskId: String(t._id),
                        taskNumber: t.taskNumber,
                        dueDate: due,
                        employeeId: t.assignedToId?._id ? String(t.assignedToId._id) : undefined,
                        assignedToName: t.assignedToId?.name || 'Unassigned',
                        projectName: t.projectId?.name || '',
                    },
                });
            }
            for (const t of unassigned as any[]) {
                candidates.push({
                    dedupKey: `unassigned_critical_${t._id}`,
                    alertType: AlertType.UNASSIGNED_CRITICAL_TASK,
                    severity: AlertSeverity.HIGH,
                    title: `Critical task has no owner: ${t.taskNumber ? `${t.taskNumber} · ` : ''}${t.title}`,
                    summary: `"${t.title}" is marked critical but nobody is assigned.`,
                    resourceType: 'TASK',
                    resourceId: t._id,
                    metadata: { taskId: String(t._id), taskNumber: t.taskNumber, projectName: t.projectId?.name || '' },
                });
            }
            for (const p of projects as any[]) {
                candidates.push({
                    dedupKey: `deadline_project_${p._id}`,
                    alertType: AlertType.UPCOMING_DEADLINE,
                    severity: AlertSeverity.MEDIUM,
                    title: `Deadline soon: ${p.name}`,
                    summary: `"${p.name}" is due on ${fmtDay(p.endDate)}.`,
                    resourceType: 'PROJECT',
                    resourceId: p._id,
                    metadata: { projectId: String(p._id), projectName: p.name, endDate: p.endDate },
                });
            }

            // One query for every open rule-based alert (instead of one lookup per task).
            const open = await MonitoringAlert.find({
                companyId: companyObjId,
                status: { $in: OPEN_STATUSES },
                alertType: { $in: [AlertType.OVERDUE_TASK, AlertType.UNASSIGNED_CRITICAL_TASK, AlertType.UPCOMING_DEADLINE] },
            })
                .select('dedupKey')
                .lean();
            const openKeys = new Set(open.map((a: any) => a.dedupKey));
            const stillTrue = new Set(candidates.map((c) => c.dedupKey));

            // New problems
            const perRule = new Map<string, number>();
            const fresh = candidates.filter((c) => {
                if (openKeys.has(c.dedupKey)) return false;
                const n = (perRule.get(c.alertType) || 0) + 1;
                perRule.set(c.alertType, n);
                return n <= MAX_NEW_PER_RULE;
            });
            if (fresh.length) {
                const docs = await MonitoringAlert.insertMany(
                    fresh.map((c) => ({ companyId: companyObjId, status: AlertStatus.ACTIVE, ...c })),
                    { ordered: false }
                ).catch((err: any) => (err?.insertedDocs as any[]) || []);
                for (const d of docs as any[]) {
                    const dto = this.toDto(d);
                    created.push(dto);
                    void RealtimeEventService.broadcastMonitoringEvent(companyId, MONITORING_SOCKET_EVENTS.ALERT_CREATED, dto);
                }
            }

            // Problems that went away → resolve automatically
            // A rule whose query hit its cap may have missed real problems: don't auto-resolve those.
            const truncated = new Set<string>();
            if (overdue.length >= 500) truncated.add('overdue_task_');
            if (unassigned.length >= 200) truncated.add('unassigned_critical_');
            if (projects.length >= 100) truncated.add('deadline_project_');
            const gone = open
                .filter((a: any) => a.dedupKey && !stillTrue.has(a.dedupKey) && ![...truncated].some((p) => a.dedupKey.startsWith(p)))
                .map((a: any) => a._id);
            if (gone.length) {
                await MonitoringAlert.updateMany(
                    { _id: { $in: gone }, status: { $in: OPEN_STATUSES } },
                    { $set: { status: AlertStatus.RESOLVED, resolvedAt: now, resolutionReason: 'Fixed — the problem no longer applies' } }
                );
                void RealtimeEventService.broadcastMonitoringEvent(companyId, MONITORING_SOCKET_EVENTS.ALERT_UPDATED, { autoResolved: gone.length });
            }
        } catch (err) {
            console.error('[MonitoringAlertService] Error evaluating alerts:', err);
        } finally {
            this.running.delete(companyId);
        }
        return created;
    }

    /**
     * Acknowledge or resolve with clear rules (used by Live and Detailed Monitoring):
     *   - 404 when the alert isn't in this company
     *   - 409 when it is already closed, or already acknowledged and asked to acknowledge again
     * The status check is part of the update, so two admins clicking at once can't both win.
     */
    public static async applyAction(
        companyId: string,
        alertId: string,
        actorId: string,
        action: 'acknowledge' | 'resolve',
        note?: string,
        resolutionReason?: string
    ): Promise<IMonitoringAlertDto> {
        if (!Types.ObjectId.isValid(alertId)) throw AppError.notFound("We couldn't find this alert.");
        const alert = await MonitoringAlert.findOne({ _id: new Types.ObjectId(alertId), companyId: new Types.ObjectId(companyId) }).select('status').lean();
        if (!alert) throw AppError.notFound("We couldn't find this alert.");
        if (alert.status === AlertStatus.RESOLVED || alert.status === AlertStatus.DISMISSED) {
            throw AppError.conflict('This alert is already closed.');
        }
        if (action === 'acknowledge' && alert.status === AlertStatus.ACKNOWLEDGED) {
            throw AppError.conflict('This alert is already marked as seen.');
        }
        const updated =
            action === 'acknowledge'
                ? await this.acknowledgeAlert(companyId, alertId, actorId, note)
                : await this.resolveAlert(companyId, alertId, actorId, note, resolutionReason);
        if (!updated) throw AppError.conflict('This alert was just changed by someone else. Refresh to see it.');
        return updated;
    }

    /**
     * Alerts list. status: OPEN (active + seen, default), ACTIVE, ACKNOWLEDGED, RESOLVED (incl. dismissed) or ALL.
     * `counts` cover the whole company so the tabs always show real numbers.
     */
    public static async getAlerts(
        companyId: string,
        params: {
            severity?: string;
            alertType?: string;
            status?: string;
            cursor?: string;
            page?: number;
            pageSize?: number;
            limit?: number;
        } = {}
    ): Promise<{ alerts: IMonitoringAlertDto[]; total: number; page: number; limit: number; counts: { open: number; active: number; acknowledged: number; resolved: number; all: number } }> {
        const companyObjId = new Types.ObjectId(companyId);
        const limit = Math.min(100, Math.max(1, params.pageSize || params.limit || 20));
        const page = Math.max(1, params.page || 1);

        const filter: Record<string, unknown> = { companyId: companyObjId };
        if (params.severity) filter.severity = params.severity;
        if (params.alertType) filter.alertType = params.alertType;
        const status = (params.status || 'OPEN').toUpperCase();
        if (status === 'OPEN') filter.status = { $in: OPEN_STATUSES };
        else if (status === 'RESOLVED') filter.status = { $in: [AlertStatus.RESOLVED, AlertStatus.DISMISSED] };
        else if (status !== 'ALL') filter.status = status;

        const [alerts, total, grouped] = await Promise.all([
            MonitoringAlert.find(filter)
                .sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .populate<{ acknowledgedById: { _id: Types.ObjectId; name: string } }>('acknowledgedById', 'name')
                .populate<{ resolvedById: { _id: Types.ObjectId; name: string } }>('resolvedById', 'name')
                .lean(),
            MonitoringAlert.countDocuments(filter),
            MonitoringAlert.aggregate([{ $match: { companyId: companyObjId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
        ]);
        const by = new Map<string, number>(grouped.map((g: any) => [g._id, g.n]));
        const active = by.get(AlertStatus.ACTIVE) || 0;
        const acknowledged = by.get(AlertStatus.ACKNOWLEDGED) || 0;
        const resolved = (by.get(AlertStatus.RESOLVED) || 0) + (by.get(AlertStatus.DISMISSED) || 0);

        return {
            alerts: alerts.map((a) => this.toDto(a)),
            total,
            page,
            limit,
            counts: { open: active + acknowledged, active, acknowledged, resolved, all: active + acknowledged + resolved },
        };
    }

    /**
     * Acknowledge an active alert
     */
    public static async acknowledgeAlert(
        companyId: string,
        alertId: string,
        userId: string,
        note?: string
    ): Promise<IMonitoringAlertDto | null> {
        if (!Types.ObjectId.isValid(alertId) || !Types.ObjectId.isValid(userId)) return null;

        const updated = await MonitoringAlert.findOneAndUpdate(
            {
                _id: new Types.ObjectId(alertId),
                companyId: new Types.ObjectId(companyId),
                status: AlertStatus.ACTIVE,
            },
            {
                $set: {
                    status: AlertStatus.ACKNOWLEDGED,
                    acknowledgedById: new Types.ObjectId(userId),
                    acknowledgedAt: new Date(),
                    ...(note ? { 'metadata.acknowledgementNote': note } : {}),
                },
            },
            { returnDocument: 'after' }
        )
            .populate<{ acknowledgedById: { _id: Types.ObjectId; name: string } }>('acknowledgedById', 'name')
            .lean();

        if (updated) {
            const dto = this.toDto(updated);
            RealtimeEventService.broadcastMonitoringEvent(
                companyId,
                MONITORING_SOCKET_EVENTS.ALERT_UPDATED,
                dto
            );
            return dto;
        }

        return null;
    }

    /**
     * Resolve an alert
     */
    public static async resolveAlert(
        companyId: string,
        alertId: string,
        userId: string,
        note?: string,
        resolutionReason?: string
    ): Promise<IMonitoringAlertDto | null> {
        if (!Types.ObjectId.isValid(alertId) || !Types.ObjectId.isValid(userId)) return null;

        const updated = await MonitoringAlert.findOneAndUpdate(
            {
                _id: new Types.ObjectId(alertId),
                companyId: new Types.ObjectId(companyId),
                status: { $in: OPEN_STATUSES },
            },
            {
                $set: {
                    status: AlertStatus.RESOLVED,
                    resolvedById: new Types.ObjectId(userId),
                    resolvedAt: new Date(),
                    ...(resolutionReason ? { resolutionReason } : {}),
                    ...(note ? { 'metadata.resolutionNote': note } : {}),
                },
            },
            { returnDocument: 'after' }
        )
            .populate<{ resolvedById: { _id: Types.ObjectId; name: string } }>('resolvedById', 'name')
            .lean();

        if (updated) {
            const dto = this.toDto(updated);
            RealtimeEventService.broadcastMonitoringEvent(
                companyId,
                MONITORING_SOCKET_EVENTS.ALERT_UPDATED,
                dto
            );
            return dto;
        }

        return null;
    }

    /** Kept for older callers. */
    public static mapToDto(alertDoc: any): IMonitoringAlertDto {
        return this.toDto(alertDoc);
    }

    public static toDto(alertDoc: any): IMonitoringAlertDto {
        return {
            id: alertDoc._id.toString(),
            companyId: alertDoc.companyId.toString(),
            alertType: alertDoc.alertType,
            severity: alertDoc.severity,
            title: alertDoc.title,
            summary: alertDoc.summary,
            resourceType: alertDoc.resourceType,
            resourceId: alertDoc.resourceId ? alertDoc.resourceId.toString() : undefined,
            status: alertDoc.status,
            acknowledgedBy: alertDoc.acknowledgedById
                ? {
                      id: alertDoc.acknowledgedById._id?.toString() || alertDoc.acknowledgedById.toString(),
                      name: alertDoc.acknowledgedById.name || 'Admin',
                  }
                : null,
            acknowledgedAt: alertDoc.acknowledgedAt || null,
            resolvedBy: alertDoc.resolvedById
                ? {
                      id: alertDoc.resolvedById._id?.toString() || alertDoc.resolvedById.toString(),
                      name: alertDoc.resolvedById.name || 'Admin',
                  }
                : null,
            resolvedAt: alertDoc.resolvedAt || null,
            createdAt: alertDoc.createdAt,
            metadata: alertDoc.metadata || {},
        };
    }
}
export default MonitoringAlertService;
