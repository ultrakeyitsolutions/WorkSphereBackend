/**
 * Breaks during a working day.
 *
 * The record is the existing AttendanceEvent pair BREAK_START / BREAK_END: its metadata carries the
 * kind of break, the reason and the rule (limit, paid) that applied when it started. While a break
 * runs, `attendance.activeBreak` names it; that one field is claimed atomically, so a person can
 * never have two breaks at once, whatever the number of tabs, devices or retries.
 * All times are the server's. Clients only draw a timer from `startedAt`.
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { MonitoringEventType } from '../../companyadmin/live-monitoring/live-monitoring.types';
import { LiveSignal } from '../../companyadmin/live-monitoring/services/live-signal.service';
import { CompanySettings } from '../../companyadmin/settings/company-settings.model';
import { CompanySettingsService } from '../../companyadmin/settings/company-settings.service';
import { EscalationCategory, EscalationSourceModule } from '../../escalation/constants/escalation.constants';
import { EscalationEngine } from '../../escalation/services/EscalationEngine';
import { TaskTrackingService } from '../../task-tracking/task-tracking.service';
import { TimesheetApproval } from '../../timesheet/timesheet-approval.model';
import { TimesheetApprovalStatus } from '../../timesheet/timesheet.types';
import { AttendanceCalculationService } from '../attendance-calculation.service';
import { AttendanceEvent } from '../attendance-event.model';
import { Attendance } from '../attendance.model';
import { AttendanceEventType, AttendanceStatus, IActiveBreak, IAttendanceDocument } from '../attendance.types';
import { TimezoneUtils } from '../utils/timezone.utils';
import {
    BreakClosedBy, breakMinutesWithin, breakPhrase, BreakPolicy, BreakType, pairBreaks, PairedBreak, resolveBreakPolicy, toMinutes,
} from './break.rules';

const oid = (id: string) => new Types.ObjectId(id);
const BREAK_EVENTS = { $in: [AttendanceEventType.BREAK_START, AttendanceEventType.BREAK_END] };
/** A repeated tap or a retried request inside this time gets the same answer, not an error. */
const RETRY_WINDOW_MS = 10_000;

export const BREAK_ERRORS = { ACTIVE: 'BREAK_ACTIVE', NONE: 'NO_ACTIVE_BREAK', CHECK_IN: 'CHECK_IN_REQUIRED' } as const;

const endEventIdOf = (startEventId: unknown) => oid(createHash('sha256').update(`break-end:${startEventId}`).digest('hex').slice(0, 24));

export class BreakService {
    // ── Policy ───────────────────────────────────────────────────────────────

    static async getPolicy(companyId: string): Promise<BreakPolicy> {
        const settings: any = await CompanySettings.findOne({ companyId: oid(companyId) }).select('attendancePolicies.breaks').lean();
        return resolveBreakPolicy(settings?.attendancePolicies?.breaks);
    }

    static async updatePolicy(companyId: string, actorId: string, next: BreakPolicy): Promise<BreakPolicy> {
        const before = await this.getPolicy(companyId);
        await CompanySettingsService.getSettings(companyId); // creates the settings record when missing
        const after = resolveBreakPolicy(next);
        await CompanySettings.updateOne(
            { companyId: oid(companyId) },
            { $set: { 'attendancePolicies.breaks': after, updatedBy: oid(actorId) } },
            { runValidators: true }
        );
        AuditLogService.log({
            action: AuditAction.BREAK_POLICY_UPDATED, actorId, companyId,
            description: 'Changed the break policy', metadata: { before, after },
        });
        return after;
    }

    // ── Reading ──────────────────────────────────────────────────────────────

