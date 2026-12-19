import { Types } from 'mongoose';
import { Holiday } from './holiday.model';
import { HolidayCalendar } from './holiday-calendar.model';
import { OptionalHolidaySelection } from './optional-holiday-selection.model';
import { CreateHolidayDto, HolidayType } from './attendance.types';
import { HolidayResolver } from './holiday-resolver';
import { TimezoneUtils } from './utils/timezone.utils';
import { AppError } from '../../utils/AppError';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { NotificationEventBus } from '../notifications/notification.event-bus';

/**
 * Company holidays and the yearly holiday list.
 *
 *  - A holiday is a DRAFT (planning) or PUBLISHED (in effect). Publishing a year's drafts announces them once.
 *  - A year can be locked (e.g. after payroll): nothing dated in that year can be added, changed or removed
 *    until it is unlocked.
 *  - Several holidays may share a date when their scopes differ; the same name twice on one date is refused.
 *  - OPTIONAL holidays are picked by employees, up to the year's quota, before the date.
 */

const toObjectIds = (list?: string[]) =>
    Array.from(new Set((list || []).filter((id) => Types.ObjectId.isValid(id)))).map((id) => new Types.ObjectId(id));

const yearOf = (date: string) => Number(date.slice(0, 4));

export class HolidayService {
    // ─── Year settings ────────────────────────────────────────────────────────

    static async getCalendar(companyId: string, year: number) {
        const companyObjId = new Types.ObjectId(companyId);
        const [calendar, counts] = await Promise.all([
            HolidayCalendar.findOne({ companyId: companyObjId, year }).lean(),
            Holiday.aggregate([
                { $match: { companyId: companyObjId, date: { $regex: `^${year}-` } } },
                { $group: { _id: { $ifNull: ['$status', 'PUBLISHED'] }, n: { $sum: 1 } } },
            ]),
        ]);
        const byStatus = Object.fromEntries(counts.map((c: any) => [c._id, c.n]));
        return {
            year,
            optionalQuota: calendar?.optionalQuota ?? 2,
            isLocked: !!calendar?.isLocked,
            lockedAt: calendar?.lockedAt ?? null,
            lockedBy: calendar?.lockedBy ?? null,
            publishedAt: calendar?.publishedAt ?? null,
            draftCount: byStatus.DRAFT || 0,
            publishedCount: byStatus.PUBLISHED || 0,
        };
    }

    static async updateCalendar(companyId: string, year: number, dto: { optionalQuota?: number }) {
        if (dto.optionalQuota !== undefined) {
            await HolidayCalendar.updateOne(
                { companyId: new Types.ObjectId(companyId), year },
                { $set: { optionalQuota: dto.optionalQuota }, $setOnInsert: { companyId: new Types.ObjectId(companyId), year } },
                { upsert: true }
            );
        }
        return this.getCalendar(companyId, year);
    }

    private static async assertYearOpen(companyId: string, ...dates: Array<string | undefined>) {
        const years = Array.from(new Set(dates.filter((d): d is string => !!d).map(yearOf)));
        if (!years.length) return;
        const locked = await HolidayCalendar.findOne({
            companyId: new Types.ObjectId(companyId),
            year: { $in: years },
            isLocked: true,
        }).lean();
        if (locked) {
            throw AppError.badRequest(`The ${locked.year} holiday list is locked. Unlock it before making changes.`);
        }
    }

    static async setLocked(companyId: string, year: number, actorId: string, locked: boolean) {
        await HolidayCalendar.updateOne(
            { companyId: new Types.ObjectId(companyId), year },
            {
                $set: {
                    isLocked: locked,
                    lockedAt: locked ? new Date() : null,
                    lockedBy: locked ? new Types.ObjectId(actorId) : null,
                },
                $setOnInsert: { companyId: new Types.ObjectId(companyId), year },
            },
            { upsert: true }
        );
        AuditLogService.log({
            action: locked ? AuditAction.HOLIDAY_YEAR_LOCKED : AuditAction.HOLIDAY_YEAR_UNLOCKED,
            actorId,
            companyId,
            metadata: { year },
            description: `${locked ? 'Locked' : 'Unlocked'} the ${year} holiday list`,
        });
        return this.getCalendar(companyId, year);
    }

