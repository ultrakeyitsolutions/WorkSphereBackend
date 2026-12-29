/**
 * Query validation for /organization-analytics (ORG 12C). Strict: unknown parameters are refused.
 * Ids are checked for shape here and against the company in the services.
 */
import { z } from 'zod';
import { ACTIVITY_KINDS, HEALTH_ISSUE_TYPES, HEALTH_SEVERITIES } from './org-analytics.types';

const oid = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const date = z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date').transform((v) => new Date(v));
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

export const MAX_RANGE_DAYS = 731;

export const overviewQuerySchema = z.object({
    from: date.optional(),
    to: date.optional(),
    departmentId: oid.optional(),
    includeSubdepartments: bool.optional(),
    teamId: oid.optional(),
    position: z.enum(['HEAD', 'ASSISTANT_HEAD', 'MEMBER', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER']).optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'ENDED', 'ALL']).optional(),
    teamPage: int(1, 10_000).optional(),
    teamLimit: int(1, 100).optional(),
    fresh: bool.optional(),
}).strict().transform((q, ctx) => {
    const to = q.to ?? new Date();
    const from = q.from ?? new Date(to.getTime() - 30 * 86_400_000);
    if (from >= to) ctx.addIssue({ code: 'custom', path: ['from'], message: 'The start must be before the end' });
    if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) ctx.addIssue({ code: 'custom', path: ['from'], message: `Choose at most ${MAX_RANGE_DAYS} days` });
    return {
        filters: {
            from, to,
            departmentId: q.departmentId ?? null,
            includeSubdepartments: q.includeSubdepartments ?? true,
            teamId: q.teamId ?? null,
            position: q.position ?? null,
            status: q.status ?? 'ACTIVE',
            teamPage: q.teamPage ?? 1,
            teamLimit: q.teamLimit ?? 25,
        },
        fresh: q.fresh ?? false,
        /** Cache key of the range: the default range (last 30 days up to now) is one key, not a new one every millisecond. */
        rangeKey: q.from || q.to ? `${from.toISOString()}/${to.toISOString()}` : 'last-30-days',
    };
});

export const healthQuerySchema = z.object({
    severity: z.enum(HEALTH_SEVERITIES).optional(),
    type: z.enum(HEALTH_ISSUE_TYPES).optional(),
    page: int(1, 10_000).optional(),
    limit: int(1, 100).optional(),
    fresh: bool.optional(),
}).strict().transform((q) => ({ severity: q.severity ?? null, type: q.type ?? null, page: q.page ?? 1, limit: q.limit ?? 25, fresh: q.fresh ?? false }));

export const activityQuerySchema = z.object({
    limit: int(1, 50).optional(),
    before: date.optional(),
    kinds: z.string().trim().max(200).optional()
        .transform((v) => (v ? v.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : []))
        .pipe(z.array(z.enum(ACTIVITY_KINDS)).max(ACTIVITY_KINDS.length)),
}).strict().transform((q) => ({ limit: q.limit ?? 20, before: q.before ?? null, kinds: q.kinds?.length ? q.kinds : null }));
