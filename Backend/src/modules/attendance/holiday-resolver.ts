import { Types } from 'mongoose';
import { Holiday } from './holiday.model';
import { OptionalHolidaySelection } from './optional-holiday-selection.model';
import Team from '../teams/team.model';
import CompanyMember from '../companyadmin/invitations/company-member.model';
import type { HolidayHalf, HolidayType } from './attendance.types';

/**
 * The one place that decides which holidays apply to whom, on which dates.
 *
 * Rules:
 *  - Only PUBLISHED holidays count (drafts are planning only).
 *  - "Repeats yearly" holidays occur on the same MM-DD in every year from their own year on
 *    (Feb 29 only in leap years).
 *  - Scope: no shift / team / designation listed = everyone; otherwise anyone matching any list.
 *  - OPTIONAL holidays apply only to people who picked them.
 *  - WORKING_DAY entries turn a normally-off day into a working day (they are not days off).
 *  - When several days-off apply on one date, a full day beats a half day.
 */

export interface AppliedHoliday {
    _id: Types.ObjectId;
    name: string;
    type: HolidayType;
    isHalfDay: boolean;
    halfDayPeriod: HolidayHalf | null;
    date: string;
}

export interface HolidayDay {
    /** The day off (full or half) that applies, if any. */
    holiday: AppliedHoliday | null;
    /** A WORKING_DAY entry that makes this date a working day, if any. */
    workingDay: AppliedHoliday | null;
}

export interface EmployeeHolidayContext {
    teamIds: Set<string>;
    designationId: string | null;
    /** `${holidayId}|${date}` of the OPTIONAL holidays this person picked. */
    optionalPicks: Set<string>;
}

type HolidayRow = {
    _id: Types.ObjectId;
    name: string;
    date: string;
    isRecurring?: boolean;
    type?: HolidayType;
    isHalfDay?: boolean;
    halfDayPeriod?: HolidayHalf | null;
    scope?: { shiftIds?: any[]; teamIds?: any[]; designationIds?: any[] };
};

export type ExpandedHoliday = HolidayRow & { date: string };

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const ids = (list?: any[]) => (list || []).map((x) => String(x));

export class HolidayResolver {
    /** Published holidays (recurring ones expanded) whose occurrence falls in [start, end]. */
    static async loadRange(companyId: string, start: string, end: string): Promise<ExpandedHoliday[]> {
        const rows = (await Holiday.find({
            companyId: new Types.ObjectId(companyId),
            status: { $ne: 'DRAFT' },
            $or: [{ date: { $gte: start, $lte: end } }, { isRecurring: true, date: { $lte: end } }],
        }).lean()) as HolidayRow[];
        return this.expand(rows, start, end);
    }

    /** Pure: expand recurring rows into one entry per occurrence inside [start, end]. */
    static expand(rows: HolidayRow[], start: string, end: string): ExpandedHoliday[] {
        const out: ExpandedHoliday[] = [];
        const startYear = Number(start.slice(0, 4));
        const endYear = Number(end.slice(0, 4));
        for (const h of rows) {
            if (!h.isRecurring) {
                if (h.date >= start && h.date <= end) out.push(h);
                continue;
            }
            const firstYear = Number(h.date.slice(0, 4));
            const monthDay = h.date.slice(5);
            for (let y = Math.max(startYear, firstYear); y <= endYear; y++) {
                if (monthDay === '02-29' && !isLeap(y)) continue;
                const key = `${y}-${monthDay}`;
                if (key >= start && key <= end) out.push({ ...h, date: key });
            }
        }
        return out.sort((a, b) => a.date.localeCompare(b.date));
    }

