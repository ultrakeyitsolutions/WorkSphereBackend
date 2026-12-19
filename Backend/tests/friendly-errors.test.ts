import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendError } from '../src/utils/response';
import { toClientMessage, summarizeValidationErrors } from '../src/utils/friendly-error';
import { errorHandler } from '../src/middleware/error.middleware';
import { friendlyErrorResponses } from '../src/middleware/friendly-error-response.middleware';

const original = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };

const fakeRes = () => {
    const res: any = { locals: {}, statusCode: 200, headersSent: false, req: { method: 'GET', originalUrl: '/api/x' } };
    res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
    res.json = vi.fn().mockReturnValue(res);
    return res;
};

describe('User-friendly error responses (outside tests)', () => {
    beforeEach(() => {
        process.env.NODE_ENV = 'development';
        delete process.env.VITEST;
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        process.env.NODE_ENV = original.NODE_ENV;
        process.env.VITEST = original.VITEST;
        vi.restoreAllMocks();
    });

    it('keeps messages written for users', () => {
        expect(toClientMessage('Leave request not found', 404)).toBe('Leave request not found');
        expect(toClientMessage('Invalid or expired reset token', 400)).toBe('Invalid or expired reset token');
        expect(toClientMessage('Failed to fetch notifications', 500)).toBe('Failed to fetch notifications');
    });

    it('translates system errors on 4xx', () => {
        expect(toClientMessage('Cast to ObjectId failed for value "abc" (type string) at path "_id" for model "User"', 400))
            .toBe('The selected item is invalid or no longer exists.');
        expect(toClientMessage('E11000 duplicate key error collection: users index: email_1 dup key: { email: "a@b.c" }', 400))
            .toBe('Email already exists. Please use a different value.');
        expect(toClientMessage("Cannot read properties of undefined (reading 'companyId')", 400))
            .toBe('We could not process your request. Please check the details and try again.');
        expect(toClientMessage('User validation failed: firstName: Path `firstName` is required.', 400))
            .toBe('First name is required.');
    });

    it('hides system errors on 5xx, even in development', () => {
        const res = fakeRes();
        sendError(res, "TypeError: Cannot read properties of undefined (reading 'x')", 500);
        const body = res.json.mock.calls[0][0];
        expect(body.message).toBe('Something went wrong on our side. Please try again.');
        expect(body.message).not.toMatch(/ref|TypeError/);
        expect(body.reference).toMatch(/^[0-9a-f]{8}$/);
        expect(res.locals.errorMessage).toContain('TypeError');
    });

    it('names the fields for "Validation Error"', () => {
        const zodFormat = { _errors: [], body: { _errors: [], email: { _errors: ['Required'] }, password: { _errors: ['String must contain at least 8 character(s)'] } } };
        expect(summarizeValidationErrors(zodFormat)).toBe('Email is required. Password must contain at least 8 character(s).');
        const res = fakeRes();
        sendError(res, 'Validation Error', 422, zodFormat);
        const body = res.json.mock.calls[0][0];
        expect(body.message).toBe('Email is required. Password must contain at least 8 character(s).');
        expect(body.errors).toEqual(zodFormat);
    });

    it('maps Mongoose / Mongo errors in the global handler', () => {
        const res = fakeRes();
        errorHandler({ name: 'CastError', path: 'projectId', message: 'Cast to ObjectId failed' }, {} as any, res, vi.fn());
        expect(res.statusCode).toBe(400);
        expect(res.json.mock.calls[0][0].message).toBe('The value provided for Project is invalid.');

        const res2 = fakeRes();
        errorHandler({ code: 11000, keyValue: { employeeCode: 'E1' }, message: 'E11000 ...' }, {} as any, res2, vi.fn());
        expect(res2.statusCode).toBe(409);
        expect(res2.json.mock.calls[0][0].message).toBe('Employee code already exists. Please use a different value.');

        const res3 = fakeRes();
        errorHandler({ type: 'entity.parse.failed', status: 400, message: 'Unexpected token } in JSON at position 10' }, {} as any, res3, vi.fn());
        expect(res3.json.mock.calls[0][0].message).toBe('The request data is not in a valid format.');
    });

    it('cleans responses written directly with res.status().json()', () => {
        const res = fakeRes();
        const sent = res.json;
        friendlyErrorResponses(res.req, res, vi.fn());
        res.status(500).json({ success: false, message: 'Internal server error', error: 'MongoServerError: connection refused' });
        const body = sent.mock.calls[0][0];
        expect(body.message).toBe('Internal server error');
        expect(body.error).toBeUndefined();
        expect(body.reference).toMatch(/^[0-9a-f]{8}$/);

        const res2 = fakeRes();
        const sent2 = res2.json;
        friendlyErrorResponses(res2.req, res2, vi.fn());
        res2.status(400).json({ success: false, message: 'Cast to ObjectId failed for value "x" at path "_id"', stack: 'at foo (src/a.ts:1:1)' });
        expect(sent2.mock.calls[0][0]).toEqual({ success: false, message: 'The selected item is invalid or no longer exists.' });
    });
});
