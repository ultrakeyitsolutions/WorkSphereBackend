/**
 * Break rules without any database access: the kinds of break, the company policy and how break
 * events pair up into breaks. Every module that shows break time (check-out, timesheet, live and
 * detailed monitoring, break reports) uses the same pairing.
 */
export const BREAK_TYPES = ['LUNCH', 'TEA', 'PERSONAL', 'OTHER'] as const;
export type BreakType = (typeof BREAK_TYPES)[number];

export const BREAK_LABELS: Record<BreakType, string> = { LUNCH: 'Lunch', TEA: 'Tea/Coffee', PERSONAL: 'Personal', OTHER: 'Other' };

/** The limit used before a company sets its own, and for breaks recorded without one. */
export const DEFAULT_BREAK_LIMIT_MINUTES = 60;

export interface BreakTypeRule {
    type: BreakType;
    enabled: boolean;
    /** Longest a single break may be before it counts as over the limit; null: no limit. */
    limitMinutes: number | null;
    paid: boolean;
}

export interface BreakPolicy {
    enabled: boolean;
    /** All breaks of a day together; null: no limit. */
    dailyLimitMinutes: number | null;
    types: BreakTypeRule[];
}

/** Fills gaps with the defaults, so companies that never set a policy keep today's 60-minute rule. */
export function resolveBreakPolicy(stored?: Partial<BreakPolicy> | null): BreakPolicy {
    const rules = new Map((stored?.types || []).map((t) => [t.type, t]));
    return {
        enabled: stored?.enabled !== false,
        dailyLimitMinutes: stored?.dailyLimitMinutes ?? null,
        types: BREAK_TYPES.map((type) => {
            const rule = rules.get(type);
            return {
                type,
                enabled: rule?.enabled !== false,
                limitMinutes: rule ? rule.limitMinutes ?? null : DEFAULT_BREAK_LIMIT_MINUTES,
                paid: !!rule?.paid,
            };
        }),
    };
}

export interface BreakEventLike {
    _id?: unknown;
    type: string;
    timestamp: Date | string;
    metadata?: Record<string, any> | null;
}

export type BreakClosedBy = 'EMPLOYEE' | 'CHECK_OUT' | 'ADMIN';

export interface PairedBreak {
    startEventId: string;
    endEventId: string | null;
    startedAt: Date;
    /** null while the break is still open. */
    endedAt: Date | null;
    /** null: recorded before break types existed. */
    type: BreakType | null;
    reason: string | null;
    paid: boolean;
    limitMinutes: number | null;
    closedBy: BreakClosedBy | null;
    /** Corrections made by an admin, oldest first. */
    adjustments: any[];
    ms: number;
}

const timeOf = (e: BreakEventLike) => new Date(e.timestamp).getTime();

/** Pairs BREAK_START / BREAK_END events in time order; an open break runs until `openUntil`. */
export function pairBreaks(events: BreakEventLike[], openUntil: Date | null): PairedBreak[] {
    const breaks: PairedBreak[] = [];
    let open: PairedBreak | null = null;
    const sorted = [...events].sort((a, b) => timeOf(a) - timeOf(b) || String(a._id ?? '').localeCompare(String(b._id ?? '')));
    for (const ev of sorted) {
        if (ev.type === 'BREAK_START' && !open) {
            const m = ev.metadata || {};
            open = {
                startEventId: String(ev._id ?? ''),
                endEventId: null,
                startedAt: new Date(ev.timestamp),
                endedAt: null,
                type: m.breakType ?? null,
                reason: m.reason ?? null,
                paid: !!m.paid,
                limitMinutes: m.limitMinutes === undefined ? DEFAULT_BREAK_LIMIT_MINUTES : m.limitMinutes,
                closedBy: null,
                adjustments: m.adjustments || [],
                ms: 0,
            };
            breaks.push(open);
        } else if (ev.type === 'BREAK_END' && open) {
            open.endedAt = new Date(ev.timestamp);
            open.endEventId = String(ev._id ?? '');
            open.closedBy = ev.metadata?.closedBy ?? 'EMPLOYEE';
            open.ms = Math.max(0, open.endedAt.getTime() - open.startedAt.getTime());
            open = null;
        }
    }
    if (open && openUntil) open.ms = Math.max(0, openUntil.getTime() - open.startedAt.getTime());
    return breaks;
}

export const toMinutes = (ms: number) => Math.round(ms / 60_000);

/** Minutes of break inside a working day; breaks outside check-in → check-out do not count. */
export function breakMinutesWithin(breaks: { startedAt: Date; endedAt: Date | null }[], from: Date, to: Date): number {
    return toMinutes(breaks.reduce((sum, b) => {
        const end = Math.min((b.endedAt ?? to).getTime(), to.getTime());
        return sum + Math.max(0, end - Math.max(b.startedAt.getTime(), from.getTime()));
    }, 0));
}

export const isOverLimit = (b: { ms: number; limitMinutes: number | null }) => b.limitMinutes !== null && b.ms > b.limitMinutes * 60_000;

export const breakLabel = (type?: BreakType | string | null) => (type && type !== 'OTHER' && BREAK_LABELS[type as BreakType]) || '';
/** "a lunch break", "a tea/coffee break", "a break" */
export const breakPhrase = (type?: BreakType | string | null) => `a ${breakLabel(type) ? `${breakLabel(type).toLowerCase()} ` : ''}break`;
