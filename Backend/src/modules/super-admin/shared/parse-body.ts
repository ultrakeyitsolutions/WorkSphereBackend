import type { ZodType } from 'zod';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError';

/** The validated body, or a 400 that says in plain words what is wrong. */
export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
    const result = schema.safeParse(body);
    if (!result.success) throw AppError.badRequest([...new Set(result.error.issues.map((i) => i.message))].join('. '));
    return result.data;
}

export function objectId(value: unknown, what: string): string {
    const id = String(value ?? '');
    if (!Types.ObjectId.isValid(id) || id.length !== 24) throw AppError.notFound(`${what} not found`);
    return id;
}

/** The signed-in platform account, also when it is impersonating someone. */
export const actorOf = (req: any): string => String(req.authenticatedUser?.userId || req.user.userId);

export const pageOf = (query: any, max = 100) => {
    const page = Math.max(1, Math.floor(Number(query?.page)) || 1);
    const limit = Math.min(max, Math.max(1, Math.floor(Number(query?.limit)) || 25));
    return { page, limit, skip: (page - 1) * limit };
};
export const paged = <T>(items: T[], total: number, p: { page: number; limit: number }) => ({
    items,
    pagination: { total, page: p.page, limit: p.limit, totalPages: Math.max(1, Math.ceil(total / p.limit)) },
});
