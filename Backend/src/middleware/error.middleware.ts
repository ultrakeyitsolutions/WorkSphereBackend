import { Request, Response, NextFunction } from 'express';
import { sendError } from '../utils/response';
import { humanizeField } from '../utils/friendly-error';

interface ResolvedError {
    statusCode: number;
    message: string;
    errors?: any;
}

/**
 * Maps errors thrown by libraries (Mongoose, MongoDB, JWT, body-parser,
 * multer, Zod) to a status code and a message a user can understand.
 * AppError and other errors carrying a statusCode keep their own message;
 * sendError still replaces it if it turns out to be technical.
 */
const resolveError = (err: any): ResolvedError => {
    const statusCode = Number(err?.statusCode || err?.status) || 500;

    // Malformed JSON / oversized body (body-parser)
    if (err?.type === 'entity.parse.failed') {
        return { statusCode: 400, message: 'The request data is not in a valid format.' };
    }
    if (err?.type === 'entity.too.large') {
        return { statusCode: 413, message: 'The data you sent is too large.' };
    }

    // Mongoose schema validation
    if (err?.name === 'ValidationError' && err?.errors && typeof err.errors === 'object') {
        const errors: Record<string, string> = {};
        for (const [path, e] of Object.entries<any>(err.errors)) {
            const field = humanizeField(path);
            switch (e?.kind) {
                case 'required': errors[path] = `${field} is required.`; break;
                case 'enum': errors[path] = `${field} has an invalid value.`; break;
                case 'minlength': errors[path] = `${field} is too short.`; break;
                case 'maxlength': errors[path] = `${field} is too long.`; break;
                case 'min': errors[path] = `${field} is too small.`; break;
                case 'max': errors[path] = `${field} is too large.`; break;
                case 'ObjectId':
                case 'Number':
                case 'Date':
                case 'Boolean': errors[path] = `${field} is invalid.`; break;
                // Custom validators carry a message written by a developer
                default: errors[path] = e?.message && !/path `/i.test(e.message) ? e.message : `${field} is invalid.`;
            }
        }
        const list = Object.values(errors);
        return { statusCode: 400, message: list.length ? list.join(' ') : 'Some of the information provided is invalid.', errors };
    }

    // Invalid id / value type (Mongoose CastError)
    if (err?.name === 'CastError') {
        const path = String(err.path || '');
        return {
            statusCode: 400,
            message: !path || path === '_id' ? 'The selected item is invalid or no longer exists.' : `The value provided for ${humanizeField(path)} is invalid.`,
        };
    }

    // Unique index violation (MongoDB E11000)
    if (err?.code === 11000 || err?.code === 11001) {
        const field = Object.keys(err.keyValue || err.keyPattern || {})[0];
        return {
            statusCode: 409,
            message: field ? `${humanizeField(field)} already exists. Please use a different value.` : 'This record already exists.',
        };
    }

    // JWT
    if (err?.name === 'TokenExpiredError') {
        return { statusCode: 401, message: 'Your session has expired. Please log in again.' };
    }
    if (err?.name === 'JsonWebTokenError' || err?.name === 'NotBeforeError') {
        return { statusCode: 401, message: 'Your session is invalid. Please log in again.' };
    }

    // File uploads (multer)
    if (err?.name === 'MulterError') {
        const byCode: Record<string, string> = {
            LIMIT_FILE_SIZE: 'The file is too large.',
            LIMIT_FILE_COUNT: 'Too many files were uploaded at once.',
            LIMIT_UNEXPECTED_FILE: 'The file was attached to the wrong field. Please try uploading again.',
        };
        return { statusCode: err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, message: byCode[err.code] || 'The upload could not be processed. Please try again.' };
    }

    // Zod schema thrown directly (validateRequest handles the middleware case)
    if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
        const messages = err.issues.map((i: any) => {
            const field = humanizeField(String(i.path?.[i.path.length - 1] ?? 'value'));
            return i.code === 'invalid_type' && /required|undefined/i.test(i.message) ? `${field} is required.` : `${field}: ${i.message}`;
        });
        return { statusCode: 422, message: messages.join(' ') || 'Some of the information provided is invalid.', errors: err.format?.() };
    }

    // Database unreachable
    if (/^Mongo(Network|ServerSelection)Error$/.test(err?.name || '')) {
        return { statusCode: 503, message: 'The service is temporarily unavailable. Please try again shortly.' };
    }

    return {
        statusCode: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
        message: err?.message || 'Something went wrong on our side. Please try again.',
        errors: err?.errors,
    };
};

export const errorHandler = (
    err: any,
    req: Request,
    res: Response,
    _next: NextFunction
) => {
    // Full error (with stack) goes to the server log only — never to the client.
    console.error(err);
    if (err?.stack) res.locals.errorStack = String(err.stack);
    // Sentry's Express integration has already seen this error; don't report it twice.
    res.locals.errorReachedHandler = true;

    if (res.headersSent) return;

    const { statusCode, message, errors } = resolveError(err);
    // Keep the original message for the Super Admin error log.
    if (statusCode >= 500) res.locals.errorMessage = err?.message || message;

    return sendError(res, message, statusCode, errors);
};

/** JSON 404 for unknown API routes (instead of Express's HTML "Cannot GET /x"). */
export const notFoundHandler = (_req: Request, res: Response) =>
    sendError(res, 'The page or resource you requested does not exist.', 404);

export default errorHandler;
