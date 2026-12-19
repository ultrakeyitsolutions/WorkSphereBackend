import { Types } from 'mongoose';
import { CompOffCredit, CompOffStatus } from './comp-off.model';
import CompanySettings, { DEFAULT_ATTENDANCE_POLICIES } from '../companyadmin/settings/company-settings.model';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { TimezoneUtils } from './utils/timezone.utils';

/**
 * Comp-off: working on a day that was off for you (a full-day holiday or a week-off) earns time off later.
 *
 *  - Earned on check-out: 1 day if the worked minutes reach the shift's full-day threshold, 0.5 if they
 *    reach the half-day threshold, nothing below that. Re-checking out the same day updates a pending credit.
 *  - An admin approves or rejects it. Approved credit is spent by a COMPENSATORY leave request
 *    (oldest expiry first) and given back if that leave is cancelled.
 *  - Approved, unspent credit expires `compOffExpiryDays` after the day worked (0 = never).
 */

const round = (n: number) => Math.round(n * 100) / 100;

export class CompOffService {
    /** What kind of day off the person worked (null = a normal working day). Half-day holidays are half working days. */
    static offDayKind(
        holiday: { name?: string; isHalfDay?: boolean } | null | undefined,
        isWeekOff: boolean
    ): { kind: 'HOLIDAY' | 'WEEK_OFF' | null; holidayName: string | null } {
        if (holiday && !holiday.isHalfDay) return { kind: 'HOLIDAY', holidayName: holiday.name || null };
        if (isWeekOff) return { kind: 'WEEK_OFF', holidayName: null };
        return { kind: null, holidayName: null };
    }

    static async policy(companyId: string): Promise<{ enabled: boolean; expiryDays: number }> {
        const settings: any = await CompanySettings.findOne({ companyId: new Types.ObjectId(companyId) })
            .select('attendancePolicies')
            .lean();
        const p = settings?.attendancePolicies || {};
        return {
            enabled: p.compOffEnabled ?? DEFAULT_ATTENDANCE_POLICIES.compOffEnabled,
            expiryDays: p.compOffExpiryDays ?? DEFAULT_ATTENDANCE_POLICIES.compOffExpiryDays,
        };
    }

    /** Pure: comp-off days for minutes worked on a day off. */
    static daysFor(workedMinutes: number, shift?: { halfDayThresholdMinutes?: number; fullDayThresholdMinutes?: number } | null): number {
        const half = shift?.halfDayThresholdMinutes ?? 240;
        const full = shift?.fullDayThresholdMinutes ?? 480;
        if (workedMinutes >= full) return 1;
        if (workedMinutes >= half) return 0.5;
        return 0;
    }

    /** Create or refresh the pending credit for a finished attendance day. Never touches decided credits. */
    static async recordFromAttendance(companyId: string, attendance: any, shift: any) {
        const kind = attendance?.offDayWork?.kind;
        if (!kind) return null;
        const policy = await this.policy(companyId);
        if (!policy.enabled) return null;

        const workedMinutes = Math.max(0, attendance.actual?.workedMinutes || 0);
        const days = this.daysFor(workedMinutes, shift);
        const filter = {
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(String(attendance.employeeId)),
            workDate: attendance.date,
        };
        const existing = await CompOffCredit.findOne(filter);

        if (existing) {
            if (existing.status !== 'PENDING') return existing; // approved / rejected / spent: leave it alone
            if (days === 0) {
                await existing.deleteOne();
                return null;
            }
            existing.days = days;
            existing.workedMinutes = workedMinutes;
            existing.source = kind;
            existing.holidayName = attendance.offDayWork?.holidayName || null;
            await existing.save();
            return existing;
        }
        if (days === 0) return null;

        return CompOffCredit.create({
            ...filter,
            attendanceId: attendance._id,
            source: kind,
            holidayName: attendance.offDayWork?.holidayName || null,
            workedMinutes,
            days,
            status: 'PENDING',
            expiresOn: policy.expiryDays > 0 ? TimezoneUtils.addDaysToDateString(attendance.date, policy.expiryDays) : null,
        });
    }

    /** Approved credit past its expiry date becomes EXPIRED (run before any balance read). */
    static async expireLapsed(companyId: string, employeeId?: string) {
        const today = TimezoneUtils.formatDateInTimezone(new Date(), await TimezoneUtils.getCompanyTimezone(companyId));
        const filter: Record<string, any> = {
            companyId: new Types.ObjectId(companyId),
            status: 'APPROVED',
            expiresOn: { $ne: null, $lt: today },
        };
        if (employeeId) filter.employeeId = new Types.ObjectId(employeeId);
        await CompOffCredit.updateMany(filter, { $set: { status: 'EXPIRED' } });
    }