    /** Publish every draft dated in `year` and announce them in one notification. */
    static async publishYear(companyId: string, year: number, actorId: string) {
        await this.assertYearOpen(companyId, `${year}-01-01`);
        const companyObjId = new Types.ObjectId(companyId);
        const drafts = await Holiday.find({ companyId: companyObjId, status: 'DRAFT', date: { $regex: `^${year}-` } })
            .select('name date')
            .lean();
        if (!drafts.length) throw AppError.badRequest(`There are no draft holidays in ${year} to publish.`);

        const now = new Date();
        await Holiday.updateMany(
            { _id: { $in: drafts.map((d) => d._id) } },
            { $set: { status: 'PUBLISHED', publishedAt: now, updatedBy: new Types.ObjectId(actorId) } }
        );
        await HolidayCalendar.updateOne(
            { companyId: companyObjId, year },
            { $set: { publishedAt: now, publishedBy: new Types.ObjectId(actorId) }, $setOnInsert: { companyId: companyObjId, year } },
            { upsert: true }
        );

        AuditLogService.log({
            action: AuditAction.HOLIDAYS_PUBLISHED,
            actorId,
            companyId,
            metadata: { year, count: drafts.length },
            description: `Published ${drafts.length} holiday${drafts.length === 1 ? '' : 's'} for ${year}`,
        });
        NotificationEventBus.getInstance().publish({
            type: 'HOLIDAY_ANNOUNCEMENT',
            companyId,
            actorId,
            entityId: String(drafts[0]._id),
            entityType: 'HOLIDAY',
            metadata: { holidayName: `${drafts.length} holidays for ${year}`, date: drafts[0].date, count: drafts.length },
        });

        return { published: drafts.length, calendar: await this.getCalendar(companyId, year) };
    }

    /**
     * Copy one year's holidays into another as drafts (same month and day). Repeating holidays are skipped
     * because they already occur every year; festivals usually move, so the copies are drafts to review.
     */
    static async copyYear(companyId: string, fromYear: number, toYear: number, actorId: string) {
        if (fromYear === toYear) throw AppError.badRequest('Pick two different years.');
        await this.assertYearOpen(companyId, `${toYear}-01-01`);
        const companyObjId = new Types.ObjectId(companyId);
        const [source, existing] = await Promise.all([
            Holiday.find({ companyId: companyObjId, isRecurring: { $ne: true }, date: { $regex: `^${fromYear}-` } }).lean(),
            Holiday.find({ companyId: companyObjId, date: { $regex: `^${toYear}-` } }).select('name date').lean(),
        ]);
        const taken = new Set(existing.map((h) => `${h.date}|${h.name.toLowerCase()}`));
        const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

        const docs = source
            .map((h: any) => {
                const monthDay = h.date.slice(5);
                if (monthDay === '02-29' && !isLeap(toYear)) return null;
                const date = `${toYear}-${monthDay}`;
                if (taken.has(`${date}|${h.name.toLowerCase()}`)) return null;
                return {
                    companyId: companyObjId,
                    name: h.name,
                    date,
                    description: h.description || '',
                    isRecurring: false,
                    type: h.type || 'PUBLIC',
                    isHalfDay: !!h.isHalfDay,
                    halfDayPeriod: h.halfDayPeriod || null,
                    scope: h.scope || { shiftIds: [], teamIds: [], designationIds: [] },
                    status: 'DRAFT',
                    createdBy: new Types.ObjectId(actorId),
                };
            })
            .filter(Boolean);

        if (docs.length) await Holiday.insertMany(docs);
        AuditLogService.log({
            action: AuditAction.HOLIDAYS_COPIED,
            actorId,
            companyId,
            metadata: { fromYear, toYear, copied: docs.length, skipped: source.length - docs.length },
            description: `Copied ${docs.length} holidays from ${fromYear} to ${toYear} as drafts`,
        });
        return { copied: docs.length, skipped: source.length - docs.length };
    }

    // ─── Holidays ─────────────────────────────────────────────────────────────

