import { z } from 'zod';
import { Types } from 'mongoose';

const isValidObjectId = (val: string) => Types.ObjectId.isValid(val);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isValidTimezone = (tz: string) => {
    try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

const positiveInt = (max?: number) =>
    z
        .string()
        .regex(/^\d+$/, 'Must be a positive integer')
        .transform((v) => parseInt(v, 10))
        .refine((n) => n >= 1, 'Must be at least 1')
        .transform((n) => (max ? Math.min(max, n) : n));

export const performanceQuerySchema = z.object({
    params: z.object({
        userId: z.string().refine(isValidObjectId, { message: 'Invalid target userId format' }),
    }),
    query: z
        .object({
            range: z
                .enum(['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'custom'])
                .optional(),
            from: z.string().regex(DATE_RE, 'from must be YYYY-MM-DD').optional(),
            to: z.string().regex(DATE_RE, 'to must be YYYY-MM-DD').optional(),
            timezone: z.string().max(64).refine(isValidTimezone, 'Unknown IANA timezone').optional(),
            page: positiveInt().optional(),
            limit: positiveInt(100).optional(),
        })
        .refine((q) => q.range !== 'custom' || (!!q.from && !!q.to), {
            message: 'Custom range requires both from and to',
            path: ['from'],
        })
        .refine((q) => !q.from || !q.to || q.from <= q.to, {
            message: 'from must be on or before to',
            path: ['to'],
        }),
});
