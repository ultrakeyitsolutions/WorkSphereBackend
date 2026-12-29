/** Break history and working hours versus break hours, for whoever may see those people. Read-only. */
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';
import { WorkforceScope } from '../../access-control/workforce-scope.service';
import { WorkforceCalendarService, WorkforcePeopleFilters } from '../../calendar/workforce-calendar.service';
import { Attendance } from '../attendance.model';
import { TimezoneUtils } from '../utils/timezone.utils';
import { BreakType, isOverLimit, PairedBreak, toMinutes } from './break.rules';
import { BreakService } from './break.service';

const MAX_RANGE_DAYS = 93;

export interface BreakQuery extends WorkforcePeopleFilters {
    startDate: string;
    endDate: string;
    types?: BreakType[];
    page?: number;
    limit?: number;
}

const sum = <T>(list: T[], of: (item: T) => number) => list.reduce((total, item) => total + of(item), 0);

export class BreakReportService {
    /** Every attended day of the matching people, with its breaks. */
    private static async loadDays(companyId: string, scope: WorkforceScope, q: BreakQuery) {
        if (q.endDate < q.startDate) throw AppError.badRequest('The end date must be on or after the start date.');
        if (TimezoneUtils.getDateRangeArray(q.startDate, q.endDate).length > MAX_RANGE_DAYS) throw AppError.badRequest('Choose at most 3 months at a time.');

        const now = new Date();
        const [people, policy, timezone] = await Promise.all([
            WorkforceCalendarService.listPeople(companyId, scope, q), BreakService.getPolicy(companyId), TimezoneUtils.getCompanyTimezone(companyId),
        ]);
        const records: any[] = await Attendance.find({
            companyId: new Types.ObjectId(companyId),
            employeeId: { $in: people.map((p) => new Types.ObjectId(p.id)) },
            date: { $gte: q.startDate, $lte: q.endDate },
            'actual.firstCheckIn': { $ne: null },
        }).select('employeeId date actual').lean();
        const breaks = await BreakService.breaksOf(records.map((r) => r._id));
        const personById = new Map(people.map((p) => [p.id, { id: p.id, name: p.name, avatar: p.avatar, department: p.department }]));

        const days = records.map((r) => {
            const checkIn = new Date(r.actual.firstCheckIn);
            const checkOut: Date | null = r.actual.lastCheckOut ? new Date(r.actual.lastCheckOut) : null;
            // Without a check-out a day is still running for 24 hours; later it was simply forgotten.
            const isOpen = !checkOut && now.getTime() - checkIn.getTime() < 24 * 3_600_000;
            const until = checkOut || (isOpen ? now : null);
            const list = (breaks.get(String(r._id)) || []).map((b) => (b.endedAt || !until ? b : { ...b, ms: Math.max(0, until.getTime() - b.startedAt.getTime()) }));
            const breakMs = sum(list, (b) => b.ms);
            return {
                date: r.date as string,
                person: personById.get(String(r.employeeId))!,
                breaks: list,
                breakMs,
                isOpen,
                workedMinutes: checkOut ? (r.actual.workedMinutes as number) || 0 : isOpen ? Math.max(0, toMinutes(now.getTime() - checkIn.getTime() - breakMs)) : 0,
                isMissingCheckOut: !checkOut && !isOpen,
            };
        });
        const isOverDaily = (ms: number) => policy.dailyLimitMinutes !== null && ms > policy.dailyLimitMinutes * 60_000;
        return { days, people, policy, timezone, isOverDaily };
    }

    static async getHistory(companyId: string, scope: WorkforceScope, q: BreakQuery) {
        const { days, timezone } = await this.loadDays(companyId, scope, q);
        const matching = (b: PairedBreak) => !q.types?.length || (!!b.type && q.types.includes(b.type));
        const rows = days.flatMap((d) => d.breaks.filter(matching).map((b) => ({
            id: b.startEventId,
            date: d.date,
            person: d.person,
            type: b.type,
            reason: b.reason,
            paid: b.paid,
            startedAt: b.startedAt,
            endedAt: b.endedAt,
            /** open: running now; unfinished: the day ended without resuming or checking out. */
            status: b.endedAt ? 'finished' : d.isOpen ? 'open' : 'unfinished',
            seconds: Math.floor(b.ms / 1000),
            limitMinutes: b.limitMinutes,
            isOverLimit: isOverLimit(b),
            closedBy: b.closedBy,
            adjustments: b.adjustments.map((a: any) => ({ at: a.at, reason: a.reason, before: a.before })),
        })));
        rows.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

        const limit = q.limit || 25;
        const page = q.page || 1;
        const total = rows.length;
        return {
            rows: rows.slice((page - 1) * limit, page * limit),
            pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
            totals: {
                breaks: total,
                people: new Set(rows.map((r) => r.person.id)).size,
                minutes: toMinutes(sum(rows, (r) => r.seconds * 1000)),
                paidMinutes: toMinutes(sum(rows.filter((r) => r.paid), (r) => r.seconds * 1000)),
                overLimit: rows.filter((r) => r.isOverLimit).length,
                open: rows.filter((r) => r.status === 'open').length,
            },
            timezone,
            canAdjust: scope.kind === 'company',
        };
    }

    /** Working hours versus break hours, one row per person who worked in the range. */
    static async getReport(companyId: string, scope: WorkforceScope, q: BreakQuery) {
        const { days, timezone, isOverDaily, policy } = await this.loadDays(companyId, scope, q);
        const byPerson = new Map<string, typeof days>();
        for (const d of days) byPerson.set(d.person.id, [...(byPerson.get(d.person.id) || []), d]);

        const rows = [...byPerson.values()].map((list) => {
            const breaks = list.flatMap((d) => d.breaks);
            const workedMinutes = sum(list, (d) => d.workedMinutes);
            const paidBreakMinutes = toMinutes(sum(breaks.filter((b) => b.paid), (b) => b.ms));
            const breakMinutes = toMinutes(sum(breaks, (b) => b.ms));
            return {
                person: list[0].person,
                days: list.length,
                workedMinutes,
                breakMinutes,
                paidBreakMinutes,
                unpaidBreakMinutes: breakMinutes - paidBreakMinutes,
                /** Worked time plus paid breaks: what a company with paid breaks pays for. */
                payableMinutes: workedMinutes + paidBreakMinutes,
                breakCount: breaks.length,
                longBreaks: breaks.filter(isOverLimit).length,
                daysOverDailyLimit: list.filter((d) => isOverDaily(d.breakMs)).length,
                missingCheckOuts: list.filter((d) => d.isMissingCheckOut).length,
            };
        }).sort((a, b) => a.person.name.localeCompare(b.person.name));

        const total = (key: 'workedMinutes' | 'breakMinutes' | 'paidBreakMinutes' | 'unpaidBreakMinutes' | 'payableMinutes' | 'breakCount' | 'longBreaks') => sum(rows, (r) => r[key]);
        return {
            rows,
            totals: {
                people: rows.length,
                workedMinutes: total('workedMinutes'), breakMinutes: total('breakMinutes'),
                paidBreakMinutes: total('paidBreakMinutes'), unpaidBreakMinutes: total('unpaidBreakMinutes'),
                payableMinutes: total('payableMinutes'), breakCount: total('breakCount'), longBreaks: total('longBreaks'),
            },
            dailyLimitMinutes: policy.dailyLimitMinutes,
            timezone,
        };
    }
}