    private static normalise(dto: Partial<CreateHolidayDto>) {
        const out: Record<string, any> = {};
        if (dto.name !== undefined) out.name = dto.name.trim();
        if (dto.date !== undefined) out.date = dto.date;
        if (dto.description !== undefined) out.description = (dto.description || '').trim();
        if (dto.isRecurring !== undefined) out.isRecurring = !!dto.isRecurring;
        if (dto.type !== undefined) out.type = dto.type;
        if (dto.isHalfDay !== undefined) out.isHalfDay = !!dto.isHalfDay;
        if (dto.halfDayPeriod !== undefined) out.halfDayPeriod = dto.halfDayPeriod || null;
        if (dto.scope !== undefined) {
            out.scope = {
                shiftIds: toObjectIds(dto.scope?.shiftIds),
                teamIds: toObjectIds(dto.scope?.teamIds),
                designationIds: toObjectIds(dto.scope?.designationIds),
            };
        }
        if (dto.status !== undefined) out.status = dto.status;
        return out;
    }

    private static checkRules(h: { type?: HolidayType; isHalfDay?: boolean; halfDayPeriod?: string | null }) {
        if (h.type === 'WORKING_DAY' && h.isHalfDay) throw AppError.badRequest('A working day cannot be a half day.');
        if (h.isHalfDay && !h.halfDayPeriod) throw AppError.badRequest('Pick which half of the day is off.');
    }

    private static async assertNoDuplicate(companyId: string, date: string, name: string, excludeId?: Types.ObjectId) {
        const filter: Record<string, any> = {
            companyId: new Types.ObjectId(companyId),
            date,
            name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
        };
        if (excludeId) filter._id = { $ne: excludeId };
        const existing = await Holiday.findOne(filter).select('name').lean();
        if (existing) throw AppError.conflict(`"${existing.name}" is already on ${date}.`);
    }

    static async createHoliday(companyId: string, actorId: string, dto: CreateHolidayDto) {
        const data = this.normalise(dto);
        data.isHalfDay = data.type === 'WORKING_DAY' ? false : !!data.isHalfDay;
        if (!data.isHalfDay) data.halfDayPeriod = null;
        this.checkRules(data);
        await this.assertYearOpen(companyId, data.date);
        await this.assertNoDuplicate(companyId, data.date, data.name);

        const status = data.status || 'PUBLISHED';
        const holiday = await Holiday.create({
            companyId: new Types.ObjectId(companyId),
            description: '',
            isRecurring: false,
            type: 'PUBLIC',
            scope: { shiftIds: [], teamIds: [], designationIds: [] },
            ...data,
            status,
            publishedAt: status === 'PUBLISHED' ? new Date() : null,
            createdBy: new Types.ObjectId(actorId),
        });

        AuditLogService.log({
            action: AuditAction.HOLIDAY_CREATED,
            actorId,
            companyId,
            metadata: {
                holidayId: holiday._id.toString(),
                name: holiday.name,
                date: holiday.date,
                type: holiday.type,
                status: holiday.status,
                isRecurring: holiday.isRecurring,
            },
            description: `Created ${holiday.status === 'DRAFT' ? 'draft ' : ''}holiday "${holiday.name}" on ${holiday.date}`,
        });

        // Only published days off are announced (drafts are announced when the year is published)
        if (holiday.status === 'PUBLISHED' && holiday.type !== 'WORKING_DAY') {
            NotificationEventBus.getInstance().publish({
                type: 'HOLIDAY_ANNOUNCEMENT',
                companyId,
                actorId,
                entityId: holiday._id.toString(),
                entityType: 'HOLIDAY',
                metadata: { holidayName: holiday.name, date: holiday.date },
            });
        }

        return holiday;
    }

