import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Types } from 'mongoose';
import { RealtimeEventService } from '../src/modules/companyadmin/live-monitoring/services/realtime-event.service';
import { EmployeePresenceService } from '../src/modules/companyadmin/live-monitoring/services/employee-presence.service';
import { MonitoringAlertService } from '../src/modules/companyadmin/live-monitoring/services/monitoring-alert.service';
import { LiveMonitoringService } from '../src/modules/companyadmin/live-monitoring/services/live-monitoring.service';
import { MonitoringActivityModel } from '../src/modules/companyadmin/live-monitoring/models/monitoring-activity.model';
import { MonitoringAlertModel } from '../src/modules/companyadmin/live-monitoring/models/monitoring-alert.model';
import {
    MonitoringEventType,
    AlertSeverity,
    AlertType,
    AlertStatus,
} from '../src/modules/companyadmin/live-monitoring/live-monitoring.types';
import { Task } from '../src/modules/tasks/task.model';
import { Project } from '../src/modules/companyadmin/projects/project.model';
import { Attendance } from '../src/modules/attendance/attendance.model';
import LeaveRequest from '../src/modules/attendance/leave.model';
import { Meeting } from '../src/modules/meetings/models/meeting.model';
import AttendanceEvent from '../src/modules/attendance/attendance-event.model';
import { PresenceService } from '../src/sockets/presence.service';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { TimeTracking } from '../src/modules/task-tracking/time-tracking.model';
import { TimezoneUtils } from '../src/modules/attendance/utils/timezone.utils';
import * as DashboardMetrics from '../src/modules/dashboard/utils/dashboard-metrics';

import { FeatureAccessService } from '../src/modules/companyadmin/settings/feature-access.service';

/** Chainable, awaitable mongoose query mock resolving to `value`. */
const chain = (value: unknown) => {
    const q: any = {};
    for (const m of ['select', 'sort', 'limit', 'skip', 'populate']) q[m] = () => q;
    q.lean = () => Promise.resolve(value);
    q.then = (res: any, rej: any) => Promise.resolve(value).then(res, rej);
    return q;
};