    static async breaksOf(attendanceIds: unknown[], openUntil: Date | null = null): Promise<Map<string, PairedBreak[]>> {
        const events: any[] = attendanceIds.length
            ? await AttendanceEvent.find({ attendanceId: { $in: attendanceIds as Types.ObjectId[] }, type: BREAK_EVENTS })
                  .select('attendanceId type timestamp metadata').lean()
            : [];
        const grouped = new Map<string, any[]>();
        for (const e of events) {
            const key = String(e.attendanceId);
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key)!.push(e);
        }
        return new Map([...grouped].map(([key, list]) => [key, pairBreaks(list, openUntil)]));
    }

    /** Break minutes of one attendance record between two times. */
    static async minutesBetween(attendanceId: unknown, from: Date | null, to: Date | null): Promise<number> {
        if (!from || !to) return 0;
        return breakMinutesWithin((await this.breaksOf([attendanceId])).get(String(attendanceId)) || [], from, to);
    }

    /** Today's breaks for the person themselves: enough to rebuild the timer on any device. */
    static async today(attendance: any, now = new Date()) {
        const checkOut: Date | null = attendance?.actual?.lastCheckOut || null;
        const checkIn: Date | null = attendance?.actual?.firstCheckIn || null;
        const list = attendance && checkIn ? (await this.breaksOf([attendance._id], checkOut || now)).get(String(attendance._id)) || [] : [];
        const open = checkOut ? undefined : list.find((b) => !b.endedAt);
        const ms = list.reduce((sum, b) => sum + b.ms, 0);
        return {
            active: open
                ? { id: open.startEventId, type: open.type, reason: open.reason, startedAt: open.startedAt, limitMinutes: open.limitMinutes, paid: open.paid }
                : null,
            count: list.length,
            totalSeconds: Math.floor(ms / 1000),
            /** Check-in → now (or check-out) without the breaks. */
            workedSeconds: checkIn ? Math.max(0, Math.floor(((checkOut || now).getTime() - checkIn.getTime() - ms) / 1000)) : 0,
        };
    }

    // ── Start and resume ─────────────────────────────────────────────────────

    private static async currentAttendance(companyId: string, employeeId: string, now: Date) {
        const timezone = await TimezoneUtils.getCompanyTimezone(companyId);
        const { cycleDate } = await AttendanceCalculationService.resolveShiftSchedule(companyId, employeeId, now, timezone);
        return {
            cycleDate,
            attendance: await Attendance.findOne({ companyId: oid(companyId), employeeId: oid(employeeId), date: cycleDate }),
        };
    }

    /** The open break of a record, also when it was started before `activeBreak` existed. */
    static async openBreak(attendance: any): Promise<IActiveBreak | null> {
        if (attendance.activeBreak?.startEventId) return attendance.activeBreak;
        const open = (await this.breaksOf([attendance._id])).get(String(attendance._id))?.find((b) => !b.endedAt);
        return open
            ? { startEventId: oid(open.startEventId), startedAt: open.startedAt, type: open.type, limitMinutes: open.limitMinutes, pausedTaskId: null }
            : null;
    }

    static async start(companyId: string, employeeId: string, dto: { type?: BreakType; reason?: string; source?: string }) {
        const now = new Date();
        const type: BreakType = dto.type || 'OTHER';
        const [policy, { attendance }] = await Promise.all([this.getPolicy(companyId), this.currentAttendance(companyId, employeeId, now)]);
        const rule = policy.types.find((t) => t.type === type)!;

        if (!attendance?.actual?.firstCheckIn || attendance.actual.lastCheckOut) {
            throw AppError.conflict('Check in before you take a break.', { code: BREAK_ERRORS.CHECK_IN });
        }
        const running = await this.openBreak(attendance);
        if (running) {
            const isRetry = running.type === type && now.getTime() - new Date(running.startedAt).getTime() < RETRY_WINDOW_MS;
            if (isRetry) return { attendance, break: await this.today(attendance) };
            throw AppError.conflict('You are already on a break. Resume work before starting another one.', { code: BREAK_ERRORS.ACTIVE });
        }
        if (!policy.enabled || !rule.enabled) throw AppError.forbidden('Your company does not allow this kind of break.');

        const activeBreak: IActiveBreak = { startEventId: new Types.ObjectId(), startedAt: now, type, limitMinutes: rule.limitMinutes, pausedTaskId: null };
        const claimed = await Attendance.findOneAndUpdate(
            { _id: attendance._id, companyId: attendance.companyId, activeBreak: null, 'actual.lastCheckOut': null },
            { $set: { activeBreak } },
            { returnDocument: 'after' }
        );
        if (!claimed) throw AppError.conflict('You are already on a break, or already checked out.', { code: BREAK_ERRORS.ACTIVE });

        try {
            await AttendanceEvent.create({
                _id: activeBreak.startEventId,
                companyId: attendance.companyId, employeeId: attendance.employeeId, attendanceId: attendance._id,
                type: AttendanceEventType.BREAK_START, timestamp: now, source: dto.source || 'WEB',
                metadata: { breakType: type, reason: dto.reason?.trim() || null, paid: rule.paid, limitMinutes: rule.limitMinutes },
            });
        } catch (err) {
            await Attendance.updateOne({ _id: attendance._id, 'activeBreak.startEventId': activeBreak.startEventId }, { $set: { activeBreak: null } });
            throw err;
        }

        const pausedTaskId = await TaskTrackingService.pauseForBreak(companyId, employeeId).catch((err) => {
            console.error('[BreakService] could not pause the task timer:', err?.message);
            return null;
        });
        if (pausedTaskId) {
            await Attendance.updateOne({ _id: attendance._id, 'activeBreak.startEventId': activeBreak.startEventId }, { $set: { 'activeBreak.pausedTaskId': oid(pausedTaskId) } });
        }

        LiveSignal.activity({
            companyId, employeeId, eventType: MonitoringEventType.BREAK_STARTED, metadata: { breakType: type },
            summary: (n) => `${n} started ${breakPhrase(type)}`,
        });
        return { attendance: claimed, break: await this.today(claimed) };
    }

    static async end(companyId: string, employeeId: string, dto: { source?: string } = {}) {
        const now = new Date();
        const { attendance: current, cycleDate } = await this.currentAttendance(companyId, employeeId, now);
        let attendance: any = current;
        let running = attendance && !attendance.actual?.lastCheckOut ? await this.openBreak(attendance) : null;
        if (!running) {
            // A night shift can roll over to a new working day while the break is still running.
            const earlier = await Attendance.findOne({
                companyId: oid(companyId), employeeId: oid(employeeId), date: TimezoneUtils.addDaysToDateString(cycleDate, -1),
                'actual.lastCheckOut': null, 'activeBreak.startEventId': { $ne: null },
            });
            if (earlier) {
                attendance = earlier;
                running = earlier.activeBreak!;
            }
        }
        if (!running) {
            const last = attendance ? (await this.breaksOf([attendance._id])).get(String(attendance._id))?.at(-1) : undefined;
            if (last?.endedAt && now.getTime() - last.endedAt.getTime() < RETRY_WINDOW_MS) return { attendance, break: await this.today(attendance) };
            throw AppError.conflict('You are not on a break.', { code: BREAK_ERRORS.NONE });
        }

        const closed = await this.close(attendance, running, now, 'EMPLOYEE', dto.source);
        if (closed && running.pausedTaskId) {
            await TaskTrackingService.resumeAfterBreak(companyId, employeeId, String(running.pausedTaskId)).catch((err) =>
                console.error('[BreakService] could not resume the task timer:', err?.message)
            );
        }
        if (closed) {
            LiveSignal.activity({
                companyId, employeeId, eventType: MonitoringEventType.BREAK_ENDED, metadata: { breakType: running.type },
                summary: (n) => `${n} is back from ${breakPhrase(running!.type)}`,
            });
        }
        attendance.activeBreak = null;
        return { attendance, break: await this.today(attendance) };
    }

    /** Ends the open break when its owner checks out. The paused task timer stays paused. */
    static async closeForCheckOut(attendance: IAttendanceDocument, at: Date, source?: string) {
        const running = await this.openBreak(attendance);
        if (running) await this.close(attendance, running, at, 'CHECK_OUT', source);
    }

    /**
     * Writes the BREAK_END. Its id is derived from the start's id, so the database accepts one end per
     * break and only one of several simultaneous callers can win; the others get false.
     * The end is written before the marker is cleared: the other way round, a request arriving in
     * between would find a start without an end and close the break again.
     */
    private static async close(attendance: any, running: IActiveBreak, at: Date, closedBy: BreakClosedBy, source = 'WEB', extra: Record<string, unknown> = {}): Promise<boolean> {
        const endedAt = new Date(Math.max(at.getTime(), new Date(running.startedAt).getTime()));
        const event: any = await AttendanceEvent.create({
            _id: endEventIdOf(running.startEventId),
            companyId: attendance.companyId, employeeId: attendance.employeeId, attendanceId: attendance._id,
            type: AttendanceEventType.BREAK_END, timestamp: endedAt, source,
            metadata: { startEventId: String(running.startEventId), breakType: running.type, closedBy, ...extra },
        }).catch((err) => {
            if (err?.code === 11000) return null;
            throw err;
        });
        await Attendance.updateOne({ _id: attendance._id, 'activeBreak.startEventId': running.startEventId }, { $set: { activeBreak: null } });
        if (!event) return false;
        if (closedBy !== 'ADMIN') this.reportOverrun(attendance, running, endedAt, String(event._id));
        return true;
    }

    private static reportOverrun(attendance: any, running: IActiveBreak, endedAt: Date, eventId: string) {
        const minutes = toMinutes(endedAt.getTime() - new Date(running.startedAt).getTime());
        const limit = running.limitMinutes;
        if (limit === null || limit === undefined || minutes <= limit) return;
        EscalationEngine.getInstance().publishEvent({
            companyId: String(attendance.companyId),
            employeeId: String(attendance.employeeId),
            category: EscalationCategory.BREAK_TIME_EXCEEDED,
            sourceModule: EscalationSourceModule.ATTENDANCE,
            sourceRecordId: eventId,
            eventTimestamp: endedAt,
            expectedValue: `Max ${limit}m break`,
            actualValue: `${minutes}m break`,
            violationDuration: minutes - limit,
            metadata: { attendanceId: String(attendance._id), breakDurationMinutes: minutes, breakType: running.type },
            idempotencyKey: `break_exceeded_${eventId}`,
        }).catch(() => {});
    }

    // ── Corrections by an admin ──────────────────────────────────────────────

    /**
     * Changes the times or kind of one break. The earlier values stay on the event and in the audit
     * log, and the day's worked minutes are recalculated when it is already checked out.
     */
    static async adjust(
        companyId: string, actorId: string, breakId: string,
        dto: { startedAt?: string; endedAt?: string; type?: BreakType; paid?: boolean; reason: string }
    ) {
        const event: any = await AttendanceEvent.findOne({ _id: oid(breakId), companyId: oid(companyId), type: AttendanceEventType.BREAK_START });
        const attendance: any = event && (await Attendance.findOne({ _id: event.attendanceId, companyId: oid(companyId) }));
        if (!event || !attendance) throw AppError.notFound('Break not found.');
        if (String(attendance.employeeId) === String(actorId)) throw AppError.forbidden('Ask another admin to correct your own break.');
        await this.assertNotLocked(companyId, String(attendance.employeeId), attendance.date);

        const all = (await this.breaksOf([attendance._id])).get(String(attendance._id)) || [];
        const target = all.find((b) => b.startEventId === breakId);
        if (!target) throw AppError.notFound('Break not found.');

        const now = new Date();
        const start = dto.startedAt ? new Date(dto.startedAt) : target.startedAt;
        const end = dto.endedAt ? new Date(dto.endedAt) : target.endedAt;
        const checkIn: Date = attendance.actual.firstCheckIn;
        const latest: Date = attendance.actual.lastCheckOut || now;
        if (end && end < start) throw AppError.badRequest('The break must end after it starts.');
        if ((checkIn && start < checkIn) || (end || start) > latest) {
            throw AppError.badRequest('The break must be between check-in and check-out.');
        }
        const overlaps = all.some((b) => b !== target && start < (b.endedAt ?? latest) && (end ?? latest) > b.startedAt);
        if (overlaps) throw AppError.conflict('These times overlap another break on the same day.');

        const before = { startedAt: target.startedAt, endedAt: target.endedAt, type: target.type, paid: target.paid };
        const after = { startedAt: start, endedAt: end, type: dto.type ?? target.type, paid: dto.paid ?? target.paid };
        if (JSON.stringify(before) === JSON.stringify(after)) throw AppError.badRequest('Nothing was changed.');

        // End it first: if its owner resumed work meanwhile, their own end time stands and nothing is overwritten.
        if (!target.endedAt && end) {
            const running = await this.openBreak(attendance);
            const closed = running && String(running.startEventId) === breakId && (await this.close(attendance, running, end, 'ADMIN', 'ADMIN', { closedByUserId: actorId }));
            if (!closed) throw AppError.conflict('This break has just ended. Refresh and try again.');
        } else if (target.endEventId && dto.endedAt) {
            await AttendanceEvent.updateOne({ _id: oid(target.endEventId) }, { $set: { timestamp: end } });
        }
        await AttendanceEvent.updateOne({ _id: event._id }, {
            $set: { timestamp: start, 'metadata.breakType': after.type, 'metadata.paid': after.paid },
            $push: { 'metadata.adjustments': { at: now, by: actorId, reason: dto.reason.trim(), before } },
        });
        if (!end) {
            await Attendance.updateOne({ _id: attendance._id, 'activeBreak.startEventId': event._id }, { $set: { 'activeBreak.startedAt': start, 'activeBreak.type': after.type } });
        }
        await this.recalculate(companyId, String(attendance._id));

        AuditLogService.log({
            action: AuditAction.BREAK_ADJUSTED, actorId, targetUserId: String(attendance.employeeId), companyId,
            description: `Corrected a break on ${attendance.date}. Reason: ${dto.reason.trim()}`,
            metadata: { breakId, attendanceId: String(attendance._id), date: attendance.date, before, after },
        });
        LiveSignal.employeeChanged(companyId, String(attendance.employeeId));
        return { id: breakId, date: attendance.date, ...after };
    }

    private static async assertNotLocked(companyId: string, userId: string, date: string) {
        const locked = await TimesheetApproval.exists({
            companyId: oid(companyId), userId: oid(userId), status: TimesheetApprovalStatus.LOCKED,
            periodStart: { $lte: new Date(`${date}T23:59:59.999Z`) }, periodEnd: { $gte: new Date(`${date}T00:00:00.000Z`) },
        });
        if (locked) throw AppError.conflict('This day is in a locked timesheet and can no longer be changed.');
    }

    /** Worked minutes (and present / half day) of a checked-out day after its breaks changed. */
    private static async recalculate(companyId: string, attendanceId: string) {
        const attendance: any = await Attendance.findById(attendanceId);
        const { firstCheckIn, lastCheckOut } = attendance?.actual || {};
        if (!firstCheckIn || !lastCheckOut) return;
        const workedMinutes = AttendanceCalculationService.calculateWorkedMinutes(
            firstCheckIn, lastCheckOut, await this.minutesBetween(attendance._id, firstCheckIn, lastCheckOut)
        );
        attendance.actual.workedMinutes = workedMinutes;
        // A status an admin chose in an attendance correction is theirs to change.
        if (attendance.source !== 'ADJUSTMENT' && [AttendanceStatus.PRESENT, AttendanceStatus.HALF_DAY].includes(attendance.status)) {
            const employeeId = String(attendance.employeeId);
            const shift = await AttendanceCalculationService.resolveShiftSchedule(companyId, employeeId, firstCheckIn, await TimezoneUtils.getCompanyTimezone(companyId));
            const [day, leave] = await Promise.all([
                AttendanceCalculationService.resolveDayContext(companyId, employeeId, attendance.date, shift.shift),
                AttendanceCalculationService.resolveLeave(companyId, employeeId, attendance.date),
            ]);
            attendance.status = AttendanceCalculationService.calculateAttendanceStatus({
                hasCheckIn: true, hasCheckOut: true, workedMinutes,
                scheduledWorkingMinutes: shift.scheduledWorkingMinutes,
                halfDayThresholdMinutes: (shift.shift as any)?.halfDayThresholdMinutes || 240,
                leave, holiday: day.holiday, isWeekOff: day.isWeekOff, isShiftConcluded: true,
            });
        }
        await attendance.save();
    }
}

export default BreakService;