    /** List holidays. Admins see drafts; everyone else sees published holidays only. */
    static async getHolidays(
        companyId: string,
        query: { year?: string | number; startDate?: string; endDate?: string; status?: string },
        opts: { includeDrafts?: boolean } = {}
    ) {
        const filter: Record<string, any> = { companyId: new Types.ObjectId(companyId) };

        if (query.year && /^\d{4}$/.test(String(query.year))) {
            filter.date = { $regex: `^${query.year}-` };
        } else if (query.startDate && query.endDate) {
            filter.date = { $gte: String(query.startDate), $lte: String(query.endDate) };
        }
        if (!opts.includeDrafts) filter.status = { $ne: 'DRAFT' };
        else if (query.status === 'DRAFT' || query.status === 'PUBLISHED') filter.status = query.status;

        return Holiday.find(filter)
            .sort({ date: 1, name: 1 })
            .populate('createdBy', 'name email')
            .populate('scope.shiftIds', 'name code')
            .populate('scope.teamIds', 'name')
            .populate('scope.designationIds', 'name')
            .lean();
    }

    static async updateHoliday(companyId: string, holidayId: string, actorId: string, dto: Partial<CreateHolidayDto>) {
        if (!Types.ObjectId.isValid(holidayId)) throw AppError.badRequest('Invalid holiday id.');
        const holiday = await Holiday.findOne({ _id: new Types.ObjectId(holidayId), companyId: new Types.ObjectId(companyId) });
        if (!holiday) throw AppError.notFound('Holiday not found.');

        const data = this.normalise(dto);
        await this.assertYearOpen(companyId, holiday.date, data.date);
        const nextDate: string = data.date ?? holiday.date;
        const nextName: string = data.name ?? holiday.name;
        if (nextDate !== holiday.date || nextName.toLowerCase() !== holiday.name.toLowerCase()) {
            await this.assertNoDuplicate(companyId, nextDate, nextName, holiday._id);
        }

        const wasDraft = holiday.status === 'DRAFT';
        Object.assign(holiday, data);
        if (holiday.type === 'WORKING_DAY') holiday.isHalfDay = false;
        if (!holiday.isHalfDay) holiday.halfDayPeriod = null;
        this.checkRules(holiday);
        if (wasDraft && holiday.status === 'PUBLISHED') holiday.publishedAt = new Date();
        holiday.updatedBy = new Types.ObjectId(actorId);
        await holiday.save();

        // Picks of an optional holiday that is no longer optional (or moved) no longer make sense
        if (holiday.type !== 'OPTIONAL') {
            await OptionalHolidaySelection.deleteMany({ companyId: holiday.companyId, holidayId: holiday._id });
        } else if (data.date && !holiday.isRecurring) {
            await OptionalHolidaySelection.deleteMany({ companyId: holiday.companyId, holidayId: holiday._id, date: { $ne: holiday.date } });
        }

        AuditLogService.log({
            action: AuditAction.HOLIDAY_UPDATED,
            actorId,
            companyId,
            metadata: { holidayId: holiday._id.toString(), name: holiday.name, date: holiday.date, status: holiday.status },
            description: `Updated holiday "${holiday.name}"`,
        });

        return holiday;
    }

    static async deleteHoliday(companyId: string, holidayId: string, actorId: string) {
        if (!Types.ObjectId.isValid(holidayId)) throw AppError.badRequest('Invalid holiday id.');
        const existing = await Holiday.findOne({ _id: new Types.ObjectId(holidayId), companyId: new Types.ObjectId(companyId) })
            .select('date')
            .lean();
        if (!existing) throw AppError.notFound('Holiday not found.');
        await this.assertYearOpen(companyId, existing.date);

        const holiday = await Holiday.findOneAndDelete({ _id: existing._id, companyId: new Types.ObjectId(companyId) });
        if (!holiday) throw AppError.notFound('Holiday not found.');
        await OptionalHolidaySelection.deleteMany({ companyId: holiday.companyId, holidayId: holiday._id });

        AuditLogService.log({
            action: AuditAction.HOLIDAY_DELETED,
            actorId,
            companyId,
            metadata: { holidayId: holiday._id.toString(), name: holiday.name, date: holiday.date },
            description: `Deleted holiday "${holiday.name}"`,
        });

        return { success: true, message: 'Holiday deleted successfully.' };
    }

    // ─── Employee view & optional holidays ───────────────────────────────────