    static async list(
        companyId: string,
        query: { status?: string; employeeId?: string; page?: number | string; limit?: number | string }
    ) {
        await this.expireLapsed(companyId);
        const page = Math.max(1, Number(query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
        const filter: Record<string, any> = { companyId: new Types.ObjectId(companyId) };
        if (query.status && ['PENDING', 'APPROVED', 'REJECTED', 'USED', 'EXPIRED'].includes(query.status)) filter.status = query.status;
        if (query.employeeId && Types.ObjectId.isValid(query.employeeId)) filter.employeeId = new Types.ObjectId(query.employeeId);

        const [items, total, pendingCount] = await Promise.all([
            CompOffCredit.find(filter)
                .sort({ status: 1, workDate: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .populate('employeeId', 'name email avatar')
                .populate('reviewedBy', 'name email')
                .lean(),
            CompOffCredit.countDocuments(filter),
            CompOffCredit.countDocuments({ companyId: new Types.ObjectId(companyId), status: 'PENDING' }),
        ]);
        return { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }, pendingCount };
    }

    static async review(companyId: string, creditId: string, actorId: string, approve: boolean, note?: string) {
        if (!Types.ObjectId.isValid(creditId)) throw AppError.badRequest('Invalid comp-off id.');
        const credit = await CompOffCredit.findOne({ _id: new Types.ObjectId(creditId), companyId: new Types.ObjectId(companyId) });
        if (!credit) throw AppError.notFound('Comp-off not found.');
        if (credit.status !== 'PENDING') throw AppError.badRequest(`This comp-off is already ${credit.status.toLowerCase()}.`);

        credit.status = approve ? 'APPROVED' : 'REJECTED';
        credit.reviewedBy = new Types.ObjectId(actorId);
        credit.reviewedAt = new Date();
        credit.reviewNote = note?.trim().slice(0, 500) || null;
        await credit.save();

        AuditLogService.log({
            action: approve ? AuditAction.COMP_OFF_APPROVED : AuditAction.COMP_OFF_REJECTED,
            actorId,
            companyId,
            metadata: { creditId, employeeId: credit.employeeId.toString(), workDate: credit.workDate, days: credit.days },
            description: `${approve ? 'Approved' : 'Rejected'} ${credit.days} day comp-off for work on ${credit.workDate}`,
        });
        return credit;
    }

    /** Credits plus the spendable balance for one person. */
    static async forEmployee(companyId: string, employeeId: string) {
        await this.expireLapsed(companyId, employeeId);
        const credits = await CompOffCredit.find({
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(employeeId),
        })
            .sort({ workDate: -1 })
            .lean();
        const available = round(
            credits.filter((c) => c.status === 'APPROVED').reduce((sum, c) => sum + Math.max(0, c.days - (c.usedDays || 0)), 0)
        );
        const pending = round(credits.filter((c) => c.status === 'PENDING').reduce((sum, c) => sum + c.days, 0));
        return { available, pending, credits };
    }

    static async ensureAvailable(companyId: string, employeeId: string, days: number) {
        const { available } = await this.forEmployee(companyId, employeeId);
        if (available + 1e-9 < days) {
            throw AppError.badRequest(
                available > 0
                    ? `You have ${available} comp-off day${available === 1 ? '' : 's'} available, but this leave needs ${days}.`
                    : 'You have no approved comp-off to use. Comp-off is earned by working on a holiday or week-off.'
            );
        }
    }

    /** Spend approved credit for an approved COMPENSATORY leave (oldest expiry first). */
    static async consumeForLeave(companyId: string, employeeId: string, leaveId: string, days: number) {
        await this.ensureAvailable(companyId, employeeId, days);
        const credits = await CompOffCredit.find({
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(employeeId),
            status: 'APPROVED',
        });
        credits.sort((a, b) => (a.expiresOn || '9999').localeCompare(b.expiresOn || '9999') || a.workDate.localeCompare(b.workDate));

        let remaining = days;
        for (const c of credits) {
            if (remaining <= 1e-9) break;
            const free = round(c.days - (c.usedDays || 0));
            if (free <= 0) continue;
            const take = Math.min(free, remaining);
            c.usedDays = round((c.usedDays || 0) + take);
            c.usage.push({ leaveId: new Types.ObjectId(leaveId), days: take });
            if (c.usedDays >= c.days - 1e-9) c.status = 'USED';
            await c.save();
            remaining = round(remaining - take);
        }
    }

    /** Give back credit spent by a leave that was cancelled after approval. */
    static async releaseForLeave(companyId: string, leaveId: string) {
        const today = TimezoneUtils.formatDateInTimezone(new Date(), await TimezoneUtils.getCompanyTimezone(companyId));
        const credits = await CompOffCredit.find({
            companyId: new Types.ObjectId(companyId),
            'usage.leaveId': new Types.ObjectId(leaveId),
        });
        for (const c of credits) {
            const given = c.usage.filter((u) => String(u.leaveId) === String(leaveId)).reduce((s, u) => s + u.days, 0);
            c.usage = c.usage.filter((u) => String(u.leaveId) !== String(leaveId)) as any;
            c.usedDays = round(Math.max(0, (c.usedDays || 0) - given));
            const status: CompOffStatus = c.expiresOn && c.expiresOn < today ? 'EXPIRED' : 'APPROVED';
            if (c.usedDays < c.days - 1e-9) c.status = status;
            await c.save();
        }
    }
}
