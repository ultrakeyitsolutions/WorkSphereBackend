/**
 * The superadmin's daily tools: support tickets, company exceptions, coupons, payment events, emails,
 * background jobs, backups, signup control, audit log export and retention, and IP rules.
 * Real Express app, isolated in-memory MongoDB, a fake Razorpay and a mail transport that sends nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const DAY = 24 * 60 * 60 * 1000;
type Staff = 'OWNER' | 'SUPPORT' | 'FINANCE' | 'READ_ONLY';

describe('superadmin daily tools', () => {
    let f: AccessFixture;
    let env: any, User: any, Role: any, Plan: any, PlanFeature: any, Feature: any, Subscription: any, PaymentAttempt: any, Company: any;
    let PlatformSettings: any, PlatformSettingsService: any, PaymentService: any, EntitlementService: any, EmailLog: any, AuditLog: any;
    let transporter: any, companyA: string, companyB: string;
    const staff = {} as Record<Staff, { id: string; token: string; email: string }>;
    const sent: any[] = [];

    const call = (token: string | null, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object, ip?: string) => {
        const req = request(f.app)[method](`/api${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        if (ip) req.set('X-Forwarded-For', ip);
        return body ? req.send(body) : req;
    };
    const owner = (method: any, path: string, body?: object, ip?: string) => call(staff.OWNER.token, method, path, body, ip);
    const mailTo = (to: string) => sent.filter((m) => String(m.to).includes(to)).at(-1);

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ env } = await import('../src/config/env'));
        ({ User } = await import('../src/modules/users/user.model'));
        ({ Role } = await import('../src/modules/roles/role.model'));
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ PlanFeature } = await import('../src/modules/super-admin/plan-features/plan-features.model'));
        ({ Feature } = await import('../src/modules/super-admin/features/features.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ PaymentAttempt } = await import('../src/modules/payments/models/payment-attempt.model'));
        ({ Company } = await import('../src/modules/super-admin/companies/company.model'));
        ({ PlatformSettings } = await import('../src/modules/super-admin/platform-settings/platform-settings.model'));
        ({ PlatformSettingsService } = await import('../src/modules/super-admin/platform-settings/platform-settings.service'));
        ({ PaymentService } = await import('../src/modules/payments/services/payment.service'));
        ({ EntitlementService } = await import('../src/services/entitlement.service'));
        ({ EmailLog } = await import('../src/modules/emails/email-log.model'));
        ({ AuditLog } = await import('../src/modules/audit-logs/audit-log.model'));
        const { getMailTransporter } = await import('../src/config/mail');
        transporter = getMailTransporter();
        vi.spyOn(transporter, 'sendMail').mockImplementation(async (m: any) => { sent.push(m); return { messageId: `<${sent.length}@test>` }; });
        const { generateAccessToken } = await import('../src/utils/tokens');
        const { hashPassword } = await import('../src/utils/password');
        const password = await hashPassword(PASSWORD);
        const role = await Role.findOne({ name: 'SUPER_ADMIN' });
        for (const name of ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'] as Staff[]) {
            const u = await User.create({ name, email: `${name.toLowerCase()}@platform.example`, password, role: role._id, platformRole: name });
            staff[name] = { id: String(u._id), email: u.email, token: generateAccessToken({ userId: String(u._id), email: u.email, role: 'SUPER_ADMIN' }) };
        }
        companyA = String(f.companyA._id);
        companyB = String(f.companyB._id);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => {
        await PlatformSettings.deleteMany({});
        await PlatformSettingsService.refresh();
        sent.length = 0;
    });

    it('lets each platform role do its own part only', async () => {
        const id = new Types.ObjectId().toHexString();
        const all: Staff[] = ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'];
        const matrix: [any, string, Staff[]][] = [
            ...['coupons', 'webhook-events', 'jobs', 'signups', 'backups', 'emails/log', 'emails/templates', 'support-tickets', 'audit/logs', `companies/${id}/feature-overrides`]
                .map((p) => ['get', `/superadmin/${p}`, all] as [any, string, Staff[]]),
            ['get', '/superadmin/audit/logs/export', ['OWNER']],
            ['post', `/superadmin/support-tickets/${id}/messages`, ['OWNER', 'SUPPORT']],
            ['post', `/superadmin/signups/${id}/approve`, ['OWNER', 'SUPPORT']],
            ['post', '/superadmin/coupons', ['OWNER', 'FINANCE']],
            ['post', `/superadmin/webhook-events/${id}/retry`, ['OWNER', 'FINANCE']],
            ['put', `/superadmin/companies/${id}/feature-overrides/${id}`, ['OWNER', 'FINANCE']],
            ['post', '/superadmin/jobs/APPROVALS/run', ['OWNER']],
            ['put', '/superadmin/emails/templates/signup-code', ['OWNER']],
            ['post', '/superadmin/backups', ['OWNER']],
            ['put', '/superadmin/platform-settings/ip-rules', ['OWNER']],
            ['put', '/superadmin/platform-settings/signup', ['OWNER']],
        ];
        for (const [method, path, allowed] of matrix) {
            for (const role of all) {
                const res = await call(staff[role].token, method, path, method === 'get' ? undefined : {});
                expect(res.status, `${role} ${method} ${path}`).not.toBe(500);
                expect(res.body.code === 'PLATFORM_ROLE_DENIED', `${role} ${method} ${path} → ${res.status}`).toBe(!allowed.includes(role));
            }
            expect((await call(f.actors.admin.token, method, path, method === 'get' ? undefined : {})).status, `company admin ${path}`).toBe(403);
        }
    });

    describe('support tickets', () => {
        const create = (token: string, over = {}) => call(token, 'post', '/company/support-tickets', { subject: 'Cannot export', message: 'The button does nothing', ...over });

        it('goes from question to answer, and keeps notes and other companies apart', async () => {
            const made = await create(f.actors.admin.token, { priority: 'URGENT' });
            expect(made.status, JSON.stringify(made.body)).toBe(201);
            const { id, number } = made.body.data;
            expect((await create(f.actors.member.token)).status).toBe(403);

            const list = await call(staff.SUPPORT.token, 'get', `/superadmin/support-tickets?search=%23${number}`);
            expect(list.body.data.items).toHaveLength(1);
            expect(list.body.data.items[0]).toMatchObject({ id, unread: true, priority: 'URGENT', assigneeName: null });
            await call(staff.READ_ONLY.token, 'get', `/superadmin/support-tickets/${id}`);
            expect((await owner('get', '/superadmin/support-tickets')).body.data.items[0].unread).toBe(true);

            const path = `/superadmin/support-tickets/${id}`;
            expect((await call(staff.SUPPORT.token, 'post', `${path}/messages`, { message: 'secret note', internal: true })).status).toBe(201);
            const answer = await call(staff.SUPPORT.token, 'post', `${path}/messages`, { message: 'Fixed, please try', resolve: true });
            expect(answer.body.data).toMatchObject({ status: 'RESOLVED', assigneeId: staff.SUPPORT.id });
            await vi.waitFor(() => expect(mailTo(f.actors.admin.email)?.text).toContain('Fixed, please try'));

            const { SupportTicket } = await import('../src/modules/support-tickets/support-ticket.model');
            const { withoutInternalNotes } = await import('../src/modules/super-admin/companies/company-data.service');
            expect(JSON.stringify(withoutInternalNotes('SupportTicket', await SupportTicket.find({ companyId: companyA }).lean()))).not.toContain('secret note');
            const mine = await call(f.actors.admin.token, 'get', `/company/support-tickets/${id}`);
            expect(mine.body.data.messages.map((m: any) => m.body)).toEqual(['The button does nothing', 'Fixed, please try']);
            expect(mine.body.data.messages[1].authorName).toBe('UWorkSphere');
            const { generateAccessToken } = await import('../src/utils/tokens');
            const other = generateAccessToken({ userId: f.actors.otherAdmin.userId, email: f.actors.otherAdmin.email, role: 'COMPANY_ADMIN', companyId: companyB, tenantId: 'tenant-access-b', tenantSlug: 'access-b' });
            expect((await call(other, 'get', `/company/support-tickets/${id}`)).status).toBe(404);
            expect((await call(other, 'post', `/company/support-tickets/${id}/messages`, { message: 'hi' })).status).toBe(404);

            expect((await call(f.actors.admin.token, 'post', `/company/support-tickets/${id}/messages`, { message: 'Still broken' })).body.data.status).toBe('OPEN');
            expect((await call(f.actors.admin.token, 'post', `/company/support-tickets/${id}/close`, {})).body.data.status).toBe('CLOSED');
            expect((await call(f.actors.admin.token, 'post', `/company/support-tickets/${id}/messages`, { message: 'Again' })).status).toBe(409);
        });

        it('can only be given to people who answer tickets', async () => {
            const { id } = (await create(f.actors.admin.token)).body.data;
            expect((await owner('patch', `/superadmin/support-tickets/${id}`, { assigneeId: staff.FINANCE.id })).status).toBe(400);
            expect((await owner('patch', `/superadmin/support-tickets/${id}`, { assigneeId: staff.SUPPORT.id, priority: 'LOW' })).body.data).toMatchObject({ assigneeId: staff.SUPPORT.id, priority: 'LOW' });
        });
    });

    describe('company exceptions', () => {
        it('adds to a limit, gives and takes a feature, and ends by itself', async () => {
            const limit = await Feature.findOne({ type: 'LIMIT', isActive: true });
            const flag = await Feature.findOne({ type: { $ne: 'LIMIT' }, isActive: true });
            const plan = await Plan.create({ name: 'Small', code: 'SMALLX', description: 'x', price: 100, currency: 'INR', billingCycle: 'MONTHLY', isActive: true });
            await PlanFeature.create({ planId: plan._id, featureId: limit._id, enabled: true, limitType: 'LIMITED', value: 5 });
            const before = (await Subscription.findOne({ companyId: companyB })).planId;
            await Subscription.updateOne({ companyId: companyB }, { $set: { planId: plan._id } });
            EntitlementService.clearCache?.();
            EntitlementService.invalidateCompany?.(companyB);
            const base = `/superadmin/companies/${companyB}/feature-overrides`;
            const now = async (key: string) => (await EntitlementService.getEffectiveEntitlements(companyB)).features[key];
            try {
                const added = await owner('put', `${base}/${limit._id}`, { mode: 'EXTRA', extra: 10, note: 'Big customer' });
                expect(added.status, JSON.stringify(added.body)).toBe(200);
                expect(added.body.data.features.find((x: any) => x.key === limit.key)).toMatchObject({ plan: { value: 5 }, now: { value: 15 }, override: { mode: 'EXTRA', note: 'Big customer' } });
                expect(await now(limit.key)).toMatchObject({ enabled: true, value: 15 });

                expect((await owner('put', `${base}/${flag._id}`, { mode: 'EXTRA', extra: 1 })).status).toBe(400);
                expect((await now(flag.key))?.enabled).toBeFalsy();
                await owner('put', `${base}/${flag._id}`, { mode: 'INCLUDE' });
                expect((await now(flag.key)).enabled).toBe(true);

                await owner('put', `${base}/${limit._id}`, { mode: 'EXCLUDE' });
                expect((await now(limit.key)).enabled).toBe(false);
                await owner('delete', `${base}/${limit._id}`);
                expect((await now(limit.key)).value).toBe(5);

                expect((await owner('put', `${base}/${flag._id}`, { mode: 'INCLUDE', expiresAt: new Date(Date.now() - DAY).toISOString() })).status).toBe(400);
                const { FeatureOverride } = await import('../src/modules/super-admin/feature-overrides/feature-override.model');
                await FeatureOverride.updateOne({ companyId: companyB, featureId: flag._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
                const { applyOverride, readCompanyOverrides } = await import('../src/modules/super-admin/feature-overrides/apply-override');
                expect(applyOverride(null, (await readCompanyOverrides(companyB)).get(String(flag._id)) as any)).toBeNull();
            } finally {
                await Subscription.updateOne({ companyId: companyB }, { $set: { planId: before } });
            }
        });
    });

    describe('coupons', () => {
        let payments: any, plan: any;
        const pay = (couponCode?: string, companyId = companyB, over = {}) =>
            payments.createPaymentAttempt({ companyId, actorId: f.actors.otherAdmin.userId, planId: String(plan._id), idempotencyKey: new Types.ObjectId().toHexString(), couponCode, ...over });
        const add = (code: string, over: any = {}) => owner('post', '/superadmin/coupons', { code, percentOff: 25, ...over });

        beforeAll(async () => {
            await (await import('../src/modules/super-admin/coupons/coupon.model')).Coupon.createIndexes();
            payments = new PaymentService({
                providerName: 'RAZORPAY', environment: 'test', fetchPayment: vi.fn(),
                createOrder: async (p: any) => ({ providerOrderId: `order_${new Types.ObjectId()}`, amount: p.amount, currency: p.currency, status: 'created', receipt: p.receipt, raw: {} }),
            } as any);
            plan = await Plan.create({ name: 'Coupon plan', code: 'COUPONPLAN', description: 'x', price: 1000, currency: 'INR', billingCycle: 'MONTHLY', isActive: true, isArchived: false });
        });
        beforeEach(async () => {
            await Subscription.deleteMany({ companyId: companyB });
            await PaymentAttempt.deleteMany({});
        });

        it('takes the discount off the payment, once per company, and shows it on the invoice', async () => {
            expect((await add('welcome25')).status).toBe(201);
            expect((await add('WELCOME25')).status).toBe(409);
            const { attempt } = await pay('Welcome25');
            expect(attempt.amount).toBe(75_000);
            await payments.confirmPaymentSuccess(attempt, { providerPaymentId: 'pay_c1', providerStatus: 'captured' });
            expect(JSON.stringify(await payments.getInvoiceData(attempt.attemptId))).toContain('WELCOME25');
            await Subscription.deleteMany({ companyId: companyB });
            await expect(pay('WELCOME25')).rejects.toThrow(/already used/);
            const row = (await owner('get', '/superadmin/coupons')).body.data.find((c: any) => c.code === 'WELCOME25');
            expect(row).toMatchObject({ uses: 1, totalDiscount: 250, status: 'ACTIVE' });
            expect((await owner('delete', `/superadmin/coupons/${row.id}`)).status).toBe(409);
            expect((await owner('patch', `/superadmin/coupons/${row.id}`, { isActive: false })).status).toBe(200);
            await expect(pay('WELCOME25')).rejects.toThrow(/not valid/);
        });

        it('starts the plan when the coupon covers everything', async () => {
            await add('FREE100', { percentOff: 100 });
            await pay('FREE100');
            expect(await Subscription.findOne({ companyId: companyB })).toMatchObject({ status: 'ACTIVE', planId: plan._id });
        });

        it('keeps to its limits: number of uses, dates and plans', async () => {
            await add('ONLYONE', { maxUses: 1 });
            await pay('ONLYONE'); // open checkout holds the place
            await expect(pay('ONLYONE', String(new Types.ObjectId()))).rejects.toThrow();
            await add('LATER', { startsAt: new Date(Date.now() + DAY).toISOString() });
            await expect(pay('LATER')).rejects.toThrow(/not valid/);
            await add('OTHERPLAN', { planIds: [String((await Plan.findOne({ code: 'ENTERPRISE' }))._id)] });
            await expect(pay('OTHERPLAN')).rejects.toThrow(/does not apply/);
            for (const bad of [{ amountOff: 5 }, { percentOff: 101 }, { code: 'a b' }, { expiresAt: new Date(Date.now() - DAY).toISOString() }]) {
                expect((await add('BADONE', bad)).status, JSON.stringify(bad)).toBe(400);
            }
        });

        it('quotes a price without starting a checkout', async () => {
            await add('QUOTE10', { percentOff: null, amountOff: 100 });
            const count = await PaymentAttempt.countDocuments({});
            const { generateAccessToken } = await import('../src/utils/tokens');
            const token = generateAccessToken({ userId: f.actors.otherAdmin.userId, email: f.actors.otherAdmin.email, role: 'COMPANY_ADMIN', companyId: companyB, tenantId: 'tenant-access-b', tenantSlug: 'access-b' });
            const res = await call(token, 'post', '/company/billing/quote', { planId: String(plan._id), couponCode: 'quote10' });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(JSON.stringify(res.body.data)).toContain('QUOTE10');
            expect(await PaymentAttempt.countDocuments({})).toBe(count);
            expect((await call(token, 'post', '/company/billing/quote', { planId: String(plan._id), couponCode: 'NOPE' })).status).toBe(400);
        });
    });

    describe('payment events', () => {
        let Event: any;
        const event = (over: any = {}) => Event.create({
            providerEventId: `evt_${new Types.ObjectId()}`, eventType: 'payment.captured', receivedAt: new Date(),
            payload: { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', order_id: 'order_x', amount: 5000, currency: 'INR' } } } }, ...over,
        });
        beforeAll(async () => { ({ PaymentWebhookEvent: Event } = await import('../src/modules/payments/models/payment-webhook-event.model')); });

        it('lists failed events with the reason, and tries one again', async () => {
            const e = await event({ status: 'FAILED', processingError: 'Payment not found', retryCount: 5 });
            await event({ status: 'PROCESSED' });
            const list = (await owner('get', '/superadmin/webhook-events?status=failed')).body.data;
            expect(list.failed).toBe(1);
            expect(list.items).toEqual([expect.objectContaining({ id: String(e._id), error: 'Payment not found', paymentId: 'pay_x', amount: 50, canRetry: true })]);
            const again = await owner('post', `/superadmin/webhook-events/${e._id}/retry`);
            expect(again.status, JSON.stringify(again.body)).toBe(200);
            expect(again.body.data.status).not.toBe('PROCESSING');
            const forged = await request(f.app).post('/api/payments/webhooks/razorpay').set('X-Razorpay-Signature', 'forged').send({ event: 'payment.captured' });
            expect(forged.status).toBe(400);
            await vi.waitFor(async () => expect((await owner('get', '/superadmin/webhook-events')).body.data.refusedLast7Days).toBe(1));
            const done = await Event.findOne({ status: 'PROCESSED' });
            expect((await owner('post', `/superadmin/webhook-events/${done._id}/retry`)).status).toBe(409);
        });

        it('retries by itself only what is recent and waiting', async () => {
            await Event.deleteMany({});
            const old = (ms: number) => new Date(Date.now() - ms);
            const add = async (receivedAt: Date, status = 'RECEIVED') => { const e = await event({ receivedAt, status }); await Event.collection.updateOne({ _id: e._id }, { $set: { updatedAt: receivedAt } }); return String(e._id); };
            const due = await add(old(5 * 60_000));
            const stuck = await add(old(30 * 60_000), 'PROCESSING');
            await add(old(1000));
            await add(old(2 * DAY));
            const tried: string[] = [];
            const { PaymentWebhookRetryJob } = await import('../src/modules/payments/workers/payment-webhook-retry.job');
            await PaymentWebhookRetryJob.tick(Date.now() + 61_000 * 0, { processEvent: async (e: any) => { tried.push(String(e._id)); return true; } } as any);
            expect(tried).toEqual([due]); // the stuck one was only just released
            await PaymentWebhookRetryJob.tick(Date.now() + 61_000, { processEvent: async (e: any) => { tried.push(String(e._id)); return true; } } as any);
            expect(tried).toContain(stuck);
        });
    });

    describe('emails', () => {
        it('uses the edited text, refuses a useless one, and logs what was sent', async () => {
            const path = '/superadmin/emails/templates/signup-code';
            expect((await owner('put', path, { subject: 'Hi', body: 'No code here' })).status).toBe(400);
            expect((await owner('put', path, { subject: 'Hi', body: '{{code}} {{nonsense}}' })).status).toBe(400);
            expect((await owner('put', path, { subject: 'Your key', body: 'Use {{code}} <b>now</b>' })).status).toBe(200);
            await call(null, 'post', '/public/companies/email-code', { email: 'new@signup.example' });
            const mail = mailTo('new@signup.example');
            expect(mail.subject).toBe('Your key');
            expect(mail.text).toMatch(/Use \d{6}/);
            expect(mail.html).not.toContain('<b>now</b>');
            await vi.waitFor(async () => expect((await owner('get', '/superadmin/emails/log?search=new@signup')).body.data.items[0]).toMatchObject({ status: 'SENT', category: 'signup-code', subject: 'Your key' }));
            expect(JSON.stringify(await EmailLog.find({ to: 'new@signup.example' }).lean())).not.toMatch(/Use \d{6}/);

            const reset = await owner('delete', path);
            expect(reset.body.data.find((t: any) => t.key === 'signup-code').customised).toBe(false);
        });

        it('records a failed delivery with the reason', async () => {
            transporter.sendMail.mockRejectedValueOnce(new Error('mailbox full'));
            const res = await owner('post', '/superadmin/emails/templates/signup-code/test', { subject: 'S', body: '{{code}}' });
            expect(res.status).toBe(502);
            await vi.waitFor(async () => {
                const log = (await owner('get', '/superadmin/emails/log?status=failed')).body.data;
                expect(log.items[0]).toMatchObject({ to: staff.OWNER.email, error: expect.stringContaining('mailbox full') });
                expect(log.failedToday).toBe(1);
            });
        });

        it('every built-in email can be shown with example values', async () => {
            for (const t of (await owner('get', '/superadmin/emails/templates')).body.data) {
                const res = await owner('post', `/superadmin/emails/templates/${t.key}/preview`, { subject: t.subject, body: t.body });
                expect(res.status, `${t.key} ${JSON.stringify(res.body)}`).toBe(200);
                expect(res.body.data.html, t.key).not.toContain('{{');
            }
        });
    });

    describe('background jobs', () => {
        it('shows the last run and failures, and runs on request', async () => {
            const { JobMonitorService } = await import('../src/modules/super-admin/jobs/job-monitor.service');
            const { withHeartbeat } = await import('../src/utils/heartbeat');
            const job = async (key: string) => (await owner('get', '/superadmin/jobs')).body.data.find((j: any) => j.key === key);
            await (await import('../src/modules/super-admin/jobs/job-status.model')).JobStatus.deleteMany({});
            JobMonitorService.listen();
            expect((await job('APPROVALS')).status).toBe('NEVER_RAN');
            await withHeartbeat('APPROVALS', Promise.reject(new Error('no database'))).catch(() => {});
            await vi.waitFor(async () => expect(await job('APPROVALS')).toMatchObject({ status: 'FAILED', lastError: 'no database', failuresInARow: 1 }));
            expect((await owner('post', '/superadmin/jobs/APPROVALS/run', {})).body.data.find((j: any) => j.key === 'APPROVALS').status).toBe('REQUESTED');
            expect(await JobMonitorService.runRequested()).toBe(1);
            await vi.waitFor(async () => expect(await job('APPROVALS')).toMatchObject({ status: 'OK', failuresInARow: 0, runs: 2, failures: 1 }));
            expect((await owner('post', '/superadmin/jobs/COMPANY_PURGE/run', {})).status).toBe(400); // switched off
            expect((await owner('post', '/superadmin/jobs/NOPE/run', {})).status).toBe(404);
        });
    });

    describe('backups', () => {
        it('shows what the backup job reports', async () => {
            const report = (token: string | null, body: object) => {
                const r = request(f.app).post('/api/public/backup-reports');
                if (token) r.set('X-Backup-Token', token);
                return r.send(body);
            };
            const status = async () => (await owner('get', '/superadmin/backups')).body.data;
            expect((await status()).backup.state).toBe('NONE');
            expect((await report('x', { kind: 'BACKUP' })).status).toBe(404);
            env.BACKUP_REPORT_TOKEN = 'a-long-backup-token';
            try {
                expect((await report('wrong', { kind: 'BACKUP' })).status).toBe(401);
                expect((await report('a-long-backup-token', { kind: 'BACKUP', at: new Date(Date.now() - 3 * DAY).toISOString() })).status).toBe(201);
                expect((await status()).backup.state).toBe('OLD');
                expect((await report('a-long-backup-token', { kind: 'BACKUP', sizeBytes: 5 })).status).toBe(201);
                expect((await status()).backup).toMatchObject({ state: 'OK', last: { source: 'AUTOMATIC', sizeBytes: 5 } });
                await owner('post', '/superadmin/backups', { kind: 'RESTORE_TEST', ok: false, note: 'Disk full' });
                expect((await status()).restoreTest).toMatchObject({ state: 'FAILED', last: { note: 'Disk full', source: 'MANUAL' } });
            } finally {
                env.BACKUP_REPORT_TOKEN = '';
            }
        });
    });

    describe('signup control', () => {
        const signup = (n: string, over = {}) => call(null, 'post', '/public/companies/register', {
            companyName: `New ${n}`, subdomain: `new-${n}`, adminName: 'Nina New', adminEmail: `nina@${n}.example`, adminPassword: PASSWORD, ...over,
        });
        const set = (SIGNUP_MODE: string, SIGNUP_VERIFY_EMAIL = false) => owner('put', '/superadmin/platform-settings/signup', { SIGNUP_MODE, SIGNUP_VERIFY_EMAIL });
        const login = (n: string) => call(null, 'post', '/auth/login', { email: `nina@${n}.example`, password: PASSWORD });

        it('can be closed', async () => {
            expect((await set('CLOSED')).status).toBe(200);
            expect((await call(null, 'get', '/public/companies/signup-status')).body.data).toEqual({ mode: 'CLOSED', verifyEmail: false });
            expect((await signup('closed')).status).toBe(403);
            expect((await call(null, 'post', '/public/companies/email-code', { email: 'a@b.example' })).status).toBe(403);
            expect((await call(null, 'post', '/auth/register', { name: 'X Y', email: 'x@y.example', password: PASSWORD, confirmPassword: PASSWORD })).status).toBeGreaterThanOrEqual(400);
            expect(await User.countDocuments({ email: 'x@y.example' })).toBe(0);
        });

        it('checks the email address first', async () => {
            await set('OPEN', true);
            const none = await signup('codes');
            expect([none.status, none.body.code]).toEqual([400, 'EMAIL_CODE_REQUIRED']);
            expect((await call(null, 'post', '/public/companies/email-code', { email: 'nina@codes.example' })).status).toBe(200);
            expect((await call(null, 'post', '/public/companies/email-code', { email: 'nina@codes.example' })).status).toBe(429);
            const code = /\b(\d{6})\b/.exec(mailTo('nina@codes.example').text)![1];
            const wrong = code === '111111' ? '222222' : '111111';
            expect((await signup('codes', { emailCode: wrong })).body.code).toBe('EMAIL_CODE_INVALID');
            const ok = await signup('codes', { emailCode: code });
            expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
            expect((await signup('codes2', { adminEmail: 'nina@codes.example', emailCode: code })).status).toBe(400); // used up
        });

        it('stops guessing after five wrong codes', async () => {
            await set('OPEN', true);
            const { SignupService } = await import('../src/modules/super-admin/signups/signup.service');
            await SignupService.sendCode('guess@codes.example');
            const code = /\b(\d{6})\b/.exec(mailTo('guess@codes.example').text)![1];
            const wrong = code === '111111' ? '222222' : '111111';
            for (let i = 0; i < 5; i++) await expect(SignupService.checkCode('guess@codes.example', wrong)).rejects.toThrow(/not correct/);
            await expect(SignupService.checkCode('guess@codes.example', code)).rejects.toThrow(/expired/);
        });

        it('waits for approval, then lets the company in', async () => {
            await set('APPROVAL');
            const res = await signup('waiting');
            expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
            expect(res.body.data.awaitingApproval).toBe(true);
            await vi.waitFor(() => expect(mailTo('nina@waiting.example')).toBeTruthy());
            const early = await login('waiting');
            expect([early.status, early.body.code]).toEqual([403, 'ORGANIZATION_PENDING_APPROVAL']);

            const waiting = (await owner('get', '/superadmin/signups')).body.data;
            const mine = waiting.find((c: any) => c.adminEmail === 'nina@waiting.example');
            const approved = await call(staff.SUPPORT.token, 'post', `/superadmin/signups/${mine.id}/approve`, {});
            expect(approved.status, JSON.stringify(approved.body)).toBe(200);
            expect((await login('waiting')).status).toBe(200);
            expect((await owner('post', `/superadmin/signups/${mine.id}/approve`, {})).status).toBe(404);
        });

        it('can be declined, or approved by activating the company', async () => {
            await set('APPROVAL');
            await signup('declined');
            await signup('activated');
            const waiting = (await owner('get', '/superadmin/signups')).body.data;
            const id = (n: string) => waiting.find((c: any) => c.adminEmail === `nina@${n}.example`).id;
            expect((await owner('post', `/superadmin/signups/${id('declined')}/reject`, { reason: 'Not a business' })).status).toBe(200);
            expect(mailTo('nina@declined.example').text).toContain('Not a business');
            expect((await login('declined')).status).toBeGreaterThanOrEqual(400);
            const active = await owner('patch', `/super-admin/companies/${id('activated')}/activate`, {});
            expect(active.status, JSON.stringify(active.body)).toBe(200);
            expect(await Company.findById(id('activated')).lean()).toMatchObject({ status: 'ACTIVE', signupStatus: 'APPROVED' });
        });
    });

    describe('audit log', () => {
        it('downloads the filtered log, safe to open in a spreadsheet', async () => {
            await AuditLog.create({ action: 'USER_LOGIN_FAILED', success: false, description: '=HYPERLINK("http://bad")', actorEmail: 'csv@test.example', metadata: { resetToken: 'abc-secret', note: 'x' } });
            const res = await owner('get', '/superadmin/audit/logs/export?search=csv@test');
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('text/csv');
            const lines = res.text.trim().split('\r\n');
            expect(lines).toHaveLength(2);
            expect(lines[1]).toContain(`"'=HYPERLINK(""http://bad"")"`);
            expect(lines[1]).not.toContain('abc-secret');
            await vi.waitFor(async () => expect(await AuditLog.countDocuments({ action: 'AUDIT_LOG_EXPORTED' })).toBeGreaterThan(0));
            expect((await owner('get', '/superadmin/audit/logs?search=((')).status).toBe(200);
        });

        it('deletes only what is older than the chosen time', async () => {
            const { AuditRetentionJob } = await import('../src/modules/super-admin/audit/audit-retention.job');
            const add = async (days: number) => { const d = await AuditLog.create({ action: 'USER_LOGIN_FAILED', success: false, description: `age ${days}` }); await AuditLog.collection.updateOne({ _id: d._id }, { $set: { createdAt: new Date(Date.now() - days * DAY) } }); };
            await add(400); await add(50);
            expect(await AuditRetentionJob.tick()).toBe(0); // forever by default
            expect((await owner('put', '/superadmin/platform-settings/data', { AUDIT_LOG_RETENTION_DAYS: 10, COMPANY_PURGE_AFTER_DAYS: 0 })).status).toBe(400);
            await owner('put', '/superadmin/platform-settings/data', { AUDIT_LOG_RETENTION_DAYS: 365, COMPANY_PURGE_AFTER_DAYS: 0 });
            expect(await AuditRetentionJob.tick()).toBe(1);
            expect(await AuditLog.countDocuments({ description: 'age 50' })).toBe(1);
        });
    });

    describe('IP rules', () => {
        const mine = '203.0.113.7';
        const rules = (over: any, ip = mine) => owner('put', '/superadmin/platform-settings/ip-rules', { superAdminAllow: [], block: [], ...over }, ip);

        it('refuses rules that shut you out, and wrong addresses', async () => {
            expect((await rules({ superAdminAllow: [{ ip: '198.51.100.1' }] })).status).toBe(400);
            expect((await rules({ block: [{ ip: '203.0.113.0/24' }] })).status).toBe(400);
            for (const ip of ['nonsense', '0.0.0.0/0', '1.2.3.4/99']) expect((await rules({ block: [{ ip }] })).status, ip).toBe(400);
        });

        it('lets superadmins in only from the list, and nobody from a blocked address', async () => {
            expect((await rules({ superAdminAllow: [{ ip: '203.0.113.0/24', note: 'Office' }], block: [{ ip: '198.51.100.9' }] })).status).toBe(200);
            const elsewhere = '192.0.2.50';
            const refused = await owner('get', '/superadmin/companies', undefined, elsewhere);
            expect([refused.status, refused.body.code]).toEqual([403, 'IP_NOT_ALLOWED']);
            expect((await owner('get', '/superadmin/companies', undefined, mine)).status).toBe(200);
            const signIn = (ip: string, password = PASSWORD) => call(null, 'post', '/auth/login', { email: staff.OWNER.email, password }, ip);
            expect((await signIn(elsewhere)).body.code).toBe('IP_NOT_ALLOWED');
            expect((await signIn(elsewhere, 'wrong-password')).body.code).not.toBe('IP_NOT_ALLOWED');
            expect((await signIn(mine)).status).toBe(200);
            // Customers are not affected by the superadmin list, only by the blocked one.
            expect((await call(f.actors.admin.token, 'get', '/v1/company/profile', undefined, elsewhere)).status).toBe(200);
            expect((await call(f.actors.admin.token, 'get', '/v1/company/profile', undefined, '198.51.100.9')).body.code).toBe('IP_BLOCKED');
        });

        it('reads the address of a socket the way Express does', async () => {
            const { clientIp } = await import('../src/utils/client-ip');
            const ip = (forwarded?: string) => clientIp({ headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: '10.0.0.1' } } as any);
            expect(ip('6.6.6.6, 203.0.113.7')).toBe('203.0.113.7'); // a visitor can't make up the first part
            expect(ip()).toBe('10.0.0.1');
        });
    });
});
