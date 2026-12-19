import { createHash } from 'crypto';
import { Schema, model } from 'mongoose';
import type { Request, Response, NextFunction } from 'express';

/**
 * Recent server errors (5xx) for the Super Admin System Health page.
 * Identical errors (same method, route and message) are grouped per hour and
 * counted, so an error storm stays one row. Rows expire after 14 days.
 */
const serverErrorSchema = new Schema(
    {
        fingerprint: { type: String, required: true },
        hour: { type: Date, required: true },
        method: { type: String, required: true },
        path: { type: String, required: true },
        status: { type: Number, required: true },
        message: { type: String, default: '' },
        stack: { type: String, default: null },
        count: { type: Number, default: 1 },
        firstSeenAt: { type: Date, required: true },
        lastSeenAt: { type: Date, required: true },
        lastUserId: { type: String, default: null },
        lastCompanyId: { type: String, default: null },
    },
    { collection: 'server_error_logs' }
);
serverErrorSchema.index({ fingerprint: 1, hour: 1 }, { unique: true });
serverErrorSchema.index({ lastSeenAt: -1 });
serverErrorSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: 14 * 24 * 60 * 60 });

export const ServerErrorLog = model('ServerErrorLog', serverErrorSchema);

/** Ids and long numbers in paths are collapsed so /tasks/64f…/x groups as one route. */
const normalisePath = (url: string) =>
    url
        .split('?')[0]
        .replace(/[0-9a-f]{24}/gi, ':id')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
        .replace(/\/\d{3,}(?=\/|$)/g, '/:n')
        .slice(0, 300);

export function recordServerError(entry: {
    method: string;
    url: string;
    status: number;
    message?: string;
    stack?: string | null;
    userId?: string | null;
    companyId?: string | null;
}) {
    if (process.env.NODE_ENV === 'test') return;
    const now = new Date();
    const path = normalisePath(entry.url);
    const message = String(entry.message || '').slice(0, 500);
    const fingerprint = createHash('sha1').update(`${entry.method} ${path} ${entry.status} ${message}`).digest('hex');
    const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);

    ServerErrorLog.updateOne(
        { fingerprint, hour },
        {
            $inc: { count: 1 },
            $set: {
                lastSeenAt: now,
                lastUserId: entry.userId || null,
                lastCompanyId: entry.companyId || null,
                ...(entry.stack ? { stack: String(entry.stack).slice(0, 4000) } : {}),
            },
            $setOnInsert: { method: entry.method, path, status: entry.status, message, firstSeenAt: now },
        },
        { upsert: true }
    ).catch(() => {
        /* never let error logging break a request */
    });
}

/** Records every 5xx response, whichever code path produced it. */
export function captureServerErrors(req: Request, res: Response, next: NextFunction) {
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode >= 500) {
            const user = (req as any).user || {};
            recordServerError({
                method: req.method,
                url: String(req.originalUrl || req.url || '').replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]'),
                status: res.statusCode,
                // sendError hides 500 details from the client but keeps them here
                message: (res.locals as any).errorMessage || body?.message,
                stack: (res.locals as any).errorStack || null,
                userId: user.userId || null,
                companyId: user.companyId || null,
            });
        }
        return originalJson(body);
    };
    next();
}

export async function listServerErrors(limit = 50, hours = 72) {
    const since = new Date(Date.now() - hours * 3_600_000);
    const [rows, totals] = await Promise.all([
        ServerErrorLog.find({ lastSeenAt: { $gte: since } }).sort({ lastSeenAt: -1 }).limit(Math.min(200, limit)).lean(),
        ServerErrorLog.aggregate([
            { $match: { lastSeenAt: { $gte: since } } },
            { $group: { _id: null, events: { $sum: '$count' }, groups: { $sum: 1 } } },
        ]),
    ]);
    return {
        windowHours: hours,
        totalEvents: totals[0]?.events || 0,
        distinctErrors: totals[0]?.groups || 0,
        items: rows.map((r: any) => ({
            id: String(r._id),
            method: r.method,
            path: r.path,
            status: r.status,
            message: r.message,
            stack: r.stack,
            count: r.count,
            firstSeenAt: r.firstSeenAt,
            lastSeenAt: r.lastSeenAt,
            lastUserId: r.lastUserId,
            lastCompanyId: r.lastCompanyId,
        })),
    };
}
