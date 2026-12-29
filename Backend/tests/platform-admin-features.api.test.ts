/**
 * The superadmin area: platform settings, invoice numbers, maintenance mode, two-factor, staff roles,
 * trials, automatic payment retries and restoring a deleted company.
 * Real Express app, isolated in-memory MongoDB, and a fake Razorpay (nothing leaves this machine).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const DAY = 24 * 60 * 60 * 1000;
type Staff = 'OWNER' | 'SUPPORT' | 'FINANCE' | 'READ_ONLY';

describe('superadmin area', () => {
    let f: AccessFixture;
    let env: any, User: any, Role: any, Plan: any, Subscription: any, SubscriptionEvent: any, PaymentAttempt: any, Company: any;
    let PlatformSettings: any, PlatformSettingsService: any, AuthContextCache: any, PaymentService: any, AutoPayService: any;
    let hashed: string, tokenOf: (user: any) => string;
    const staff = {} as Record<Staff, { id: string; token: string }>;

    const call = (token: string | null, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => {
        const req = request(f.app)[method](`/api${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    const owner = (method: any, path: string, body?: object) => call(staff.OWNER.token, method, path, body);
    const addStaff = async (name: string, platformRole?: Staff, over: any = {}) => {
        const role = await Role.findOne({ name: 'SUPER_ADMIN' });
        const user = await User.create({ name, email: `${name.toLowerCase()}@platform.example`, password: hashed, role: role._id, platformRole, ...over });
        return { id: String(user._id), email: user.email, token: tokenOf(user) };
    };
    const plan = (over: any = {}) => {
        const code = `P${new Types.ObjectId().toHexString().slice(-10)}`.toUpperCase();
        return Plan.create({ name: code, code, description: 'Test plan', price: 1180, currency: 'INR', billingCycle: 'MONTHLY', isActive: true, isArchived: false, ...over });
    };

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ env } = await import('../src/config/env'));
        ({ User } = await import('../src/modules/users/user.model'));
        ({ Role } = await import('../src/modules/roles/role.model'));
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ SubscriptionEvent } = await import('../src/modules/super-admin/subscriptions/subscription-event.model'));
        ({ PaymentAttempt } = await import('../src/modules/payments/models/payment-attempt.model'));
        ({ Company } = await import('../src/modules/super-admin/companies/company.model'));
        ({ PlatformSettings } = await import('../src/modules/super-admin/platform-settings/platform-settings.model'));
        ({ PlatformSettingsService } = await import('../src/modules/super-admin/platform-settings/platform-settings.service'));
        ({ AuthContextCache } = await import('../src/services/auth-context-cache.service'));
        ({ PaymentService } = await import('../src/modules/payments/services/payment.service'));
        ({ AutoPayService } = await import('../src/modules/payments/services/autopay.service'));
        const { generateAccessToken } = await import('../src/utils/tokens');
        const { hashPassword } = await import('../src/utils/password');
        hashed = await hashPassword(PASSWORD);
        tokenOf = (u) => generateAccessToken({ userId: String(u._id), email: u.email, role: 'SUPER_ADMIN' });
        // The first account is like the one the seed makes: no platform role saved.
        staff.OWNER = await addStaff('Olive');
        staff.SUPPORT = await addStaff('Sam', 'SUPPORT');
        staff.FINANCE = await addStaff('Fran', 'FINANCE');
        staff.READ_ONLY = await addStaff('Robin', 'READ_ONLY');
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => {
        await PlatformSettings.deleteMany({});
        await PlatformSettingsService.refresh();
    });

    const billing = { BILLING_SELLER_NAME: 'Acme Ltd', BILLING_SELLER_ADDRESS: '1 Main Road', BILLING_GSTIN: '29ABCDE1234F1Z5', BILLING_GST_RATE: 18, invoicePrefix: 'WS/26-27/', invoiceNext: 7 };
    const general = { APP_NAME: '', SUPPORT_EMAIL: '', defaultPlanId: null, INVITATION_EXPIRES_DAYS: 3, RATE_LIMIT_MAX_AUTH: 2000, RATE_LIMIT_MAX_UNAUTH: 300 };

    describe('platform settings', () => {
        it('takes effect at once and goes back to .env when nothing is saved', async () => {
            const before = env.INVITATION_EXPIRES_DAYS;
            expect((await owner('put', '/superadmin/platform-settings/general', general)).status).toBe(200);
            expect(env.INVITATION_EXPIRES_DAYS).toBe(3);
            await PlatformSettings.deleteMany({});
            await PlatformSettingsService.refresh();
            expect(env.INVITATION_EXPIRES_DAYS).toBe(before);
        });

        it('refuses wrong values', async () => {
            const bad = [{ BILLING_GSTIN: '123' }, { BILLING_GST_RATE: 0 }, { invoicePrefix: 'TOO-LONG-PREFIX' }, { invoicePrefix: 'ABCDEFGH10', invoiceNext: 9_999_999 }, { BILLING_SELLER_NAME: '' }];
            for (const b of bad) expect((await owner('put', '/superadmin/platform-settings/billing', { ...billing, ...b })).status, JSON.stringify(b)).toBe(400);
            expect((await owner('put', '/superadmin/platform-settings/general', { ...general, JWT_ACCESS_SECRET: 'x' })).status).toBe(400);
            expect((await owner('put', '/superadmin/platform-settings/general', { ...general, APP_NAME: 'a" <x@y.z>' })).status).toBe(400);
        });

        it('numbers invoices one after the other and never goes back', async () => {
            const companyId = String(f.companyB._id);
            const payments = new PaymentService({
                providerName: 'RAZORPAY', environment: 'test', fetchPayment: vi.fn(),
                createOrder: async (p: any) => ({ providerOrderId: `order_${new Types.ObjectId()}`, amount: p.amount, currency: p.currency, status: 'created', receipt: p.receipt, raw: {} }),
            } as any);
            const p = await plan();
            const pay = async () => {
                await Subscription.deleteMany({ companyId });
                const { attempt } = await payments.createPaymentAttempt({ companyId, actorId: f.actors.otherAdmin.userId, planId: String(p._id), idempotencyKey: new Types.ObjectId().toHexString() } as any);
                await payments.confirmPaymentSuccess(attempt, { providerPaymentId: `pay_${attempt.attemptId}`, providerStatus: 'captured' });
                return attempt.attemptId;
            };
            const old = await pay();
            await PaymentAttempt.updateOne({ attemptId: old }, { $set: { confirmedAt: new Date(Date.now() - DAY) } });

            expect((await owner('put', '/superadmin/platform-settings/billing', billing)).status).toBe(200);
            const [a, b] = [await pay(), await pay()];
            const invoice = await payments.getInvoiceData(a);
            expect(invoice).toMatchObject({ invoiceNumber: 'WS/26-27/00007', seller: { name: 'Acme Ltd', gstin: billing.BILLING_GSTIN } });
            expect((await payments.getInvoiceData(a)).invoiceNumber).toBe('WS/26-27/00007');
            expect((await payments.getInvoiceData(b)).invoiceNumber).toBe('WS/26-27/00008');
            // Paid before the series existed: it keeps its old number.
            expect((await payments.getInvoiceData(old)).invoiceNumber).toMatch(/^INV-/);

            expect((await owner('put', '/superadmin/platform-settings/billing', billing)).status).toBe(409);
            expect((await owner('put', '/superadmin/platform-settings/billing', { ...billing, invoiceNext: 9 })).status).toBe(200);
            expect((await owner('put', '/superadmin/platform-settings/billing', { ...billing, invoicePrefix: 'NEW-', invoiceNext: 1 })).status).toBe(200);
            const taken = await Promise.all(Array.from({ length: 5 }, () => PlatformSettingsService.takeInvoiceNumber(new Date())));
            expect(new Set(taken).size).toBe(5);
        });
    });

    describe('maintenance mode', () => {
        it('pauses changes for customers, not reading, signing in or the superadmin', async () => {
            const token = f.actors.admin.token;
            expect((await call(token, 'get', '/public/platform-status')).body.data.maintenance.enabled).toBe(false);
            expect((await owner('put', '/superadmin/platform-settings/maintenance', { enabled: true, message: 'Back at 10', until: null })).status).toBe(200);

            const write = await call(token, 'put', '/v1/company/settings', {});
            expect(write.status).toBe(503);
            expect(write.body).toMatchObject({ code: 'MAINTENANCE_MODE', message: 'Back at 10' });
            const read = await call(token, 'get', '/v1/company/profile');
            expect(read.status).toBe(200);
            expect(read.headers['x-maintenance']).toBe('1');
            expect((await call(null, 'get', '/public/platform-status')).body.data.maintenance).toMatchObject({ enabled: true, message: 'Back at 10' });
            expect((await call(null, 'post', '/auth/login', { email: f.actors.admin.email, password: PASSWORD })).status).toBe(200);
            const jwt = (await import('jsonwebtoken')).default;
            const expired = jwt.sign({ userId: staff.OWNER.id, role: 'SUPER_ADMIN', exp: 1 }, env.JWT_ACCESS_SECRET);
            expect((await call(expired, 'put', '/superadmin/platform-settings/general', general)).status).toBe(401); // the app renews it
            for (const path of ['/payments/webhooks/razorpay', '/v1/payments/attempts/att_1/verify']) {
                expect((await call(token, 'post', path, {})).status, path).not.toBe(503);
            }

            expect((await owner('put', '/superadmin/platform-settings/maintenance', { enabled: false, message: '', until: null })).status).toBe(200);
            const after = await call(token, 'put', '/v1/company/settings', {});
            expect(after.status).not.toBe(503);
            expect(after.headers['x-maintenance']).toBeUndefined();
        });

        it('refuses an end that has passed', async () => {
            const res = await owner('put', '/superadmin/platform-settings/maintenance', { enabled: true, message: '', until: new Date(Date.now() - DAY).toISOString() });
            expect(res.status).toBe(400);
        });
    });

    describe('two-factor for superadmins', () => {
        it('allows only the setup until it is on, and then can not be turned off', async () => {
            const { token, id, email } = await addStaff('Newton', 'OWNER');
            env.SUPER_ADMIN_MFA_REQUIRED = true;
            try {
                const blocked = await call(token, 'get', '/superadmin/overview/summary');
                expect([blocked.status, blocked.body.code]).toEqual([403, 'MFA_SETUP_REQUIRED']);
                expect((await call(token, 'get', '/auth/mfa/status')).status).toBe(200);
                const login = await call(null, 'post', '/auth/login', { email, password: PASSWORD });
                expect(login.body.data.user).toMatchObject({ mustSetupMfa: true, platformRole: 'OWNER' });

                await User.updateOne({ _id: id }, { $set: { mfaEnabled: true } });
                AuthContextCache.invalidateUser?.(id);
                expect((await call(token, 'get', '/superadmin/overview/summary')).status).toBe(200);
                const off = await call(token, 'post', '/auth/mfa/disable', { code: '123456' });
                expect(off.status).toBe(403);
            } finally {
                env.SUPER_ADMIN_MFA_REQUIRED = false;
            }
        });
    });

    describe('team and roles', () => {
        const id = new Types.ObjectId().toHexString();
        // [method, path, who gets past the role check]
        const matrix: [any, string, Staff[]][] = [
            ['get', '/superadmin/companies', ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY']],
            ['get', '/v1/super-admin/users', ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY']],
            ['get', `/superadmin/companies/${id}/export`, ['OWNER']],
            ['delete', `/super-admin/companies/${id}`, ['OWNER']],
            ['post', `/super-admin/companies/${id}/restore`, ['OWNER']],
            ['patch', `/super-admin/companies/${id}/suspend`, ['OWNER']],
            ['post', `/super-admin/companies/${id}/subscription/trial/extend`, ['OWNER', 'FINANCE']],
            ['get', '/v1/super-admin/payments/export', ['OWNER', 'FINANCE']],
            ['post', `/superadmin/users/${id}/logout-all`, ['OWNER', 'SUPPORT']],
            ['post', `/superadmin/users/${id}/move`, ['OWNER']],
            ['put', '/superadmin/platform-settings/maintenance', ['OWNER']],
            ['put', '/superadmin/platform-settings/billing', ['OWNER', 'FINANCE']],
            ['get', '/superadmin/team', ['OWNER']],
            ['post', '/superadmin/team', ['OWNER']],
            ['get', '/v1/company/members', ['OWNER']],
            ['get', '/SuperAdmin/Team/', ['OWNER']],
            ['get', '/public/api/superadmin/team', ['OWNER']],
        ];

        it('limits each role, whatever spelling of the address is used', async () => {
            for (const [method, path, allowed] of matrix) {
                for (const role of ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'] as Staff[]) {
                    const res = path.startsWith('/public/api')
                        ? await request(f.app).get(path).set('Authorization', `Bearer ${staff[role].token}`)
                        : await call(staff[role].token, method, path, method === 'get' ? undefined : {});
                    expect(res.body.code === 'PLATFORM_ROLE_DENIED', `${role} ${method} ${path} → ${res.status}`).toBe(!allowed.includes(role));
                }
            }
        });

        it('adds a member who must choose a password, and applies a role change at once', async () => {
            const add = await owner('post', '/superadmin/team', { name: 'Tara Team', email: 'Tara@platform.example', platformRole: 'READ_ONLY' });
            expect(add.status).toBe(201);
            const { member, temporaryPassword } = add.body.data;
            const login = await call(null, 'post', '/auth/login', { email: member.email, password: temporaryPassword });
            const token = login.body.data.accessToken || login.body.data.token || login.body.data.tokens?.accessToken;
            expect(login.body.data.user).toMatchObject({ mustChangePassword: true, platformRole: 'READ_ONLY' });
            expect((await call(token, 'get', '/superadmin/companies')).body.code).toBe('PASSWORD_CHANGE_REQUIRED');
            expect((await owner('post', '/superadmin/team', { name: 'Again', email: member.email, platformRole: 'OWNER' })).status).toBe(409);

            const read = staff.READ_ONLY;
            expect((await owner('patch', `/superadmin/team/${read.id}`, { platformRole: 'FINANCE' })).status).toBe(200);
            expect((await call(read.token, 'get', '/superadmin/platform-settings')).status).toBe(200);
            expect((await owner('patch', `/superadmin/team/${read.id}`, { platformRole: 'READ_ONLY' })).status).toBe(200);
            expect((await call(read.token, 'get', '/superadmin/platform-settings')).status).toBe(403);
        });

        it('keeps an owner: nobody changes their own access, and only platform accounts can be changed here', async () => {
            expect((await owner('patch', `/superadmin/team/${staff.OWNER.id}`, { isActive: false })).status).toBe(400);
            expect((await owner('patch', `/superadmin/team/${f.actors.admin.userId}`, { platformRole: 'OWNER' })).status).toBe(404);
        });

        it('deactivates and resets access', async () => {
            const m = await addStaff('Leaver', 'SUPPORT', { mfaEnabled: true });
            const reset = await owner('post', `/superadmin/team/${m.id}/reset-access`);
            expect(reset.body.data.member.mfaEnabled).toBe(false);
            expect(reset.body.data.temporaryPassword).toHaveLength(14);
            expect((await owner('patch', `/superadmin/team/${m.id}`, { isActive: false })).body.data.isActive).toBe(false);
            expect((await call(m.token, 'get', '/superadmin/companies')).status).toBeGreaterThanOrEqual(401);
        });

        it('does not let support take over a platform account', async () => {
            const res = await call(staff.SUPPORT.token, 'post', `/superadmin/users/${staff.OWNER.id}/reset-password`, {});
            expect(res.status).toBe(403);
            expect((await call(staff.SUPPORT.token, 'patch', `/superadmin/users/${staff.OWNER.id}`, { email: 'x@y.example' })).status).toBe(403);
            const { AccountRecoveryRequest } = await import('../src/modules/auth/recovery/account-recovery.model');
            await AccountRecoveryRequest.collection.insertOne({ requestId: 'req-owner', status: 'PENDING', userId: new Types.ObjectId(staff.OWNER.id) } as any);
            expect((await call(staff.SUPPORT.token, 'post', '/v1/superadmin/account-recovery-requests/req-owner/approve', { adminReason: 'please' })).status).toBe(403);
            expect((await call(staff.SUPPORT.token, 'post', `/superadmin/users/${f.actors.outsider.userId}/logout-all`, {})).status).toBe(200);
        });
    });

    describe('trials', () => {
        let companyId: string, paid: any;
        const trial = (action: string, body: object) => owner('post', `/super-admin/companies/${companyId}/subscription/trial/${action}`, body);
        const sub = () => Subscription.findOne({ companyId });
        beforeEach(async () => {
            companyId = String(f.companyB._id);
            paid = await plan();
            await Subscription.deleteMany({ companyId });
            await SubscriptionEvent.deleteMany({ companyId });
        });

        it('starts, extends, converts and keeps a history', async () => {
            expect((await trial('start', { planId: String(paid._id), days: 14 })).status).toBe(200);
            const started = await sub();
            expect(started.status).toBe('TRIALING');
            expect(Math.round((+started.currentPeriodEnd - Date.now()) / DAY)).toBe(14);
            expect((await trial('start', { planId: String(paid._id), days: 14 })).status).toBe(409);

            expect((await trial('extend', { days: 7 })).status).toBe(200);
            expect((+(await sub()).currentPeriodEnd - +started.currentPeriodEnd) / DAY).toBe(7);

            expect((await trial('convert', { note: 'Bank transfer 42' })).status).toBe(200);
            const now = await sub();
            expect(now.status).toBe('ACTIVE');
            expect((+now.currentPeriodEnd - Date.now()) / DAY).toBeGreaterThan(27);
            const types = (await SubscriptionEvent.find({ companyId }).sort({ createdAt: 1 })).map((e: any) => e.type);
            expect(types).toEqual(['TRIAL_STARTED', 'TRIAL_EXTENDED', 'TRIAL_CONVERTED']);
        });

        it('ends a trial now, and refuses what makes no sense', async () => {
            expect((await trial('extend', { days: 7 })).status).toBe(400); // no trial
            const free = await plan({ price: 0 });
            expect((await trial('start', { planId: String(free._id), days: 14 })).status).toBe(400);
            expect((await trial('start', { planId: String(paid._id), days: 0 })).status).toBe(422);
            await trial('start', { planId: String(paid._id), days: 14 });
            expect((await trial('end', {})).status).toBe(200);
            expect((await sub()).status).toBe('EXPIRED');
            expect((await call(f.actors.otherAdmin.token, 'get', '/v1/company/profile')).status).toBe(200);
            await Subscription.updateOne({ companyId }, { $set: { status: 'ACTIVE', currentPeriodEnd: new Date(Date.now() + DAY) } });
            expect((await trial('start', { planId: String(paid._id), days: 14 })).status).toBe(409); // would replace a paid plan
        });
    });

    describe('automatic payment retries', () => {
        let gateway: any, payments: any, companyId: string, orderPayments: any[];
        const tries = () => PaymentAttempt.find({ companyId, kind: 'AUTOPAY_RENEWAL' }).sort({ createdAt: 1 });
        /** Lets `hours` pass for everything already recorded. */
        const wait = async (hours: number) => {
            for (const t of await tries()) await PaymentAttempt.collection.updateOne({ _id: t._id }, { $set: { updatedAt: new Date(+t.updatedAt - hours * 3_600_000) } });
        };
        beforeEach(async () => {
            companyId = String(f.companyB._id);
            env.RAZORPAY_AUTOPAY_ENABLED = true;
            orderPayments = [{ status: 'failed' }];
            await Promise.all([Subscription.deleteMany({ companyId }), PaymentAttempt.deleteMany({ companyId })]);
            const p = await plan();
            await Subscription.create({
                companyId, planId: p._id, status: 'ACTIVE', startedAt: new Date(), currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 2 * DAY),
                autoPay: { enabled: true, planId: p._id, method: 'card', maxAmount: 118000, customerId: 'cust_1', tokenId: 'token_1', authPaymentId: 'pay_1', authorizedBy: f.actors.otherAdmin.userId, authorizedAt: new Date() },
            });
            gateway = {
                providerName: 'RAZORPAY', environment: 'test',
                createOrder: vi.fn(async (o: any) => ({ providerOrderId: `order_${new Types.ObjectId()}`, amount: o.amount, currency: o.currency, status: 'created', receipt: o.receipt, raw: {} })),
                fetchPayment: vi.fn(async (id: string) => ({ providerPaymentId: id, status: 'captured', email: 'a@b.example', contact: '+919876543210', raw: {} })),
                fetchOrderPayments: vi.fn(async () => [...orderPayments]),
                chargeToken: vi.fn(async () => { throw Object.assign(new Error('Card declined'), { statusCode: 400, errorCode: 'BAD_REQUEST_ERROR' }); }),
            };
            payments = new PaymentService(gateway);
        });

        it('tries again a day later, three times at most', async () => {
            await AutoPayService.chargeDue(payments);
            await AutoPayService.chargeDue(payments);
            expect(gateway.chargeToken).toHaveBeenCalledTimes(1);
            for (const expected of [2, 3, 3]) {
                await wait(25);
                await Promise.all([AutoPayService.chargeDue(payments), AutoPayService.chargeDue(payments)]);
                expect(gateway.chargeToken).toHaveBeenCalledTimes(expected);
            }
            expect(await tries()).toHaveLength(3);
        });

        it('never charges again while an earlier try may still take the money', async () => {
            await AutoPayService.chargeDue(payments);
            await wait(25);
            for (const status of ['captured', 'authorized', 'created']) {
                orderPayments = [{ status: 'failed' }, { status }];
                await AutoPayService.chargeDue(payments);
            }
            gateway.fetchOrderPayments.mockRejectedValueOnce(new Error('timeout'));
            await AutoPayService.chargeDue(payments);
            expect(gateway.chargeToken).toHaveBeenCalledTimes(1);
        });
    });

    describe('restoring a deleted company', () => {
        it('brings the company and its members back', async () => {
            const id = String(f.companyB._id);
            expect((await owner('delete', `/super-admin/companies/${id}`)).status).toBe(200);
            const list = await owner('get', '/superadmin/companies?status=DELETED');
            const items = list.body.data.companies;
            expect(items.find((c: any) => c.id === id)).toMatchObject({ purgeAt: null, deletedAt: expect.any(String) });

            expect((await owner('post', `/super-admin/companies/${id}/restore`)).status).toBe(200);
            const company = await Company.findById(id);
            expect([company.status, company.isActive, company.deletedAt ?? null]).toEqual(['ACTIVE', true, null]);
            const login = await call(null, 'post', '/auth/login', { email: f.actors.otherAdmin.email, password: PASSWORD });
            expect(login.status).toBe(200);
            expect((await owner('post', `/super-admin/companies/${id}/restore`)).status).toBe(404);
        });

        it('keeps a suspension, and refuses when the data was erased', async () => {
            const make = (over: any) => Company.create({ name: 'Gone', slug: `gone-${new Types.ObjectId()}`, tenantId: String(new Types.ObjectId()), companyEmail: 'g@one.example', status: 'DELETED', isActive: false, deletedAt: new Date(), ...over });
            const suspended = await make({ suspendedAt: new Date() });
            expect((await owner('post', `/super-admin/companies/${suspended._id}/restore`)).body.data.company.status).toBe('SUSPENDED');
            const erased = await make({ purgedAt: new Date() });
            expect((await owner('post', `/super-admin/companies/${erased._id}/restore`)).status).toBe(409);
        });

        it('activating a deleted company\'s admin does not bring the company back', async () => {
            const id = String(f.companyA._id);
            await Company.updateOne({ _id: id }, { $set: { status: 'DELETED', isActive: false, deletedAt: new Date() } });
            await owner('patch', `/superadmin/users/${f.actors.admin.userId}/status`, { status: 'ACTIVE' });
            expect((await Company.findById(id)).status).toBe('DELETED');
        });
    });
});