describe('Production-Grade WorkSphere Live Monitoring Module Tests', () => {
    const companyIdA = new Types.ObjectId().toString();
    const companyIdB = new Types.ObjectId().toString();
    const employeeId1 = new Types.ObjectId().toString();
    const employeeId2 = new Types.ObjectId().toString();
    const adminUserId = new Types.ObjectId().toString();
    const projectId1 = new Types.ObjectId().toString();
    const taskId1 = new Types.ObjectId().toString();

    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(FeatureAccessService, 'canAccess').mockResolvedValue(true);
        RealtimeEventService.resetSequenceCounter();
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    describe('1. RealtimeEventService & Event Publication Envelope', () => {
        it('should assign monotonic sequence numbers per company and format standard event envelope', async () => {
            const mockSave = vi.fn().mockImplementation(function (this: any) {
                return Promise.resolve(this);
            });

            vi.spyOn(MonitoringActivityModel, 'findOne').mockReturnValue({
                sort: vi.fn().mockReturnValue({
                    select: vi.fn().mockReturnValue({
                        lean: vi.fn().mockResolvedValue({ sequence: 42 }),
                    }),
                }),
            } as any);

            vi.spyOn(MonitoringActivityModel.prototype, 'save').mockImplementation(mockSave);

            const result = await RealtimeEventService.publishEvent(
                companyIdA,
                MonitoringEventType.TASK_STATUS_CHANGED,
                {
                    actor: { userId: employeeId1, displayName: 'Alice' },
                    summary: 'Alice moved task to In Progress',
                    projectId: projectId1,
                    taskId: taskId1,
                    employeeId: employeeId1,
                    metadata: { newStatus: 'IN_PROGRESS' },
                }
            );

            expect(result).toBeDefined();
            expect(result.sequence).toBe(43);
            expect(result.schemaVersion).toBe(1);
            expect(result.companyId).toBe(companyIdA);
            expect(result.type).toBe(MonitoringEventType.TASK_STATUS_CHANGED);
            expect(result.data.summary).toBe('Alice moved task to In Progress');
            expect(result.data.actor.displayName).toBe('Alice');
        });

        it('should maintain independent sequence counters for different companies (Tenant Isolation)', async () => {
            RealtimeEventService.resetSequenceCounter();

            vi.spyOn(MonitoringActivityModel, 'findOne')
                .mockImplementationOnce(() => ({
                    sort: () => ({ select: () => ({ lean: vi.fn().mockResolvedValue({ sequence: 10 }) }) }),
                } as any))
                .mockImplementationOnce(() => ({
                    sort: () => ({ select: () => ({ lean: vi.fn().mockResolvedValue({ sequence: 500 }) }) }),
                } as any));

            vi.spyOn(MonitoringActivityModel.prototype, 'save').mockResolvedValue({} as any);

            const seqA = await RealtimeEventService.getNextSequence(companyIdA);
            const seqB = await RealtimeEventService.getNextSequence(companyIdB);

            expect(seqA).toBe(11);
            expect(seqB).toBe(501);
        });
    });

    describe('2. Employee Live Status & Presence Tracking', () => {
        it('should distinguish Online vs Offline based on socket connection state', () => {
            vi.spyOn(PresenceService, 'isUserOnline').mockImplementation((uid) => uid === employeeId1);

            const presence1 = EmployeePresenceService.isUserOnline(employeeId1);
            const presence2 = EmployeePresenceService.isUserOnline(employeeId2);

            expect(presence1).toBe(true);
            expect(presence2).toBe(false);
        });

        it('should record heartbeats without immediate database thrashing', () => {
            vi.spyOn(PresenceService, 'isUserOnline').mockReturnValue(true);
            EmployeePresenceService.recordHeartbeat(employeeId1);
            const presence = EmployeePresenceService.getPresence(employeeId1);

            expect(presence).toBeDefined();
            expect(presence?.isOnline).toBe(true);
            expect(presence?.lastSeenAt).toBeInstanceOf(Date);
        });

        it('derives work status only from recorded data (timer, breaks, leave, meetings, check-in/out)', async () => {
            const chain = (value: unknown) => {
                const q: any = {};
                for (const m of ['select', 'sort', 'limit', 'populate', 'lean']) q[m] = () => q;
                q.then = (res: any, rej: any) => Promise.resolve(value).then(res, rej);
                return q;
            };
            const ids = Array.from({ length: 6 }, () => new Types.ObjectId());
            const [working, onBreak, onLeave, idle, checkedOut, notIn] = ids;
            const now = Date.now();
            const ago = (min: number) => new Date(now - min * 60_000);
            const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
            const att = (emp: Types.ObjectId, inMin: number, outMin: number | null, extra: any = {}) => ({
                _id: new Types.ObjectId(), employeeId: emp, date: today, status: 'PRESENT',
                actual: { firstCheckIn: ago(inMin), lastCheckOut: outMin === null ? null : ago(outMin), workedMinutes: outMin === null ? 0 : 400 },
                metrics: { lateMinutes: 0 }, ...extra,
            });
            const breakAtt = att(onBreak, 120, null);
            const idleAtt = att(idle, 90, null, { metrics: { lateMinutes: 15 } });

            vi.spyOn(TimezoneUtils, 'getCompanyTimezone').mockResolvedValue('Asia/Kolkata');
            vi.spyOn(DashboardMetrics, 'buildTaskContext').mockResolvedValue({
                companyId: new Types.ObjectId(companyIdA),
                statuses: { completedIds: [], cancelledIds: [], closedIds: [], inProgressIds: [], reviewIds: [], blockedIds: [], nameById: new Map() },
                projectIds: [],
                taskBase: {},
            });
            vi.spyOn(EmployeePresenceService, 'isUserOnline').mockReturnValue(true);
            vi.spyOn(CompanyMember, 'find').mockReturnValue(
                chain(ids.map((id, i) => ({ userId: { _id: id, name: `E${i}`, email: `e${i}@x.com`, isActive: true } }))) as any
            );
            vi.spyOn(Attendance, 'find').mockReturnValue(
                chain([att(working, 200, null), breakAtt, idleAtt, att(checkedOut, 600, 60)]) as any
            );
            vi.spyOn(LeaveRequest, 'find').mockReturnValue(chain([{ employeeId: onLeave }]) as any);
            vi.spyOn(Meeting, 'find').mockReturnValue(chain([]) as any);
            vi.spyOn(TimeTracking, 'find').mockReturnValue(
                chain([{ userId: working, state: 'TRACKING', intervals: [{ type: 'WORK', startedAt: ago(30) }], taskId: null }]) as any
            );
            vi.spyOn(Task, 'find').mockReturnValue(chain([]) as any);
            vi.spyOn(Task, 'aggregate').mockResolvedValue([] as any);
            vi.spyOn(AttendanceEvent, 'find').mockReturnValue(
                chain([{ employeeId: onBreak, attendanceId: breakAtt._id, type: 'BREAK_START', timestamp: ago(20) }]) as any
            );

            EmployeePresenceService.invalidate();
            const records = await EmployeePresenceService.resolveCompanyEmployeesPresence(companyIdA);
            const byId = (id: Types.ObjectId) => records.find((r) => r.employeeId === id.toString())!;

            expect(byId(working).workStatus).toBe('WORKING');
            expect(byId(onBreak).workStatus).toBe('ON_BREAK');
            expect(byId(onBreak).breakMinutesToday).toBe(20);
            expect(byId(onBreak).workDurationMinutes).toBe(100); // 120 since check-in − 20 on break
            expect(byId(onLeave).workStatus).toBe('ON_LEAVE');
            // Checked in and online but no task timer: NOT assumed to be working
            expect(byId(idle).workStatus).toBe('IDLE');
            expect(byId(idle).isLate).toBe(true);
            expect(byId(checkedOut).workStatus).toBe('CHECKED_OUT');
            expect(byId(checkedOut).workDurationMinutes).toBe(400); // stored worked minutes
            expect(byId(notIn).workStatus).toBe('OFFLINE');
            expect(byId(notIn).attendanceStatus).toBe('NOT_CHECKED_IN');
        });
    });

    describe('3. Actionable Alert Generation & Deduplication', () => {
        const ruleSetup = (overdueTasks: any[], openAlerts: any[]) => {
            vi.spyOn(DashboardMetrics, 'buildTaskContext').mockResolvedValue({
                companyId: new Types.ObjectId(companyIdA),
                statuses: { completedIds: [], cancelledIds: [], closedIds: [], inProgressIds: [], reviewIds: [], blockedIds: [], nameById: new Map() },
                projectIds: [],
                taskBase: {},
            } as any);
            let call = 0;
            vi.spyOn(Task, 'find').mockImplementation((() => chain(call++ === 0 ? overdueTasks : [])) as any);
            vi.spyOn(Project, 'find').mockReturnValue(chain([]) as any);
            vi.spyOn(MonitoringAlertModel, 'find').mockReturnValue(chain(openAlerts) as any);
            const insert = vi.spyOn(MonitoringAlertModel, 'insertMany').mockImplementation((async (docs: any[]) =>
                docs.map((d) => ({ ...d, _id: new Types.ObjectId(), createdAt: new Date() }))) as any);
            const update = vi.spyOn(MonitoringAlertModel, 'updateMany').mockResolvedValue({} as any);
            const broadcast = vi.spyOn(RealtimeEventService, 'broadcastMonitoringEvent').mockResolvedValue({} as any);
            return { insert, update, broadcast };
        };
        const overdueTask = () => ({
            _id: new Types.ObjectId(taskId1),
            title: 'Overdue Task 1',
            taskNumber: 'T-1',
            dueDate: new Date(Date.now() - 86400000),
            assignedToId: { _id: new Types.ObjectId(employeeId1), name: 'Alice' },
            projectId: { _id: new Types.ObjectId(projectId1), name: 'Project 1' },
        });

        it('opens one alert per real problem, naming the person and the due date', async () => {
            const { insert, broadcast } = ruleSetup([overdueTask()], []);
            const alerts = await MonitoringAlertService.evaluateAndGenerateAlerts(companyIdA);
            expect(alerts).toHaveLength(1);
            expect(alerts[0].alertType).toBe(AlertType.OVERDUE_TASK);
            expect(alerts[0].summary).toContain('Alice');
            expect(alerts[0].metadata?.employeeId).toBe(employeeId1);
            expect(insert).toHaveBeenCalledTimes(1);
            expect(broadcast).toHaveBeenCalled();
        });

        it('does not duplicate an alert that is already open', async () => {
            const { insert } = ruleSetup([overdueTask()], [{ _id: new Types.ObjectId(), dedupKey: `overdue_task_${taskId1}` }]);
            const alerts = await MonitoringAlertService.evaluateAndGenerateAlerts(companyIdA);
            expect(alerts).toHaveLength(0);
            expect(insert).not.toHaveBeenCalled();
        });

        it('resolves alerts automatically once the problem is gone', async () => {
            const staleId = new Types.ObjectId();
            const { update } = ruleSetup([], [{ _id: staleId, dedupKey: `overdue_task_${new Types.ObjectId()}` }]);
            await MonitoringAlertService.evaluateAndGenerateAlerts(companyIdA);
            expect(update).toHaveBeenCalledTimes(1);
            expect((update.mock.calls[0][0] as any)._id.$in).toEqual([staleId]);
        });

        it('refuses to close an alert twice', async () => {
            vi.spyOn(MonitoringAlertModel, 'findOne').mockReturnValue(chain({ status: AlertStatus.RESOLVED }) as any);
            await expect(
                MonitoringAlertService.applyAction(companyIdA, new Types.ObjectId().toString(), adminUserId, 'resolve')
            ).rejects.toMatchObject({ statusCode: 409 });
        });

        it('should allow acknowledging and resolving alerts with user attribution', async () => {
            const mockAlertDoc = {
                _id: new Types.ObjectId(),
                companyId: new Types.ObjectId(companyIdA),
                status: AlertStatus.ACKNOWLEDGED,
                alertType: AlertType.OVERDUE_TASK,
                severity: AlertSeverity.HIGH,
                title: 'Task Overdue',
                summary: 'Task deadline passed',
                acknowledgedById: { _id: new Types.ObjectId(adminUserId), name: 'Admin' },
                acknowledgedAt: new Date(),
                resolvedById: null,
                resolvedAt: null,
                createdAt: new Date(),
                metadata: {},
            };

            vi.spyOn(MonitoringAlertModel, 'findOneAndUpdate').mockReturnValue({
                populate: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue(mockAlertDoc),
                }),
            } as any);
            vi.spyOn(RealtimeEventService, 'broadcastMonitoringEvent').mockReturnValue({} as any);

            const ackResult = await MonitoringAlertService.acknowledgeAlert(companyIdA, mockAlertDoc._id.toString(), adminUserId, 'Investigating');
            expect(ackResult?.status).toBe(AlertStatus.ACKNOWLEDGED);

            mockAlertDoc.status = AlertStatus.RESOLVED;
            mockAlertDoc.resolvedById = { _id: new Types.ObjectId(adminUserId), name: 'Admin' } as any;
            mockAlertDoc.resolvedAt = new Date() as any;

            const resolveResult = await MonitoringAlertService.resolveAlert(companyIdA, mockAlertDoc._id.toString(), adminUserId, 'Completed', 'Task delivered');
            expect(resolveResult?.status).toBe(AlertStatus.RESOLVED);
        });
    });

    describe('4. Dashboard Overview & Aggregations', () => {
        it('should calculate live overview metrics with employee presence, tasks, and project summaries', async () => {
            vi.spyOn(PresenceService, 'isUserOnline').mockReturnValue(true);
            vi.spyOn(EmployeePresenceService, 'resolveCompanyEmployeesPresence').mockResolvedValue([
                {
                    employeeId: employeeId1,
                    name: 'Alice',
                    email: 'alice@example.com',
                    presenceStatus: 'ONLINE',
                    workStatus: 'WORKING',
                    attendanceStatus: 'PRESENT',
                    checkInTime: new Date().toISOString(),
                    checkOutTime: null,
                    workDurationMinutes: 120,
                    lastSeenAt: new Date().toISOString(),
                    lastHeartbeatAt: null,
                },
            ]);

            vi.spyOn(CompanyMember, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue([{ userId: new Types.ObjectId(employeeId1) }]),
                }),
            } as any);

            vi.spyOn(Attendance, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue([{ _id: new Types.ObjectId(), status: 'PRESENT' }]),
                }),
            } as any);

            vi.spyOn(LeaveRequest, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue([]),
                }),
            } as any);

            vi.spyOn(Meeting, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue([]),
                }),
            } as any);

            vi.spyOn(TimeTracking, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({
                    lean: vi.fn().mockResolvedValue([]),
                }),
            } as any);

            vi.spyOn(Project, 'find').mockReturnValue({
                select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
            } as any);

            vi.spyOn(Task, 'aggregate').mockResolvedValue([
                { total: 5, completed: 2, overdue: 1, inReview: 1 },
            ]);

            vi.spyOn(MonitoringAlertService, 'evaluateInBackground').mockImplementation(() => {});
            vi.spyOn(MonitoringAlertModel, 'aggregate').mockResolvedValue([{ _id: { status: 'ACTIVE', severity: 'HIGH' }, n: 1 }] as any);
            vi.spyOn(MonitoringAlertModel, 'find').mockReturnValue(chain([]) as any);
            vi.spyOn(MonitoringActivityModel, 'find').mockReturnValue({
                sort: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                        select: vi.fn().mockReturnValue({
                            lean: vi.fn().mockResolvedValue([]),
                        }),
                    }),
                }),
            } as any);

            const overview = await LiveMonitoringService.getDashboardOverview(companyIdA, true);

            expect(overview).toBeDefined();
            expect(overview.companyId).toBe(companyIdA);
            expect(overview.employees.totalActive).toBe(1);
            expect(overview.employees.online).toBe(1);
            expect(overview.employees.working).toBe(1);
            expect(overview.attendance.checkedIn).toBe(1);
            expect(overview.attendance.attendanceRate).toBe(100);
            expect(overview.snapshotTimestamp).toBeDefined();
            expect(overview.alerts.activeCount).toBe(1);
        });
    });

    describe('5. Activity Feed Cursor Pagination', () => {
        it('should support stable cursor pagination on activity feed', async () => {
            const mockEvents = [
                {
                    _id: new Types.ObjectId(),
                    eventId: 'evt-100',
                    companyId: new Types.ObjectId(companyIdA),
                    eventType: MonitoringEventType.TASK_COMPLETED,
                    actorId: new Types.ObjectId(employeeId1),
                    actorName: 'Bob',
                    summary: 'Bob completed task',
                    occurredAt: new Date(),
                    sequence: 100,
                },
                {
                    _id: new Types.ObjectId(),
                    eventId: 'evt-99',
                    companyId: new Types.ObjectId(companyIdA),
                    eventType: MonitoringEventType.ATTENDANCE_CHECKED_IN,
                    actorId: new Types.ObjectId(employeeId2),
                    actorName: 'Alice',
                    summary: 'Alice checked in',
                    occurredAt: new Date(Date.now() - 1000),
                    sequence: 99,
                },
            ];

            vi.spyOn(MonitoringActivityModel, 'find').mockReturnValue({
                sort: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                        lean: vi.fn().mockResolvedValue(mockEvents),
                    }),
                }),
            } as any);

            const feed = await LiveMonitoringService.getActivityFeed(companyIdA, { limit: 2 });
            expect(feed.items.length).toBe(2);
            expect(feed.items[0].sequence).toBe(100);
            expect(feed.hasMore).toBe(false);
        });
    });
});

