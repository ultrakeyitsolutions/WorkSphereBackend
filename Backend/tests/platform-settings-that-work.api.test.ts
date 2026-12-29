/**
 * Settings that used to be shown or saved without any effect: free trial days, invoice GST,
 * automatic renewal, company security rules and the health status.
 * Real Express app, isolated in-memory MongoDB, and a fake Razorpay (nothing leaves this machine).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

describe('settings that take effect', () => {
    let f: AccessFixture;
    let env: any, Plan: any, Subscription: any, PaymentAttempt: any, CompanySettings: any, AuthSession: any, User: any, Company: any;
    let PaymentService: any, AutoPayService: any, PaymentWebhookWorker: any, SubscriptionLifecycleJob: any;
    let gateway: any, payments: any;
    let companyId: Types.ObjectId;

    const plan = (over: any = {}) => {
        const code = `P${new Types.ObjectId().toHexString().slice(-10)}`.toUpperCase();
        return Plan.create({ name: code, code, description: 'Test plan', price: 1180, currency: 'INR', billingCycle: 'MONTHLY', isActive: true, isArchived: false, ...over });
    };
    const subscription = () => Subscription.findOne({ companyId });
    const rules = (securityPolicies: any) =>
        CompanySettings.updateOne({ companyId }, { $set: Object.fromEntries(Object.entries(securityPolicies).map(([k, v]) => [`securityPolicies.${k}`, v])) }, { upsert: true });
    const buy = async (p: any, over: any = {}) => {
        const { attempt } = await payments.createPaymentAttempt({
            companyId: String(companyId), actorId: f.actors.admin.userId, planId: String(p._id), idempotencyKey: new Types.ObjectId().toHexString(), ...over,
        });
        await payments.confirmPaymentSuccess(attempt, { providerPaymentId: `pay_${attempt.attemptId}`, providerStatus: 'captured' });
        return PaymentAttempt.findOne({ attemptId: attempt.attemptId });
    };
    const renewal = () => PaymentAttempt.findOne({ kind: 'AUTOPAY_RENEWAL' });
    const endsIn = (days: number) => Subscription.updateOne({ companyId }, { $set: { currentPeriodEnd: new Date(Date.now() + days * DAY) } });

    beforeAll(async () => {
        process.env.RAZORPAY_AUTOPAY_ENABLED = 'true';
        f = await createAccessFixture();
        companyId = f.companyA._id as any;
        ({ env } = await import('../src/config/env'));
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ PaymentAttempt } = await import('../src/modules/payments/models/payment-attempt.model'));
        ({ CompanySettings } = await import('../src/modules/companyadmin/settings/company-settings.model'));
        ({ AuthSession } = await import('../src/modules/auth/session/auth-session.model'));
        ({ User } = await import('../src/modules/users/user.model'));
        ({ Company } = await import('../src/modules/super-admin/companies/company.model'));
        ({ PaymentService } = await import('../src/modules/payments/services/payment.service'));
        ({ AutoPayService } = await import('../src/modules/payments/services/autopay.service'));
        ({ PaymentWebhookWorker } = await import('../src/modules/payments/workers/payment-webhook.worker'));
        ({ SubscriptionLifecycleJob } = await import('../src/modules/super-admin/subscriptions/subscription-lifecycle.job'));
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    describe('free trial', () => {
        const register = async (planId: string) => {
            const { CompanyService } = await import('../src/modules/super-admin/companies/company.service');
            const n = new Types.ObjectId().toHexString();
            const res: any = await CompanyService.createWithAdmin({
                companyName: `Trial ${n}`, adminName: 'Tess Trial', adminEmail: `t${n}@trial.example`, adminPassword: 'Trial-Passw0rd!', planId,
            } as any);
            return Subscription.findOne({ companyId: res.company.id });
        };

        it('starts a trial that ends after the plan\'s trial days', async () => {
            const sub = await register(String((await plan({ trialPeriodDays: 14 }))._id));
            expect(sub.status).toBe('TRIALING');
            expect(Math.round((+sub.currentPeriodEnd - +sub.startedAt) / DAY)).toBe(14);
        });

        it('starts active without trial days, and on a free plan', async () => {
            const none = await register(String((await plan())._id));
            const free = await register(String((await plan({ price: 0, trialPeriodDays: 14 }))._id));
            for (const sub of [none, free]) {
                expect(sub.status).toBe('ACTIVE');
                expect((+sub.currentPeriodEnd - +sub.startedAt) / DAY).toBeGreaterThan(27);
            }
        });
    });

    describe('billing', () => {
        beforeEach(async () => {
            await Promise.all([Subscription.deleteMany({ companyId }), PaymentAttempt.deleteMany({})]);
            await Company.updateOne({ _id: companyId }, { $unset: { subscriptionId: 1 }, $set: { companyEmail: 'billing@access.example', companyPhone: '+91 98765 43210' } });
            let n = 0;
            gateway = {
                providerName: 'RAZORPAY', environment: 'test',
                createCustomer: vi.fn(async () => 'cust_1'),
                createOrder: vi.fn(async (p: any) => ({ providerOrderId: `order_${new Types.ObjectId()}`, amount: p.amount, currency: p.currency, status: 'created', receipt: p.receipt, raw: {} })),
                fetchPayment: vi.fn(async (id: string) => ({ providerPaymentId: id, status: 'captured', tokenId: 'token_1', email: 'payer@access.example', contact: '+919876543210', raw: {} })),
                fetchOrderPayments: vi.fn(async () => []),
                chargeToken: vi.fn(async () => ({ providerPaymentId: `pay_auto_${++n}` })),
                cancelToken: vi.fn(async () => undefined),
            };
            payments = new PaymentService(gateway);
        });

        it('keeps the free days left when the trial plan is bought early', async () => {
            const p = await plan({ trialPeriodDays: 14 });
            const trialEnd = new Date(Date.now() + 10 * DAY);
            await Subscription.create({ companyId, planId: p._id, status: 'TRIALING', startedAt: new Date(), currentPeriodStart: new Date(), currentPeriodEnd: trialEnd });
            await buy(p);
            const sub = await subscription();
            expect(sub.status).toBe('ACTIVE');
            expect((+sub.currentPeriodEnd - +trialEnd) / DAY).toBeGreaterThan(27);
        });

        it('shows no GST number and no tax until they are configured', async () => {
            const invoice = await payments.getInvoiceData((await buy(await plan())).attemptId);
            expect(invoice.seller.gstin).toBeNull();
            expect(invoice.tax).toBeNull();
            expect(invoice.totalAmount).toBe(1180);
        });

        it('splits the GST out of the price and keeps it on the invoice when the settings change', async () => {
            Object.assign(env, { BILLING_GSTIN: '29ABCDE1234F1Z5', BILLING_GST_RATE: 18 });
            const { attemptId } = await buy(await plan());
            Object.assign(env, { BILLING_GSTIN: '', BILLING_GST_RATE: 0 });
            const invoice = await payments.getInvoiceData(attemptId);
            expect(invoice.seller.gstin).toBe('29ABCDE1234F1Z5');
            expect(invoice.tax).toEqual({ ratePercent: 18, taxableAmount: 1000, taxAmount: 180 });
        });

        it('charges the approved mandate once per period and renews the subscription', async () => {
            await buy(await plan(), { isAutoPay: true, autoPayMethod: 'upi' });
            expect(gateway.createOrder.mock.calls[0][0].mandate).toMatchObject({ customerId: 'cust_1', method: 'upi', maxAmount: 118000 });
            expect((await subscription()).autoPay).toMatchObject({ enabled: true, tokenId: 'token_1', maxAmount: 118000 });

            expect(await AutoPayService.chargeDue(payments)).toBe(0); // a month left
            await endsIn(2);
            const before = (await subscription()).currentPeriodEnd;
            const runs = await Promise.all([AutoPayService.chargeDue(payments), AutoPayService.chargeDue(payments)]);
            await AutoPayService.chargeDue(payments);
            expect(runs[0] + runs[1]).toBe(1);
            expect(gateway.chargeToken).toHaveBeenCalledTimes(1);
            expect(gateway.chargeToken.mock.calls[0][0]).toMatchObject({ amount: 118000, tokenId: 'token_1', customerId: 'cust_1', method: 'upi', email: 'payer@access.example' });

            // Still pending after an hour: a manual payment would charge twice, and it is not given up on.
            await PaymentAttempt.collection.updateOne({ kind: 'AUTOPAY_RENEWAL' }, { $set: { createdAt: new Date(Date.now() - 30 * 60 * MINUTE) } });
            gateway.fetchPayment.mockImplementation(async (id: string) => ({ providerPaymentId: id, status: 'created', raw: {} }));
            await AutoPayService.reconcileInFlight(payments);
            expect((await renewal()).state).toBe('UNKNOWN');
            await expect(buy(await plan())).rejects.toThrow(/already being processed/);

            const attempt = await renewal();
            const event = { eventType: 'payment.captured', retryCount: 0, save: async () => {}, payload: { payload: { payment: { entity: { id: attempt.providerPaymentId, order_id: attempt.providerOrderId, amount: 118000, status: 'captured' } } } } } as any;
            await new PaymentWebhookWorker(payments).processEvent(event);
            expect(event.status).toBe('PROCESSED');
            const after = await subscription();
            expect((+after.currentPeriodEnd - +before) / DAY).toBeGreaterThan(27);
            expect(after.autoPay.enabled).toBe(true);
        });

        it('looks up a charge with an unknown outcome instead of sending it again', async () => {
            await buy(await plan(), { isAutoPay: true });
            await endsIn(2);
            gateway.chargeToken.mockRejectedValueOnce(Object.assign(new Error('timed out'), { isTimeout: true }));
            await AutoPayService.chargeDue(payments);
            await AutoPayService.chargeDue(payments);
            expect(gateway.chargeToken).toHaveBeenCalledTimes(1);
            gateway.fetchOrderPayments.mockResolvedValue([{ providerPaymentId: 'pay_found', status: 'captured', raw: {} }]);
            await AutoPayService.reconcileInFlight(payments);
            expect((await renewal()).state).toBe('SUCCEEDED');
        });

        it('retries when only the order failed, and stops when Razorpay refuses the charge', async () => {
            await buy(await plan(), { isAutoPay: true });
            await endsIn(2);
            gateway.createOrder.mockRejectedValueOnce(new Error('network'));
            expect(await AutoPayService.chargeDue(payments)).toBe(0);
            expect(await renewal()).toBeNull();
            gateway.chargeToken.mockRejectedValueOnce(Object.assign(new Error('mandate_cancelled'), { statusCode: 400, errorCode: 'BAD_REQUEST_ERROR' }));
            await AutoPayService.chargeDue(payments);
            await AutoPayService.chargeDue(payments);
            expect((await renewal()).state).toBe('FAILED');
            expect(gateway.chargeToken).toHaveBeenCalledTimes(1);
        });

        it('never charges more than was approved, or a plan the customer did not approve', async () => {
            const p = await plan();
            await buy(p, { isAutoPay: true });
            await endsIn(2);
            await Plan.updateOne({ _id: p._id }, { $set: { price: 1500 } });
            await AutoPayService.chargeDue(payments);
            expect((await renewal()).errorCode).toBe('MANDATE_LIMIT_EXCEEDED');

            await PaymentAttempt.deleteMany({ kind: 'AUTOPAY_RENEWAL' });
            await Subscription.updateOne({ companyId }, { $set: { planId: (await plan())._id } });
            await AutoPayService.chargeDue(payments);
            expect(await renewal()).toBeNull();
            expect(gateway.chargeToken).not.toHaveBeenCalled();
        });

        it('stops charging when turned off, when the mandate ends, or when another plan is bought without it', async () => {
            const p = await plan();
            await buy(p, { isAutoPay: true });
            const res = await f.as('admin', 'delete', '/company/billing/autopay');
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect((await subscription()).autoPay.enabled).toBe(false);
            expect((await f.as('member', 'delete', '/company/billing/autopay')).status).toBe(403);

            await buy(p, { isAutoPay: true });
            await AutoPayService.onMandateEnded('token_1');
            expect((await subscription()).autoPay.enabled).toBe(false);

            await buy(p, { isAutoPay: true });
            await buy(await plan({ price: 2000 }));
            expect((await subscription()).autoPay.enabled).toBe(false);
            await endsIn(1);
            await SubscriptionLifecycleJob.tick();
            expect(await renewal()).toBeNull();
        });

        it('does not take the choice while recurring payments are not activated', async () => {
            env.RAZORPAY_AUTOPAY_ENABLED = false;
            const attempt = await buy(await plan(), { isAutoPay: true });
            expect(attempt.isAutoPay).toBe(false);
            expect(gateway.createCustomer).not.toHaveBeenCalled();
            expect((await payments.getTenantBillingOverview(String(companyId))).autoPay).toMatchObject({ available: false, enabled: false });
            env.RAZORPAY_AUTOPAY_ENABLED = true;
        });
    });

    describe('company security rules', () => {
        const auth = (actor: 'admin' | 'member' | 'teamLead', method: 'get' | 'post', path: string, body?: object) =>
            request(f.app)[method](`/api${path}`).set('Authorization', `Bearer ${f.actors[actor].token}`).send(body);
        const refresh = (refreshToken: string) => request(f.app).post('/api/auth/refresh').send({ refreshToken });
        const login = async () => (await request(f.app).post('/api/auth/login').send({ email: f.actors.member.email, password: PASSWORD })).body.data;

        it('signs out a session that was unused for longer than the timeout', async () => {
            await rules({ sessionTimeoutMinutes: 60 });
            const idle = (minutes: number) => AuthSession.collection.updateMany({}, { $set: { lastUsedAt: new Date(Date.now() - minutes * MINUTE) } });
            const { refreshToken } = await login();
            await idle(50);
            const ok = await refresh(refreshToken);
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            await idle(90);
            expect((await refresh(ok.body.data.refreshToken)).status).toBeGreaterThanOrEqual(400);
            expect(await AuthSession.countDocuments({ revokedAt: null })).toBe(0);
        });

        it('refuses a new password that is shorter than the company allows', async () => {
            await rules({ minPasswordLength: 14 });
            const change = (newPassword: string) => auth('member', 'post', '/auth/change-password', { currentPassword: PASSWORD, newPassword });
            const short = await change('Short-Pw1!');
            expect(short.status).toBe(400);
            expect(short.body.message).toContain('14');
            expect((await change('Long-Enough-Pw1!')).status).toBe(200);
        });

        it('makes admins set up two-factor first, and leaves members alone', async () => {
            await rules({ enforceAdminMfa: true });
            const blocked = await f.as('admin', 'get', '/company/billing/overview');
            expect(blocked.status).toBe(403);
            expect(blocked.body.code).toBe('MFA_SETUP_REQUIRED');
            expect((await auth('admin', 'get', '/auth/mfa/status')).status).toBe(200);
            expect((await auth('teamLead', 'get', '/auth/sessions')).status).toBe(200);

            const signIn = await request(f.app).post('/api/auth/login').send({ email: f.actors.admin.email, password: PASSWORD });
            expect(signIn.body.data.user.mustSetupMfa).toBe(true);

            await User.updateOne({ _id: f.actors.admin.userId }, { $set: { mfaEnabled: true } });
            expect((await f.as('admin', 'get', '/company/billing/overview')).status).toBe(200);
            expect((await auth('admin', 'post', '/auth/mfa/disable', { code: '123456' })).status).toBe(403);
        });
    });

    it('reports what it measured instead of always "healthy"', async () => {
        const { SuperAdminSystemHealthService: Health } = await import('../src/modules/super-admin/system-health/system-health.service');
        const { ServerErrorLog } = await import('../src/modules/super-admin/system-health/server-error-log');
        // Redis is not reachable in this test, and many requests just failed.
        await ServerErrorLog.create({ fingerprint: 'x', hour: new Date(), method: 'GET', path: '/x', status: 500, count: 150, firstSeenAt: new Date(), lastSeenAt: new Date() });
        const health = await Health.getHealth();
        expect(health.services.api.status).toBe('UNHEALTHY');
        expect(health.services.authentication).toEqual({ status: 'DEGRADED', detail: 'Redis is not reachable' });
        expect(health.status).toBe('UNHEALTHY');
    });
});
