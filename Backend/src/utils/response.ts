import { Response } from 'express';
import { randomUUID } from 'crypto';
import { sanitizeErrorDetails, showInternalErrors, summarizeValidationErrors, toClientMessage } from './friendly-error';

export interface ApiResponse<T = any> {
    success: boolean;
    message: string;
    code?: string;
    data?: T;
    errors?: any;
}

export const sendSuccess = <T = any>(
    res: Response,
    message: string,
    data?: T,
    statusCode = 200
): Response<ApiResponse<T>> => {
    return res.status(statusCode).json({
        success: true,
        message,
        data,
    });
};

export const sendError = (
    res: Response,
    message: string,
    statusCode = 500,
    errors?: any,
    code?: string
): Response<ApiResponse<never>> => {
    // The client only ever sees a user-friendly message. The real one (database
    // errors, file paths, provider responses) stays in the server log and the
    // Super Admin error log, findable by the reference id sent with 5xx errors.
    let reference: string | undefined;
    if (!showInternalErrors()) {
        // "Validation Error" alone tells the user nothing: name the fields instead.
        const clientMessage = /^validation (error|failed)\.?$/i.test(String(message || '').trim()) && statusCode < 500
            ? summarizeValidationErrors(errors) || 'Some of the information provided is invalid. Please review it and try again.'
            : toClientMessage(message, statusCode);
        if (statusCode >= 500) {
            reference = randomUUID().slice(0, 8);
            (res.locals as any).errorMessage ||= message;
            const req: any = (res as any).req;
            console.error(`[Error ${reference}] ${req?.method || ''} ${String(req?.originalUrl || '').split('?')[0]}: ${message}`);
            const keptCode = code || (errors && typeof errors === 'object' && !Array.isArray(errors) ? errors.code : undefined);
            errors = keptCode ? { code: keptCode } : undefined;
        } else {
            errors = sanitizeErrorDetails(errors);
        }
        message = clientMessage;
    }

    const payload: ApiResponse<never> & { reference?: string } = {
        success: false,
        message,
    };
    if (reference) payload.reference = reference;

    const resolvedCode = code || (errors && typeof errors === 'object' && !Array.isArray(errors) ? errors.code : undefined);
    if (resolvedCode) {
        payload.code = resolvedCode;
    }

    if (errors !== undefined) {
        payload.errors = errors;
    }

    return res.status(statusCode).json(payload);
};
