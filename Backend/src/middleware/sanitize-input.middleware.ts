import { Request, Response, NextFunction } from 'express';

/**
 * Blocks MongoDB operator injection from request bodies.
 *
 * A JSON body like `{ "email": { "$ne": null } }` would otherwise reach
 * queries such as `User.findOne({ email })` as an operator. This removes every
 * key that starts with `$` (at any depth) from `req.body` and `req.params`, in
 * place. Dotted keys are left alone: they are not operators, and some payloads
 * legitimately use them (e.g. maps keyed by email address).
 *
 * Why not Mongoose `sanitizeFilter`: it also neutralises the operators our own
 * code writes (`{ status: { $ne: 'DELETED' } }`), which appear in hundreds of
 * queries. Cleaning the *input* instead leaves server-built filters intact.
 *
 * Query strings are already safe: Express 5's default "simple" parser never
 * builds nested objects from `?a[$ne]=x`.
 *
 * Webhook signatures are unaffected — they are verified against `req.rawBody`.
 */
const MAX_DEPTH = 20;

function isUnsafeKey(key: string): boolean {
    return key.startsWith('$');
}

function clean(value: unknown, depth: number, removed: string[]): void {
    if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        for (const item of value) clean(item, depth + 1, removed);
        return;
    }
    // Only plain objects from JSON / urlencoded parsing; leave Buffers, Dates, etc.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;

    for (const key of Object.keys(value as Record<string, unknown>)) {
        if (isUnsafeKey(key)) {
            removed.push(key);
            delete (value as Record<string, unknown>)[key];
        } else {
            clean((value as Record<string, unknown>)[key], depth + 1, removed);
        }
    }
}

export const sanitizeInput = (req: Request, _res: Response, next: NextFunction) => {
    const removed: string[] = [];
    clean(req.body, 0, removed);
    if (req.params) clean(req.params, 0, removed);

    if (removed.length > 0) {
        const log = (req as any).log;
        const payload = { event: 'UNSAFE_INPUT_KEYS_REMOVED', keys: removed.slice(0, 10), path: req.path };
        if (log?.warn) log.warn(payload, 'Removed operator-like keys from request input');
        else console.warn('[sanitizeInput]', JSON.stringify(payload));
    }
    next();
};