    /** This person's holidays for a year: what applies to them, plus the optional ones they can pick. */
    static async getMyHolidays(companyId: string, employeeId: string, year: number) {
        const start = `${year}-01-01`;
        const end = `${year}-12-31`;
        const [list, ctx, calendar] = await Promise.all([
            HolidayResolver.loadRange(companyId, start, end),
            HolidayResolver.employeeContext(companyId, employeeId),
            this.getCalendar(companyId, year),
        ]);
        const today = TimezoneUtils.formatDateInTimezone(new Date(), await TimezoneUtils.getCompanyTimezone(companyId));

        const holidays: any[] = [];
        let pickedCount = 0;
        for (const h of list) {
            const base = {
                _id: h._id,
                name: h.name,
                date: h.date,
                type: h.type || 'PUBLIC',
                isHalfDay: !!h.isHalfDay,
                halfDayPeriod: h.halfDayPeriod || null,
                isRecurring: !!h.isRecurring,
            };
            if (h.type === 'OPTIONAL') {
                // Is it offered to this person at all (scope), ignoring whether they picked it?
                const offered = HolidayResolver.appliesTo(h, { ...ctx, optionalPicks: new Set([`${h._id}|${h.date}`]) });
                if (!offered) continue;
                const picked = ctx.optionalPicks.has(`${h._id}|${h.date}`);
                if (picked) pickedCount++;
                holidays.push({ ...base, isPicked: picked, canChange: h.date > today && !calendar.isLocked });
            } else if (HolidayResolver.appliesTo(h, ctx)) {
                holidays.push(base);
            }
        }
        return { year, optionalQuota: calendar.optionalQuota, optionalPicked: pickedCount, isLocked: calendar.isLocked, holidays };
    }

    static async setOptionalPick(companyId: string, employeeId: string, holidayId: string, date: string, picked: boolean) {
        if (!Types.ObjectId.isValid(holidayId)) throw AppError.badRequest('Invalid holiday id.');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw AppError.badRequest('Invalid date.');
        const year = yearOf(date);

        const [occurrence] = (await HolidayResolver.loadRange(companyId, date, date)).filter((h) => String(h._id) === holidayId);
        if (!occurrence || occurrence.type !== 'OPTIONAL') throw AppError.notFound('Optional holiday not found on that date.');

        const ctx = await HolidayResolver.employeeContext(companyId, employeeId);
        if (!HolidayResolver.appliesTo(occurrence, { ...ctx, optionalPicks: new Set([`${holidayId}|${date}`]) })) {
            throw AppError.forbidden('This optional holiday is not offered to you.');
        }

        const today = TimezoneUtils.formatDateInTimezone(new Date(), await TimezoneUtils.getCompanyTimezone(companyId));
        if (date <= today) throw AppError.badRequest('Optional holidays can only be changed before the day.');
        const calendar = await this.getCalendar(companyId, year);
        if (calendar.isLocked) throw AppError.badRequest(`The ${year} holiday list is locked.`);

        const key = {
            companyId: new Types.ObjectId(companyId),
            employeeId: new Types.ObjectId(employeeId),
            holidayId: new Types.ObjectId(holidayId),
            date,
        };
        if (!picked) {
            await OptionalHolidaySelection.deleteOne(key);
        } else if (!(await OptionalHolidaySelection.exists(key))) {
            const used = await OptionalHolidaySelection.countDocuments({ companyId: key.companyId, employeeId: key.employeeId, year });
            if (used >= calendar.optionalQuota) {
                throw AppError.badRequest(
                    `You can pick ${calendar.optionalQuota} optional holiday${calendar.optionalQuota === 1 ? '' : 's'} in ${year}, and you have already picked ${used}.`
                );
            }
            await OptionalHolidaySelection.create({ ...key, year });
        }
        return this.getMyHolidays(companyId, employeeId, year);
    }

    /** Admin: how many people picked each optional holiday in a year. */
    static async optionalPickCounts(companyId: string, year: number) {
        const rows = await OptionalHolidaySelection.aggregate([
            { $match: { companyId: new Types.ObjectId(companyId), year } },
            { $group: { _id: { holidayId: '$holidayId', date: '$date' }, count: { $sum: 1 } } },
        ]);
        return rows.map((r: any) => ({ holidayId: r._id.holidayId, date: r._id.date, count: r.count }));
    }
}
