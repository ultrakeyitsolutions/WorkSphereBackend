import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { app } from '../src/app';
import { User } from '../src/modules/users/user.model';
import { Company } from '../src/modules/super-admin/companies/company.model';
import {
    generateAccessToken,
    generateStreamToken,
    verifyAccessToken,
    verifyUrlToken,
} from '../src/utils/tokens';
import { env } from '../src/config/env';
import { TokenRevocationService } from '../src/services/token-revocation.service';
import { SuperAdminStatusService } from '../src/services/super-admin-status.service';
import { isInlineSafeMime } from '../src/modules/files/file.service';
import { sendError } from '../src/utils/response';

vi.mock('../src/modules/audit-logs/audit-log.model', () => ({
    AuditLog: { create: vi.fn().mockResolvedValue({}) },
}));

const userId = new Types.ObjectId().toString();
const companyId = new Types.ObjectId().toString();
const fileId = new Types.ObjectId().toString();
const otherFileId = new Types.ObjectId().toString();
const basePayload = { userId, email: 'a@acme.test', role: 'EMPLOYEE', companyId };

describe('File stream tokens (no access token in URLs)', () => {
    it('a stream token opens only its own file', () => {
        const t = generateStreamToken(basePayload, fileId);
        expect(verifyUrlToken(t, fileId).userId).toBe(userId);
        expect(() => verifyUrlToken(t, otherFileId)).toThrow();
    });

    it('a stream token cannot be used as a login (Bearer) token', () => {
        const t = generateStreamToken(basePayload, fileId);
        expect(() => verifyAccessToken(t)).toThrow();
    });

    it('re-signing a decoded token keeps no old expiry', () => {
        const decoded = verifyAccessToken(generateAccessToken(basePayload));
        const t = generateStreamToken(decoded, fileId);
        const payload = jwt.decode(t) as any;
        expect(payload.scope).toBe('file-stream');
        expect(payload.exp - payload.iat).toBeGreaterThan(15 * 60);
    });

    it('tokens signed with another algorithm are refused', () => {
        const none = jwt.sign(basePayload, '', { algorithm: 'none' as any });
        expect(() => verifyAccessToken(none)).toThrow();
        const hs512 = jwt.sign(basePayload, env.JWT_ACCESS_SECRET, { algorithm: 'HS512' });
        expect(() => verifyAccessToken(hs512)).toThrow();
    });

    it('?token= is ignored on normal API routes', async () => {
        const token = generateAccessToken(basePayload);
        const res = await request(app).get(`/api/v1/company/profile?token=${token}`);
        expect(res.status).toBe(401);
    });
});

describe('Immediate token revocation', () => {
    it('refuses tokens issued before the cut-off and keeps newer ones', () => {
        const uid = new Types.ObjectId().toString();
        const nowSec = Math.floor(Date.now() / 1000);
        TokenRevocationService.revokeUserTokens(uid);
        expect(TokenRevocationService.isRevoked(uid, nowSec - 60)).toBe(true);
        expect(TokenRevocationService.isRevoked(uid, nowSec + 1)).toBe(false);
        expect(TokenRevocationService.isRevoked(new Types.ObjectId().toString(), nowSec - 60)).toBe(false);
    });

    it('authenticate answers 401 SESSION_REVOKED for a revoked token', async () => {
        const uid = new Types.ObjectId().toString();
        const old = jwt.sign({ ...basePayload, userId: uid, iat: Math.floor(Date.now() / 1000) - 120 }, env.JWT_ACCESS_SECRET);
        TokenRevocationService.revokeUserTokens(uid);
        const res = await request(app).get('/api/v1/company/profile').set('Authorization', `Bearer ${old}`);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('SESSION_REVOKED');
    });
});

describe('Super Admin account status', () => {
    beforeEach(() => vi.restoreAllMocks());

    const mockUser = (doc: any) =>
        vi.spyOn(User, 'findById').mockReturnValue({ populate: vi.fn().mockResolvedValue(doc) } as any);

    it('active Super Admin passes', async () => {
        mockUser({ _id: userId, isActive: true, status: 'ACTIVE', role: { name: 'SUPER_ADMIN' } });
        expect(await SuperAdminStatusService.getActive(userId)).not.toBeNull();
    });

    it('deactivated, suspended or missing Super Admin is refused', async () => {
        mockUser({ _id: userId, isActive: false, status: 'ACTIVE' });
        expect(await SuperAdminStatusService.getActive(userId)).toBeNull();
        mockUser({ _id: userId, isActive: true, status: 'SUSPENDED' });
        expect(await SuperAdminStatusService.getActive(userId)).toBeNull();
        mockUser(null);
        expect(await SuperAdminStatusService.getActive(userId)).toBeNull();
    });
});

describe('Uploaded files are only shown inline when safe', () => {
    it.each([
        ['image/png', true],
        ['image/jpeg', true],
        ['video/mp4', true],
        ['audio/mpeg', true],
        ['application/pdf', true],
        ['text/html', false],
        ['image/svg+xml', false],
        ['application/xml', false],
        ['application/javascript', false],
        ['', false],
        [undefined, false],
    ])('%s → inline %s', (mime, expected) => {
        expect(isInlineSafeMime(mime as any)).toBe(expected);
    });
});

describe('500 responses hide internal details in production', () => {
    const original = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
    afterEach(() => {
        process.env.NODE_ENV = original.NODE_ENV;
        process.env.VITEST = original.VITEST;
    });

    const fakeRes = () => {
        const res: any = { locals: {}, req: { method: 'GET', originalUrl: '/api/x?token=abc' } };
        res.status = vi.fn().mockReturnValue(res);
        res.json = vi.fn().mockReturnValue(res);
        return res;
    };

    it('replaces the message and keeps it for the error log', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.VITEST;
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = fakeRes();
        sendError(res, 'E11000 duplicate key error collection: users', 500, { code: 'DB', detail: 'secret' });
        const body = res.json.mock.calls[0][0];
        expect(body.message).toMatch(/^Something went wrong on our side/);
        expect(body.message).not.toContain('E11000');
        expect(body.errors).toEqual({ code: 'DB' });
        expect(res.locals.errorMessage).toContain('E11000');
        spy.mockRestore();
    });

    it('leaves 4xx messages unchanged', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.VITEST;
        const res = fakeRes();
        sendError(res, 'Email is required', 400);
        expect(res.json.mock.calls[0][0].message).toBe('Email is required');
    });
});

describe('Login does not reveal which emails exist', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('a suspended account with a WRONG password gets the generic answer', async () => {
        const argon2 = await import('argon2');
        const hash = await argon2.hash('right-password');
        vi.spyOn(User, 'findOne').mockReturnValue({
            populate: vi.fn().mockReturnThis(),
            then: (resolve: any) =>
                resolve({
                    _id: new Types.ObjectId(),
                    email: 'suspended@acme.test',
                    password: hash,
                    isActive: true,
                    status: 'SUSPENDED',
                    role: { name: 'EMPLOYEE' },
                }),
        } as any);
        vi.spyOn(Company, 'findById').mockResolvedValue(null as any);

        const res = await request(app)
            .post('/api/auth/login')
            .send({ email: 'suspended@acme.test', password: 'wrong-password' });

        expect(res.body.message).toBe('Invalid email or password');
        expect(JSON.stringify(res.body)).not.toMatch(/suspended/i);
    });
});