    /** Team, designation and optional-holiday picks for one person. */
    static async employeeContext(companyId: string, employeeId: string): Promise<EmployeeHolidayContext> {
        const companyObjId = new Types.ObjectId(companyId);
        const employeeObjId = new Types.ObjectId(employeeId);
        const [teams, member, picks] = await Promise.all([
            Team.find({ companyId: companyObjId, memberIds: employeeObjId }).select('_id').lean(),
            CompanyMember.findOne({ companyId: companyObjId, userId: employeeObjId }).select('designationId').lean(),
            OptionalHolidaySelection.find({ companyId: companyObjId, employeeId: employeeObjId }).select('holidayId date').lean(),
        ]);
        return {
            teamIds: new Set(teams.map((t: any) => String(t._id))),
            designationId: (member as any)?.designationId ? String((member as any).designationId) : null,
            optionalPicks: new Set(picks.map((p: any) => `${p.holidayId}|${p.date}`)),
        };
    }

    /**
     * Does this holiday apply? `ctx` null = company-wide question: only holidays for everyone count.
     */
    static appliesTo(h: ExpandedHoliday, ctx: EmployeeHolidayContext | null, shiftId?: string | null): boolean {
        const shiftIds = ids(h.scope?.shiftIds);
        const teamIds = ids(h.scope?.teamIds);
        const designationIds = ids(h.scope?.designationIds);
        const scoped = shiftIds.length + teamIds.length + designationIds.length > 0;

        if (!ctx) return !scoped && h.type !== 'OPTIONAL';
        if (h.type === 'OPTIONAL' && !ctx.optionalPicks.has(`${h._id}|${h.date}`)) return false;
        if (!scoped) return true;
        if (shiftId && shiftIds.includes(String(shiftId))) return true;
        if (teamIds.some((t) => ctx.teamIds.has(t))) return true;
        return !!ctx.designationId && designationIds.includes(ctx.designationId);
    }

    /** Pure: pick the day off and the working-day override for one date. */
    static pick(list: ExpandedHoliday[], date: string, ctx: EmployeeHolidayContext | null, shiftId?: string | null): HolidayDay {
        let holiday: AppliedHoliday | null = null;
        let workingDay: AppliedHoliday | null = null;
        for (const h of list) {
            if (h.date !== date || !this.appliesTo(h, ctx, shiftId)) continue;
            const applied: AppliedHoliday = {
                _id: h._id,
                name: h.name,
                type: (h.type || 'PUBLIC') as HolidayType,
                isHalfDay: !!h.isHalfDay,
                halfDayPeriod: h.halfDayPeriod || null,
                date,
            };
            if (applied.type === 'WORKING_DAY') {
                workingDay = workingDay || applied;
            } else if (!holiday || (holiday.isHalfDay && !applied.isHalfDay)) {
                holiday = applied;
            }
        }
        return { holiday, workingDay };
    }

    /** Holiday situation of one person on one date. employeeId null = company-wide (unscoped holidays only). */
    static async resolveDay(
        companyId: string,
        employeeId: string | null,
        date: string,
        shiftId?: string | null
    ): Promise<HolidayDay> {
        const list = await this.loadRange(companyId, date, date);
        if (!list.length) return { holiday: null, workingDay: null };
        // Team / designation / picks are only needed when there is something to match against
        const ctx = employeeId && Types.ObjectId.isValid(employeeId) ? await this.employeeContext(companyId, employeeId) : null;
        return this.pick(list, date, ctx, shiftId);
    }

    /** Holiday situation of one person for every date in [start, end]. */
    static async forEmployeeRange(
        companyId: string,
        employeeId: string,
        start: string,
        end: string,
        shiftIdOn?: (date: string) => string | null
    ): Promise<Map<string, HolidayDay>> {
        const list = await this.loadRange(companyId, start, end);
        const out = new Map<string, HolidayDay>();
        if (!list.length) return out;
        const ctx = await this.employeeContext(companyId, employeeId);
        const dates = Array.from(new Set(list.map((h) => h.date)));
        for (const d of dates) out.set(d, this.pick(list, d, ctx, shiftIdOn ? shiftIdOn(d) : null));
        return out;
    }
}
