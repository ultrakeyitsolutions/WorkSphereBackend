import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { sanitizeErrorDetails, showInternalErrors, toClientMessage } from '../utils/friendly-error';
import { reportServerErrorResponse } from '../utils/monitoring';

/** Fields that only carry developer detail; dropped from every error response. */
const DEV_ONLY_FIELDS = ['error', 'stack', 'trace', 'stackTrace', 'exception'];

/**
 * Last line of defence for error responses, whichever code path wrote them
 * (sendError, the global error handler, or a controller calling
 * res.status(500).json({ message, error: err.message }) directly):
 * - the message becomes user-friendly (see toClientMessage),
 * - raw error strings and stack traces are removed,
 * - field-level validation details in `errors` are kept.
 * The original message stays in res.locals.errorMessage for the server error log.
 *
 * Register it before captureServerErrors so that log still sees the original body.
 */
export function friendlyErrorResponses(req: Request, res: Response, next: NextFunction) {
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
        const status = res.statusCode;
        // A 5xx a controller produced itself (caught the error, never called next(err)) is
        // invisible to Sentry's Express integration: report it here, once.
        if (status >= 500 && !(res.locals as any).errorReachedHandler && !(res.locals as any).errorReported) {
            (res.locals as any).errorReported = true;
            const original = (res.locals as any).errorMessage
                || (typeof body?.error === 'string' ? `${body?.message || ''} — ${body.error}` : body?.message);
            reportServerErrorResponse(req, status, String(original || ''));
        }
        if (status < 400 || showInternalErrors() || !body || typeof body !== 'object' || Array.isArray(body)) {
            return originalJson(body);
        }

        const rawMessage = body.message ?? (typeof body.error === 'string' ? body.error : undefined);
        const message = toClientMessage(rawMessage, status);

        if (status >= 500 && message !== rawMessage) {
            const locals = res.locals as any;
            if (!locals.errorMessage) {
                locals.errorMessage = typeof body.error === 'string' ? `${rawMessage} — ${body.error}` : rawMessage;
            }
        }

        const cleaned: Record<string, any> = {};
        for (const [key, value] of Object.entries(body)) {
            if (DEV_ONLY_FIELDS.includes(key)) continue;
            cleaned[key] = value;
        }
        cleaned.success = false;
        cleaned.message = message;
        if (cleaned.errors !== undefined) {
            const errors = status >= 500
                ? (cleaned.errors?.code ? { code: cleaned.errors.code } : undefined)
                : sanitizeErrorDetails(cleaned.errors);
            if (errors === undefined) delete cleaned.errors;
            else cleaned.errors = errors;
        }
        if (status >= 500 && !cleaned.reference) {
            cleaned.reference = randomUUID().slice(0, 8);
            const original = (res.locals as any).errorMessage || rawMessage;
            console.error(`[Error ${cleaned.reference}] ${req.method} ${String(req.originalUrl || '').split('?')[0]}: ${original}`);
        }

        return originalJson(cleaned);
    };
    next();
}

export default friendlyErrorResponses;
