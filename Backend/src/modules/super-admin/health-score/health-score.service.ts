import { AuditLog } from '../../audit-logs/audit-log.model';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { AuthSession } from '../../auth/session/auth-session.model';
import { evaluateSubscription, selectSubscription } from '../../entitlements/subscription-validity';
import { Task } from '../../tasks/task.model';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import { paged, pageOf } from '../shared/parse-body';
import { Subscription } from '../subscriptions/subscription.model';

const DAY = 24 * 60 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000;

export type HealthLevel = 'AT_RISK' | 'WATCH' | 'HEALTHY';
export interface CompanyHealth {
    companyId: string;
    name: string;
    score: number;
    level: HealthLevel;
    /** What is wrong, in plain words, most important first. */
    reasons: string[];
    people: number;
    activePeople: number;
    lastActiveAt: Date | null;
    recentTasks: number;
    planName: string | null;
    subscriptionState: string;
    createdAt: Date;
}

export interface HealthInput {
    people: number;
    activePeople: number;
    lastActiveAt: Date | null;
    /** Tasks changed in the last 14 days and in the 14 days before. */
    recentTasks: number;
    earlierTasks: number;
    subscriptionState: string;
    periodEnd: Date | null;
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** 0 to 100: people using it (40), how recently (25), work being done (20), subscription (15). */
export function scoreCompany(c: HealthInput, now = Date.now()): { score: number; level: HealthLevel; reasons: string[] } {
    const reasons: string[] = [];
    const idle = c.lastActiveAt ? Math.floor((now - +c.lastActiveAt) / DAY) : null;
    const recency = idle === null || idle > 30 ? 0 : idle > 14 ? 5 : idle > 7 ? 10 : idle > 3 ? 18 : 25;
    if (idle === null || idle > 30) reasons.push('Nobody signed in during the last 30 days');
    else if (idle > 7) reasons.push(`Nobody used it for ${days(idle)}`);

    // Half of the team in a week counts as full use.
    const share = c.people ? c.activePeople / c.people : 0;
    if (c.people > 1 && c.activePeople > 0 && share < 0.25) reasons.push(`Only ${c.activePeople} of ${c.people} people used it this week`);

    let work = 20;
    if (!c.recentTasks) {
        work = 0;
        reasons.push('No task was changed in the last 14 days');
    } else if (c.earlierTasks >= 10 && c.recentTasks < c.earlierTasks / 2) {
        work = 10;
        reasons.push('Less than half as much task activity as two weeks earlier');
    }

    let billing = 15;
    const left = c.periodEnd ? Math.ceil((+c.periodEnd - now) / DAY) : null;
    if (c.subscriptionState === 'NONE') { billing = 0; reasons.push('No subscription'); }
    else if (c.subscriptionState === 'GRACE') { billing = 5; reasons.push('The plan has ended and is not renewed yet'); }
    else if (c.subscriptionState === 'TRIALING' && left !== null && left <= 7) { billing = 8; reasons.push(`The free trial ends in ${days(Math.max(0, left))}`); }
    else if (c.subscriptionState !== 'ACTIVE' && c.subscriptionState !== 'TRIALING') { billing = 0; reasons.push('The subscription is not running'); }

    const score = Math.round(Math.min(1, share * 2) * 40 + recency + work + billing);
    return { score, level: score < 40 ? 'AT_RISK' : score < 70 ? 'WATCH' : 'HEALTHY', reasons };
}

let cache: { at: number; rows: CompanyHealth[] } | null = null;
let loading: Promise<CompanyHealth[]> | null = null;

export class CompanyHealthService {
    /** Every active company, the ones most likely to leave first. */
    static async all(fresh = false): Promise<CompanyHealth[]> {
        if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
        loading ??= this.compute()
            .then((rows) => { cache = { at: Date.now(), rows }; return rows; })
            .finally(() => { loading = null; });
        return loading;
    }

