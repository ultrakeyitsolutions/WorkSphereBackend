/**
 * What happens to a payment when the customer closes the window, tries twice, loses the network, or pays late.
 * Real Express app, isolated in-memory MongoDB and a fake Razorpay that remembers its payments.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe('payment follow-up', () => {
    let f: AccessFixture;
    let Plan: any, Subscription: any, Attempt: any, Event: any, Outbox: any, Notification: any;
    let payments: any, worker: any, Worker: any, webhooks: any, adapter: any, tokens: any, ownerToken: string, OutboxService: any;
    let n = 0;
    /** order id → the payments Razorpay knows */
    const bank = new Map<string, any[]>();
    let offline = false;

    const call = (token: string, method: 'get' | 'post' | 'patch', path: string, body?: object) => {
        const req = request(f.app)[method](`/api${path}`).set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    const plan = (over: any = {}) => {
        const code = `F${new Types.ObjectId().toHexString().slice(-10)}`.toUpperCase();
        return Plan.create({ name: code, code, description: 'Test plan', price: 999, currency: 'INR', billingCycle: 'MONTHLY', isActive: true, isArchived: false, ...over });
    };
    const customer = async (planId: unknown) => {
        const id = `${++n}${new Types.ObjectId().toHexString().slice(-6)}`;
        const email = `pay@s${id}.example`;
        const res = await request(f.app).post('/api/public/companies/register').set('X-Forwarded-For', `10.${n >> 8}.${n & 255}.7`).send({
            companyName: `Pay ${id}`, subdomain: `pay-${id}`, adminName: 'Pia Payer', adminEmail: email, adminPassword: PASSWORD, planId: String(planId),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        const { company, admin } = res.body.data;
        return { companyId: company.id as string, userId: admin.id as string, token: tokens.generateAccessToken({ userId: admin.id, email, role: 'COMPANY_ADMIN', companyId: company.id }) };
    };
    type Customer = Awaited<ReturnType<typeof customer>>;
    const checkout = async (c: Customer, planId: unknown, over: any = {}) =>
        (await payments.createPaymentAttempt({ companyId: c.companyId, actorId: c.userId, planId: String(planId), idempotencyKey: new Types.ObjectId().toHexString(), ...over })).attempt;
    const pay = (attempt: any, status = 'captured', over: any = {}) => {
        const p = { providerPaymentId: `pay_${new Types.ObjectId()}`, providerOrderId: attempt.providerOrderId, amount: attempt.amount, currency: 'INR', status, raw: {}, ...over };
        bank.get(attempt.providerOrderId)!.unshift(p);
        return p;
    };
    const event = async (eventType: string, p: any, over: any = {}) => {
        const doc = await Event.create({
            provider: 'RAZORPAY', providerEventId: `evt_${new Types.ObjectId()}`, eventType, status: 'RECEIVED', receivedAt: new Date(),
            payload: { payload: { payment: { entity: { id: p.providerPaymentId, order_id: p.providerOrderId, amount: p.amount, status: p.status, ...over } } } },
        });
        await webhooks.processEvent(doc);
        return doc;
    };
    const close = async (c: Customer, attempt: any) => (await call(c.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/close`, {})).body.data;
    const read = (attempt: any) => Attempt.findOne({ attemptId: attempt.attemptId }).lean();
    const sub = (c: Customer) => Subscription.findOne({ companyId: c.companyId }).lean();
    const age = (attempt: any, ms: number) =>
        Attempt.collection.updateOne({ attemptId: attempt.attemptId }, { $set: { createdAt: new Date(Date.now() - ms), nextReconcileAt: null } });

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ PaymentAttempt: Attempt } = await import('../src/modules/payments/models/payment-attempt.model'));
        ({ PaymentWebhookEvent: Event } = await import('../src/modules/payments/models/payment-webhook-event.model'));
        ({ PaymentOutboxJob: Outbox } = await import('../src/modules/payments/models/payment-outbox.model'));
        ({ PaymentOutboxService: OutboxService } = await import('../src/modules/payments/services/payment-outbox.service'));
        const notificationModule: any = await import('../src/modules/notifications/notification.model');
        Notification = notificationModule.Notification || notificationModule.default;
        const { RazorpayAdapter } = await import('../src/modules/payments/providers/razorpay.adapter');
        adapter = RazorpayAdapter.prototype;
        const guard = () => { if (offline) throw Object.assign(new Error('fetch failed'), { code: 'ENOTFOUND' }); };
        // The controllers use the real adapter class, so its network calls are the ones that are faked.
        vi.spyOn(adapter, 'createOrder').mockImplementation(async (p: any) => {
            guard();
            const providerOrderId = `order_${new Types.ObjectId()}`;
            bank.set(providerOrderId, []);
            return { providerOrderId, amount: p.amount, currency: p.currency, status: 'created', receipt: p.receipt, raw: {} };
        });
        vi.spyOn(adapter, 'fetchOrderPayments').mockImplementation(async (id: any) => { guard(); return [...(bank.get(id) ?? [])]; });
        vi.spyOn(adapter, 'fetchPayment').mockImplementation(async (id: any) => { guard(); return [...bank.values()].flat().find((p) => p.providerPaymentId === id); });
        vi.spyOn(adapter, 'verifyPaymentSignature').mockImplementation((p: any) => p.signature === 'good');
        const { PaymentService } = await import('../src/modules/payments/services/payment.service');
        payments = new PaymentService();
        ({ PaymentReconciliationWorker: Worker } = await import('../src/modules/payments/workers/payment-reconciliation.worker'));
        worker = new Worker(payments);
        const { PaymentWebhookWorker } = await import('../src/modules/payments/workers/payment-webhook.worker');
        webhooks = new PaymentWebhookWorker(payments);
        const { getMailTransporter } = await import('../src/config/mail');
        vi.spyOn(getMailTransporter() as any, 'sendMail').mockResolvedValue({ messageId: '<x@test>' });
        tokens = await import('../src/utils/tokens');
        const { User } = await import('../src/modules/users/user.model');
        const { Role } = await import('../src/modules/roles/role.model');
        const { hashPassword } = await import('../src/utils/password');
        const role: any = await Role.findOne({ name: 'SUPER_ADMIN' });
        const owner: any = await User.create({ name: 'Owner', email: 'owner@platform.example', password: await hashPassword(PASSWORD), role: role._id, platformRole: 'OWNER' } as any);
        ownerToken = tokens.generateAccessToken({ userId: String(owner._id), email: owner.email, role: 'SUPER_ADMIN' });
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => { offline = false; await Promise.all([Attempt.deleteMany({}), Outbox.deleteMany({})]); });

    describe('closing the Razorpay window', () => {
        it('shows Cancelled at once when nothing was paid, and a new try works', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            expect((await close(c, attempt)).status).toBe('CANCELLED');
            const history = (await call(c.token, 'get', '/v1/payments/company/payments')).body.data;
            expect(history.items.map((i: any) => i.state)).toEqual(['CANCELLED']);
            const again = await checkout(c, p._id);
            expect([again.state, again.attemptId !== attempt.attemptId]).toEqual(['PENDING', true]);
        });

        it('starts the plan when the customer paid just before closing', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            pay(attempt);
            expect((await close(c, attempt)).status).toBe('SUCCEEDED');
            expect((await sub(c)).status).toBe('ACTIVE');
        });

        it('shows Cancelled when a UPI app was opened but not paid, and stays so when Razorpay later reports it failed', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            const upi = pay(attempt, 'created');
            expect(await close(c, attempt)).toMatchObject({ status: 'CANCELLED', mayStillBePaid: true });
            upi.status = 'failed';
            await event('payment.failed', upi);
            expect((await read(attempt)).state).toBe('CANCELLED');
            expect(await Outbox.countDocuments({ 'payload.notificationType': 'PAYMENT_FAILED' })).toBe(0);
        });

        it('finishes an old open checkout when the company opens its payment list', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            await age(attempt, 40 * MINUTE);
            await call(c.token, 'get', '/v1/payments/company/payments');
            await vi.waitFor(async () => expect((await read(attempt)).state).toBe('CANCELLED'));
        });

        it('still starts the plan when the UPI request is approved after closing', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            const upi = pay(attempt, 'created');
            expect((await close(c, attempt)).status).toBe('CANCELLED');
            upi.status = 'captured';
            await Attempt.updateOne({ attemptId: attempt.attemptId }, { nextReconcileAt: new Date(Date.now() - 1) });
            await worker.reconcileBatch();
            expect((await read(attempt)).state).toBe('SUCCEEDED');
            expect((await sub(c)).status).toBe('ACTIVE');
        });

        it('does not call it cancelled while Razorpay cannot be reached', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            offline = true;
            expect((await close(c, attempt)).status).toBe('PENDING');
            offline = false;
            await Attempt.updateOne({ attemptId: attempt.attemptId }, { nextReconcileAt: new Date(Date.now() - 1) });
            await worker.reconcileBatch();
            expect((await read(attempt)).state).toBe('CANCELLED');
        });

        it('is refused for another company', async () => {
            const p = await plan(); const [a, b] = [await customer(p._id), await customer(p._id)];
            const attempt = await checkout(a, p._id);
            expect((await call(b.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/close`, {})).status).toBe(403);
            expect((await read(attempt)).state).toBe('PENDING');
        });
    });

    describe('money that was taken always counts', () => {
        it('starts the plan when a second try succeeds after a failed one (webhook and browser)', async () => {
            const p = await plan();
            for (const by of ['webhook', 'browser']) {
                const c = await customer(p._id);
                const attempt = await checkout(c, p._id);
                await event('payment.failed', pay(attempt, 'failed'), { error_code: 'BAD_REQUEST_ERROR', error_description: 'UPI PIN is wrong' });
                expect(await read(attempt)).toMatchObject({ state: 'FAILED', errorMessage: 'UPI PIN is wrong' });
                const second = pay(attempt);
                if (by === 'webhook') await event('payment.captured', second);
                else {
                    const res = await call(c.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/verify`, { providerPaymentId: second.providerPaymentId, providerOrderId: attempt.providerOrderId, providerSignature: 'good' });
                    expect([res.status, res.body.data?.status]).toEqual([200, 'SUCCEEDED']);
                }
                expect(await read(attempt)).toMatchObject({ state: 'SUCCEEDED', errorMessage: null });
                expect((await sub(c)).status).toBe('ACTIVE');
            }
        });

        it('a late "failed" event does not undo a paid plan', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            const [bad, good] = [pay(attempt, 'failed'), pay(attempt)];
            await event('payment.captured', good);
            await event('payment.failed', bad);
            expect((await read(attempt)).state).toBe('SUCCEEDED');
        });

        it('finds a paid checkout whose browser and webhook were both lost', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            pay(attempt);
            await age(attempt, 3 * MINUTE);
            expect(await worker.reconcileBatch()).toMatchObject({ succeeded: 1 });
            expect((await sub(c)).status).toBe('ACTIVE');
        });

        it('gives the time once when webhook, browser and follow-up job confirm together', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            const money = pay(attempt);
            const before = await sub(c);
            const body = { providerPaymentId: money.providerPaymentId, providerOrderId: attempt.providerOrderId, providerSignature: 'good' };
            await Promise.all([
                event('payment.captured', money),
                call(c.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/verify`, body),
                payments.reconcileAttempt(attempt.attemptId),
                payments.reconcileAttempt(attempt.attemptId),
            ]);
            await payments.startPaidPlan(await Attempt.findOne({ attemptId: attempt.attemptId }));
            const expected = new Date(before.currentPeriodEnd);
            expected.setMonth(expected.getMonth() + 1);
            expect(Math.abs(+(await sub(c)).currentPeriodEnd - +expected)).toBeLessThan(MINUTE);
        });

        it('starts the plan later when the database failed right after the payment', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            const spy = vi.spyOn(Subscription.prototype, 'save').mockRejectedValueOnce(new Error('connection lost'));
            await event('payment.captured', pay(attempt));
            spy.mockRestore();
            expect(await read(attempt)).toMatchObject({ state: 'SUCCEEDED', activationPending: true });
            expect((await sub(c)).status).toBe('TRIALING');
            await Attempt.updateOne({ attemptId: attempt.attemptId }, { confirmedAt: new Date(Date.now() - 2 * MINUTE) });
            expect(await worker.startPaidPlans()).toBe(1);
            expect((await sub(c)).status).toBe('ACTIVE');
            expect(await worker.startPaidPlans()).toBe(0);
        });

        it('leaves the plan alone and asks the platform team when the company had already paid', async () => {
            const [growth, big] = [await plan(), await plan({ price: 5000 })];
            const c = await customer(growth._id);
            const first = await checkout(c, growth._id);
            await close(c, first);
            const second = await checkout(c, big._id);
            await event('payment.captured', pay(second));
            await event('payment.captured', pay(first));
            expect(await read(first)).toMatchObject({ state: 'SUCCEEDED', metadata: { needsReview: 'PAID_TWICE' } });
            expect(String((await sub(c)).planId)).toBe(String(big._id));
            await vi.waitFor(async () => expect(await Notification.countDocuments({ title: 'A payment needs your decision' })).toBeGreaterThan(0));
        });

        it('does not start a plan by itself from a payment found days later', async () => {
            const p = await plan(); const c = await customer(p._id);
            const attempt = await checkout(c, p._id);
            pay(attempt);
            await age(attempt, 10 * DAY);
            await worker.reconcileBatch();
            expect(await read(attempt)).toMatchObject({ state: 'SUCCEEDED', metadata: { needsReview: 'PAID_LATE' } });
            expect((await sub(c)).status).toBe('TRIALING');
        });
    });

    it('refuses the proof of a different order', async () => {
        const p = await plan(); const c = await customer(p._id);
        const attempt = await checkout(c, p._id);
        const res = await call(c.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/verify`, { providerPaymentId: 'pay_other', providerOrderId: 'order_other', providerSignature: 'good' });
        expect(res.status).toBe(400);
        expect((await read(attempt)).state).toBe('PENDING');
    });

    it('says "confirming" instead of "paid" while the bank has not answered', async () => {
        const p = await plan(); const c = await customer(p._id);
        const attempt = await checkout(c, p._id);
        const slow = pay(attempt, 'created');
        const res = await call(c.token, 'post', `/v1/payments/attempts/${attempt.attemptId}/verify`, { providerPaymentId: slow.providerPaymentId, providerOrderId: attempt.providerOrderId, providerSignature: 'good' });
        expect([res.status, res.body.data.status]).toEqual([200, 'UNKNOWN']);
        await expect(checkout(c, p._id)).rejects.toThrow(/Do not pay again/);
    });

    it('closes checkouts nobody finished, and lets a customer come back to an open one', async () => {
        const p = await plan(); const c = await customer(p._id);
        const attempt = await checkout(c, p._id);
        await age(attempt, 5 * MINUTE);
        await worker.reconcileBatch();
        expect((await read(attempt)).state).toBe('PENDING');
        expect((await checkout(c, p._id)).attemptId).toBe(attempt.attemptId);
        await age(attempt, 40 * MINUTE);
        await worker.reconcileBatch();
        expect((await read(attempt)).state).toBe('CANCELLED');
    });

    it('lets a customer try again after Razorpay timed out while making the order', async () => {
        const p = await plan(); const c = await customer(p._id);
        adapter.createOrder.mockRejectedValueOnce(Object.assign(new Error('timed out'), { isTimeout: true }));
        expect((await checkout(c, p._id)).state).toBe('UNKNOWN');
        expect((await checkout(c, p._id)).state).toBe('PENDING');
    });

    it('asks Razorpay to capture the money automatically', async () => {
        const p = await plan(); const c = await customer(p._id);
        await checkout(c, p._id);
        expect(adapter.createOrder.mock.lastCall[0].autoCapture).toBe(true);
    });

    it('sends the waiting messages, but not "failed" to someone who then paid', async () => {
        const p = await plan(); const c = await customer(p._id);
        const attempt = await checkout(c, p._id);
        await event('payment.failed', pay(attempt, 'failed'));
        await event('payment.captured', pay(attempt));
        await Outbox.updateMany({}, { nextRunAt: new Date(Date.now() - 1) });
        await OutboxService.processPendingBatch(50, new Date(Date.now() - DAY));
        expect(await Outbox.countDocuments({ status: { $ne: 'COMPLETED' } })).toBe(0);
        const types = (await Notification.find({ companyId: c.companyId, recipientId: c.userId }).lean()).map((x: any) => x.type);
        expect(types).toContain('PAYMENT_SUCCESS');
        expect(types).not.toContain('PAYMENT_FAILED');
    });

    describe('editing a plan', () => {
        const edit = (id: unknown, body: object) => call(ownerToken, 'patch', `/super-admin/plans/${id}`, body);

        it('changes every detail', async () => {
            const p = await plan();
            const res = await edit(p._id, { name: `${p.name} Plus`, description: 'New words here', price: 1499, billingCycle: 'YEARLY', trialPeriodDays: 21 });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(await Plan.findById(p._id).lean()).toMatchObject({ name: `${p.name} Plus`, description: 'New words here', price: 1499, billingCycle: 'YEARLY', trialPeriodDays: 21, code: p.code });
        });

        it('refuses a name in use and leaving no default plan', async () => {
            const [a, b] = [await plan(), await plan({ isDefault: true })];
            expect((await edit(a._id, { name: b.name })).status).toBe(409);
            expect((await edit(b._id, { isDefault: false })).status).toBe(409);
        });

        it('keeps the credit of the price a company paid, not of the new price', async () => {
            const [small, big] = [await plan({ price: 1000 }), await plan({ price: 9000 })];
            const c = await customer(small._id);
            await event('payment.captured', pay(await checkout(c, small._id)));
            const credit = async () => (await payments.quote({ companyId: c.companyId, actorId: c.userId, planId: String(big._id), billingPolicy: 'PRORATED' })).credit;
            const before = await credit();
            expect(before).toBeGreaterThan(0);
            expect((await edit(small._id, { price: 4000 })).status).toBe(200);
            expect(Math.abs((await credit()) - before)).toBeLessThan(100);
            // A company from before this was recorded.
            await Plan.updateOne({ _id: small._id }, { price: 1000 });
            await Subscription.updateOne({ companyId: c.companyId }, { $unset: { paidPlanPrice: 1 } });
            await edit(small._id, { price: 4000 });
            expect(Math.abs((await credit()) - before)).toBeLessThan(100);
        });
    });
});