describe('People list: filters and counts that add up', () => {
    const companyIdA = new Types.ObjectId().toString();
    const rec = (id: string, workStatus: any, extra: any = {}) => ({
        employeeId: id,
        name: `Person ${id}`,
        email: `${id}@x.test`,
        designation: extra.designation ?? 'Engineer',
        department: 'Tech',
        presenceStatus: 'ONLINE',
        workStatus,
        lastSeenAt: null,
        ...extra,
    });

    it('counts every status for the chips and filters "Checked out", late and long breaks', async () => {
        const longAgo = new Date(Date.now() - 90 * 60_000).toISOString();
        const recent = new Date(Date.now() - 10 * 60_000).toISOString();
        vi.spyOn(EmployeePresenceService, 'resolveCompanyEmployeesPresence').mockResolvedValue([
            rec('a', 'WORKING', { checkInTime: recent, isLate: true }),
            rec('b', 'ON_BREAK', { checkInTime: recent, breakStartedAt: longAgo }),
            rec('c', 'ON_BREAK', { checkInTime: recent, breakStartedAt: recent }),
            rec('d', 'CHECKED_OUT', { checkInTime: recent }),
            rec('e', 'NOT_RECORDED', { designation: 'Designer' }),
        ] as any);

        const all = await LiveMonitoringService.getLiveEmployees(companyIdA, {});
        expect(all.counts.ALL).toBe(5);
        expect(all.counts.ON_BREAK).toBe(2);
        expect(all.counts.OFFLINE).toBe(1); // NOT_RECORDED counts as "not checked in"
        expect(all.counts.LATE).toBe(1);
        expect(all.counts.LONG_BREAK).toBe(1);
        expect(all.employees[0].workStatus).toBe('WORKING'); // busiest first
        expect(all.designations).toEqual(['Designer', 'Engineer']);

        expect((await LiveMonitoringService.getLiveEmployees(companyIdA, { workStatus: 'CHECKED_OUT' })).total).toBe(1);
        expect((await LiveMonitoringService.getLiveEmployees(companyIdA, { attention: 'LONG_BREAK' })).employees.map((e) => e.employeeId)).toEqual(['b']);
        expect((await LiveMonitoringService.getLiveEmployees(companyIdA, { designation: 'Designer' })).total).toBe(1);
        // Search also matches the role
        expect((await LiveMonitoringService.getLiveEmployees(companyIdA, { search: 'design' })).total).toBe(1);
    });
});