    static async list(query: any) {
        const p = pageOf(query);
        const rows = await this.all(query.fresh === '1');
        const search = String(query.search || '').trim().toLowerCase().slice(0, 100);
        const level = String(query.level || '').toUpperCase();
        const found = rows.filter((r) => (!level || r.level === level) && (!search || r.name.toLowerCase().includes(search)));
        const count = (l: HealthLevel) => rows.filter((r) => r.level === l).length;
        return {
            ...paged(found.slice(p.skip, p.skip + p.limit), found.length, p),
            counts: { AT_RISK: count('AT_RISK'), WATCH: count('WATCH'), HEALTHY: count('HEALTHY') },
            calculatedAt: new Date(cache?.at ?? Date.now()),
        };
    }

    private static async compute(now = Date.now()): Promise<CompanyHealth[]> {
        const ago = (d: number) => new Date(now - d * DAY);
        const [companies, users, sessions, logins, tasks, subs] = await Promise.all([
            Company.find({ status: 'ACTIVE' }).select('name createdAt').lean(),
            User.find({ companyId: { $ne: null }, isDeleted: { $ne: true }, status: 'ACTIVE' }).select('companyId').lean(),
            AuthSession.aggregate([{ $match: { lastUsedAt: { $gte: ago(7) } } }, { $group: { _id: '$userId', at: { $max: '$lastUsedAt' } } }]),
            AuditLog.aggregate([
                { $match: { action: AuditAction.USER_LOGIN, createdAt: { $gte: ago(31) }, companyId: { $ne: null } } },
                { $group: { _id: '$companyId', at: { $max: '$createdAt' } } },
            ]),
            Task.aggregate([
                { $match: { updatedAt: { $gte: ago(28) } } },
                { $group: { _id: '$companyId', recent: { $sum: { $cond: [{ $gte: ['$updatedAt', ago(14)] }, 1, 0] } }, earlier: { $sum: { $cond: [{ $lt: ['$updatedAt', ago(14)] }, 1, 0] } } } },
            ]),
            Subscription.find({}).select('companyId planId status currentPeriodEnd createdAt').populate('planId', 'name').lean(),
        ]);

        const seen = new Map(sessions.map((s: any) => [String(s._id), s.at as Date]));
        const login = new Map(logins.map((l: any) => [String(l._id), l.at as Date]));
        const work = new Map(tasks.map((t: any) => [String(t._id), t]));
        const group = <T extends { companyId?: unknown }>(rows: T[]) => {
            const map = new Map<string, T[]>();
            for (const r of rows) map.set(String(r.companyId), [...(map.get(String(r.companyId)) ?? []), r]);
            return map;
        };
        const people = group(users as any[]);
        const plans = group(subs as any[]);

        return companies.map((c: any) => {
            const id = String(c._id);
            const team = people.get(id) ?? [];
            const lastSeen = team.map((u: any) => seen.get(String(u._id))).filter((d): d is Date => Boolean(d));
            const last = Math.max(0, ...lastSeen.map(Number), Number(login.get(id) ?? 0));
            const sub: any = selectSubscription((plans.get(id) ?? []) as any[]);
            const input: HealthInput = {
                people: team.length,
                activePeople: lastSeen.length,
                lastActiveAt: last ? new Date(last) : null,
                recentTasks: work.get(id)?.recent ?? 0,
                earlierTasks: work.get(id)?.earlier ?? 0,
                subscriptionState: evaluateSubscription(sub, now).state,
                periodEnd: sub?.currentPeriodEnd ?? null,
            };
            return {
                companyId: id, name: c.name, ...scoreCompany(input, now), people: input.people, activePeople: input.activePeople, lastActiveAt: input.lastActiveAt,
                recentTasks: input.recentTasks, planName: sub?.planId?.name ?? null, subscriptionState: input.subscriptionState, createdAt: c.createdAt,
            };
        }).sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
    }
}
