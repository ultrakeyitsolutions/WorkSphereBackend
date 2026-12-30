/**
 * Choosing a plan at signup: pay first, pay later, and free plans with a day limit.
 * Real Express app, isolated in-memory MongoDB, a fake Razorpay and a mail transport that sends nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const DAY = 24 * 60 * 60 * 1000;

describe('choosing a plan at signup', () => {
    let f: AccessFixture;
    let env: any, Plan: any, Subscription: any, Company: any, Notification: any, PlatformSettings: any, Settings: any, Job: any, Entitlements: any, Trials: any;
    let payments: any, ownerToken: string, tokens: any;
    let n = 0;
    const sent: any[] = [];

    const call = (token: string | null, method: 'get' | 'post' | 'put', path: string, body?: object) => {
        const req = request(f.app)[method](`/api${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    const plan = (over: any = {}) => {
        const code = `S${new Types.ObjectId().toHexString().slice(-10)}`.toUpperCase();
        return Plan.create({ name: code, code, description: 'Test plan', price: 999, currency: 'INR', billingCycle: 'MONTHLY', isActive: true, isArchived: false, ...over });
    };
    const settings = (over: any) => call(ownerToken, 'put', '/superadmin/platform-settings/signup', { SIGNUP_MODE: 'OPEN', SIGNUP_VERIFY_EMAIL: false, ...over });
    const signup = async (planId?: unknown) => {
        const id = `${++n}${new Types.ObjectId().toHexString().slice(-6)}`;
        const email = `nina@s${id}.example`;
        const res = await request(f.app).post('/api/public/companies/register').set('X-Forwarded-For', `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`).send({
            companyName: `Signup ${id}`, subdomain: `signup-${id}`, adminName: 'Nina New', adminEmail: email, adminPassword: PASSWORD, ...(planId ? { planId: String(planId) } : {}),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        const { company, admin, billing } = res.body.data;
        const token = tokens.generateAccessToken({ userId: admin.id, email, role: 'COMPANY_ADMIN', companyId: company.id });
        return { companyId: company.id as string, userId: admin.id as string, email, token, billing };
    };
    type Signup = Awaited<ReturnType<typeof signup>>;
    const sub = (s: Signup) => Subscription.findOne({ companyId: s.companyId });
    const access = async (s: Signup) => (await call(s.token, 'get', '/v1/payments/company/access')).body.data;
    const write = (s: Signup) => call(s.token, 'post', '/v1/company/projects', {});
    const mails = (s: Signup) => sent.filter((m) => String(m.to).includes(s.email)).map((m) => String(m.subject));
    const buy = async (s: Signup, planId: unknown) => {
        const { attempt } = await payments.createPaymentAttempt({ companyId: s.companyId, actorId: s.userId, planId: String(planId), idempotencyKey: new Types.ObjectId().toHexString() });
        if (attempt.amount > 0) await payments.confirmPaymentSuccess(attempt, { providerPaymentId: `pay_${attempt.attemptId}`, providerStatus: 'captured' });
    };
    /** Moves the end of the free days into the past, the way time would. */
    const runOut = async (s: Signup) => {
        const doc = await sub(s);
        doc.currentPeriodEnd = new Date(Date.now() - 1000);
        await doc.save();
        Entitlements.invalidateCache(s.companyId);
    };

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ env } = await import('../src/config/env'));
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ Company } = await import('../src/modules/super-admin/companies/company.model'));
        ({ PlatformSettings } = await import('../src/modules/super-admin/platform-settings/platform-settings.model'));
        ({ PlatformSettingsService: Settings } = await import('../src/modules/super-admin/platform-settings/platform-settings.service'));
        ({ SubscriptionLifecycleJob: Job } = await import('../src/modules/super-admin/subscriptions/subscription-lifecycle.job'));
        ({ EntitlementService: Entitlements } = await import('../src/services/entitlement.service'));
        ({ TrialService: Trials } = await import('../src/modules/super-admin/subscriptions/trial.service'));
        const notificationModule: any = await import('../src/modules/notifications/notification.model');
        Notification = notificationModule.Notification || notificationModule.default;
        const { PaymentService } = await import('../src/modules/payments/services/payment.service');
        payments = new PaymentService({
            providerName: 'RAZORPAY', environment: 'test',
            createOrder: async (p: any) => ({ providerOrderId: `order_${new Types.ObjectId()}`, amount: p.amount, currency: p.currency, status: 'created', receipt: p.receipt, raw: {} }),
        } as any);
        const { getMailTransporter } = await import('../src/config/mail');
        vi.spyOn(getMailTransporter() as any, 'sendMail').mockImplementation(async (m: any) => { sent.push(m); return { messageId: `<${sent.length}@test>` }; });
        tokens = await import('../src/utils/tokens');
        const { User } = await import('../src/modules/users/user.model');
        const { Role } = await import('../src/modules/roles/role.model');
        const { hashPassword } = await import('../src/utils/password');
        const role: any = await Role.findOne({ name: 'SUPER_ADMIN' });
        const owner: any = await User.create({ name: 'Owner', email: 'owner@platform.example', password: await hashPassword(PASSWORD), role: role._id, platformRole: 'OWNER' } as any);
        ownerToken = tokens.generateAccessToken({ userId: String(owner._id), email: owner.email, role: 'SUPER_ADMIN' });
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => {
        await PlatformSettings.deleteMany({});
        await Settings.refresh();
        Object.assign(env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'secret_x' });
        await Plan.deleteMany({});
        sent.length = 0;
    });

    describe('pay later (toggle off)', () => {
        it('starts the chosen yearly plan for 7 days, not for a year', async () => {
            const p = await plan({ billingCycle: 'YEARLY', price: 9990 });
            const s = await signup(p._id);
            expect(s.billing).toMatchObject({ mode: 'PAY_LATER', planName: p.name, days: 7 });
            const doc = await sub(s);
            expect([doc.status, String(doc.planId)]).toEqual(['TRIALING', String(p._id)]);
            expect(Math.round((+doc.currentPeriodEnd - Date.now()) / DAY)).toBe(7);
            const open = await access(s);
            expect(open).toMatchObject({ mode: 'PAY_LATER', locked: false, daysLeft: 7 });
            expect(Math.round((+new Date(open.accessEndsAt) - +new Date(open.accessStartsAt)) / DAY)).toBe(7);
            expect((await write(s)).status).not.toBe(402);
        });

        it('uses the days of the plan, then the number in the settings', async () => {
            expect((await settings({ SIGNUP_PAY_LATER_DAYS: 3 })).status).toBe(200);
            expect((await signup((await plan({ trialPeriodDays: 14 }))._id)).billing.days).toBe(14);
            expect((await signup((await plan())._id)).billing.days).toBe(3);
        });

        describe('changing the days of a plan', () => {
            const edit = (p: any, body: object) => request(f.app).patch(`/api/super-admin/plans/${p._id}`).set('Authorization', `Bearer ${ownerToken}`).send(body);
            const count = async (p: any, days: number) => (await call(ownerToken, 'get', `/super-admin/plans/${p._id}/free-days?days=${days}`)).body.data.companies;
            /** As if the company had signed up some days ago. */
            const signedUp = async (s: Signup, daysAgo: number, total: number) => {
                const doc = await sub(s);
                doc.set({ currentPeriodStart: new Date(Date.now() - daysAgo * DAY), currentPeriodEnd: new Date(Date.now() + (total - daysAgo) * DAY) });
                await doc.save();
            };

            it('leaves companies already on the plan alone unless asked', async () => {
                const p = await plan({ trialPeriodDays: 14 });
                const s = await signup(p._id);
                expect((await edit(p, { trialPeriodDays: 2 })).body.data.companiesChanged).toBe(0);
                expect((await access(s)).daysLeft).toBe(14);
                expect((await signup(p._id)).billing.days).toBe(2);
            });

            it('gives them the new days when asked, also when the number was saved before', async () => {
                const p = await plan({ trialPeriodDays: 14 });
                const s = await signup(p._id);
                await edit(p, { trialPeriodDays: 2 });
                expect(await count(p, 2)).toBe(1);
                expect((await edit(p, { trialPeriodDays: 2, applyDaysToCurrent: true })).body.data.companiesChanged).toBe(1);
                expect(await access(s)).toMatchObject({ daysLeft: 2, locked: false });
                expect(+(await Company.findById(s.companyId)).signupAccessEndsAt).toBe(+(await sub(s)).currentPeriodEnd);
                expect(await count(p, 2)).toBe(0);
                expect(await count(p, 20)).toBe(1);
                await edit(p, { trialPeriodDays: 20, applyDaysToCurrent: true });
                expect((await access(s)).daysLeft).toBe(20);
            });

            it('never locks a company at once, and skips paid, locked and by-hand extended ones', async () => {
                const p = await plan({ trialPeriodDays: 14 });
                const [old, paid, locked, extended] = [await signup(p._id), await signup(p._id), await signup(p._id), await signup(p._id)];
                await signedUp(old, 5, 14);
                await buy(paid, p._id);
                await runOut(locked);
                await Trials.extend(extended.companyId, 5, String(new Types.ObjectId()));
                const before = [await sub(paid), await sub(locked), await sub(extended)].map((x) => +x.currentPeriodEnd);
                expect((await edit(p, { trialPeriodDays: 2, applyDaysToCurrent: true })).body.data.companiesChanged).toBe(1);
                expect(await access(old)).toMatchObject({ daysLeft: 1, locked: false });
                expect([await sub(paid), await sub(locked), await sub(extended)].map((x) => +x.currentPeriodEnd)).toEqual(before);
            });
        });

        it('tells the admin the plan and the date once, in the app and by email', async () => {
            const p = await plan();
            const s = await signup(p._id);
            await vi.waitFor(() => expect(mails(s).some((m) => m.startsWith(`${p.name} is on until`))).toBe(true));
            const mail = sent.find((m) => String(m.subject).startsWith(`${p.name} is on until`));
            expect(mail.html).toContain('Upgrade now');
            expect(decodeURIComponent(mail.html)).toContain('/companyadmin/pages/billing?renew=1');
            const inApp = await Notification.find({ companyId: s.companyId, title: /is on until/ }).lean();
            expect(inApp.map((x: any) => x.actionUrl)).toEqual(['/companyadmin/pages/billing?renew=1']);
            await Job.tick();
            expect(mails(s).filter((m) => /ends in 7 days/.test(m))).toEqual([]);
        });

        it('locks when the days are over, without grace, and unlocks on payment', async () => {
            const p = await plan();
            const s = await signup(p._id);
            await runOut(s);
            expect(await access(s)).toMatchObject({ locked: true, daysLeft: 0 });
            const refused = await write(s);
            expect([refused.status, refused.body.code]).toEqual([402, 'WORKSPACE_LOCKED']);
            // Paying stays possible.
            expect((await call(s.token, 'post', '/v1/company/billing/quote', {})).status).not.toBe(402);
            expect((await call(s.token, 'post', '/v1/payments/company/quote', {})).status).not.toBe(402);
            expect(Entitlements.validity(await sub(s)).valid).toBe(false);

            await Job.tick();
            expect((await sub(s)).status).toBe('PAST_DUE');
            expect(mails(s)).toContain('Your workspace is locked');

            await buy(s, p._id);
            const paid = await sub(s);
            expect([paid.status, paid.signupBilling]).toEqual(['ACTIVE', null]);
            expect((await Company.findById(s.companyId)).signupAccessEndsAt).toBeNull();
            expect((await write(s)).status).not.toBe(402);
            expect(await access(s)).toMatchObject({ mode: null, locked: false });
        });

        it('follows a trial that the platform team gives or extends', async () => {
            const p = await plan();
            const s = await signup(p._id);
            const actor = new Types.ObjectId().toHexString();
            await Trials.extend(s.companyId, 5, actor);
            expect((await access(s)).daysLeft).toBe(12);
            await runOut(s);
            await Job.tick();
            await Trials.start(s.companyId, String(p._id), 10, actor);
            expect(await access(s)).toMatchObject({ mode: null, locked: false });
        });
    });

    describe('pay first (toggle on)', () => {
        beforeEach(async () => { expect((await settings({ SIGNUP_REQUIRE_PAYMENT: true })).status).toBe(200); });

        it('keeps a paid plan locked until it is paid, even when it has free days', async () => {
            const p = await plan({ trialPeriodDays: 14 });
            const s = await signup(p._id);
            expect(s.billing).toMatchObject({ mode: 'PAY_FIRST', days: 0 });
            expect((await sub(s)).status).toBe('PENDING');
            expect((await write(s)).status).toBe(402);
            await vi.waitFor(() => expect(mails(s)).toContain(`Finish your payment for ${p.name}`));

            await buy(s, p._id);
            const paid = await sub(s);
            expect(paid.status).toBe('ACTIVE');
            expect((+paid.currentPeriodEnd - Date.now()) / DAY).toBeGreaterThan(27);
            expect((+paid.currentPeriodEnd - Date.now()) / DAY).toBeLessThan(32);
            expect((await write(s)).status).not.toBe(402);
        });

        it('lets the company take the free plan instead', async () => {
            const free = await plan({ price: 0, isDefault: true });
            const s = await signup((await plan())._id);
            expect((await access(s)).freePlan).toMatchObject({ id: String(free._id), days: null });
            await buy(s, free._id);
            expect(await access(s)).toMatchObject({ mode: null, locked: false });
            expect((await sub(s)).status).toBe('ACTIVE');
        });

        it('never asks for payment first when no plan was picked', async () => {
            await plan({ price: 0, isDefault: true });
            expect((await signup()).billing.mode).toBeNull();
            await Plan.deleteMany({});
            await plan({ isDefault: true });
            expect((await signup()).billing.mode).toBe('PAY_LATER');
        });

        it('changes new signups only', async () => {
            await settings({ SIGNUP_REQUIRE_PAYMENT: false });
            const s = await signup((await plan())._id);
            await settings({ SIGNUP_REQUIRE_PAYMENT: true });
            expect(await access(s)).toMatchObject({ mode: 'PAY_LATER', locked: false });
        });
    });

    it('limits a free plan with days to one use', async () => {
        const free = await plan({ price: 0, trialPeriodDays: 30, isDefault: true });
        const s = await signup(free._id);
        expect(s.billing).toMatchObject({ mode: 'FREE', days: 30 });
        await runOut(s);
        expect(await access(s)).toMatchObject({ mode: 'FREE', locked: true, freePlan: null });
        await expect(buy(s, free._id)).rejects.toThrow(/already used/);

        const other = await signup((await plan())._id);
        await runOut(other);
        await buy(other, free._id);
        expect(await access(other)).toMatchObject({ mode: 'FREE', locked: false, daysLeft: 30 });
    });

    it('starts the days again when a signup is approved late', async () => {
        await settings({ SIGNUP_MODE: 'APPROVAL' });
        const s = await signup((await plan())._id);
        await Subscription.updateOne({ companyId: s.companyId }, { $set: { currentPeriodStart: new Date(Date.now() - 8 * DAY), currentPeriodEnd: new Date(Date.now() - DAY), status: 'PAST_DUE' } });
        expect((await call(ownerToken, 'post', `/superadmin/signups/${s.companyId}/approve`, {})).status).toBe(200);
        expect((await sub(s)).status).toBe('TRIALING');
        expect(await access(s)).toMatchObject({ mode: 'PAY_LATER', locked: false, daysLeft: 7 });
    });

    it('shows on the pricing page what a new company gets', async () => {
        const paid = await plan();
        const free = await plan({ price: 0 });
        const shown = async () => Object.fromEntries((await call(null, 'get', '/public/companies/plans')).body.data.map((p: any) => [p._id, [p.payFirst, p.trialPeriodDays]]));
        expect(await shown()).toEqual({ [paid._id]: [false, 7], [free._id]: [false, 0] });
        await settings({ SIGNUP_REQUIRE_PAYMENT: true });
        expect(await shown()).toEqual({ [paid._id]: [true, 0], [free._id]: [false, 0] });
    });

    it('refuses a withdrawn plan, and the toggle without Razorpay keys', async () => {
        const gone = await plan({ isArchived: true });
        const res = await request(f.app).post('/api/public/companies/register').set('X-Forwarded-For', `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`).send({
            companyName: 'Gone', subdomain: 'gone-plan', adminName: 'Nina New', adminEmail: 'nina@gone.example', adminPassword: PASSWORD, planId: String(gone._id),
        });
        expect([res.status, res.body.code]).toEqual([400, 'PLAN_UNAVAILABLE']);
        Object.assign(env, { RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '' });
        expect((await settings({ SIGNUP_REQUIRE_PAYMENT: true })).status).toBe(400);
    });
});
