/**
 * Settings moved from .env to the screen, planned announcements, company health, terms and privacy,
 * exports, the weekly report, API keys, customer webhooks and company login (OpenID Connect and SAML).
 * Real Express app, isolated in-memory MongoDB, a mail transport that sends nothing, and login providers
 * and webhook receivers that run inside this test.
 */
import crypto from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { SignedXml } from 'xml-crypto';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const DAY = 24 * 60 * 60 * 1000;
type Staff = 'OWNER' | 'SUPPORT' | 'FINANCE' | 'READ_ONLY';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('settings, reports and connections', () => {
    let f: AccessFixture;
    let env: any;
    const m: any = {};
    let companyA: string, admin: string;
    const staff = {} as Record<Staff, { id: string; token: string; email: string }>;
    const sent: any[] = [];

    const call = (token: string | null, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => {
        const req = request(f.app)[method](`/api${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    const owner = (method: any, path: string, body?: object) => call(staff.OWNER.token, method, path, body);
    const setting = (section: string, body: object) => owner('put', `/superadmin/platform-settings/${section}`, body);

    beforeAll(async () => {
        f = await createAccessFixture();
        ({ env } = await import('../src/config/env'));
        const load = async (path: string) => Object.assign(m, await import(/* @vite-ignore */ path));
        for (const path of [
            '../src/modules/users/user.model', '../src/modules/roles/role.model', '../src/modules/super-admin/companies/company.model',
            '../src/modules/super-admin/plans/plans.model', '../src/modules/super-admin/plan-features/plan-features.model', '../src/modules/super-admin/features/features.model',
            '../src/modules/super-admin/subscriptions/subscription.model', '../src/modules/super-admin/platform-settings/platform-settings.model',
            '../src/modules/super-admin/platform-settings/platform-settings.service', '../src/modules/super-admin/announcements/announcement.model',
            '../src/modules/super-admin/announcements/announcement.service', '../src/modules/super-admin/health-score/health-score.service',
            '../src/modules/super-admin/reports/weekly-report.service', '../src/modules/super-admin/reports/weekly-report.model', '../src/modules/legal/legal.service',
            '../src/modules/integrations/integration.models', '../src/modules/integrations/webhook-delivery.service', '../src/modules/integrations/customer-events',
            '../src/modules/integrations/integration-features', '../src/modules/auth/sso/sso.service', '../src/modules/auth/sso/sso.models',
            '../src/modules/companyadmin/projects/project.model', '../src/modules/tasks/task.model', '../src/modules/audit-logs/audit-log.model',
            '../src/services/entitlement.service', '../src/modules/auth/login-throttle.service', '../src/utils/outbound-request',
            '../src/modules/super-admin/companies/company-data.service', '../src/utils/encryption', '../src/modules/entitlements/subscription-validity',
        ]) await load(path);
        const { getMailTransporter } = await import('../src/config/mail');
        vi.spyOn(getMailTransporter(), 'sendMail').mockImplementation(async (mail: any) => { sent.push(mail); return { messageId: `<${sent.length}@test>` } as any; });
        const { generateAccessToken } = await import('../src/utils/tokens');
        const { hashPassword } = await import('../src/utils/password');
        const password = await hashPassword(PASSWORD);
        const role = await m.Role.findOne({ name: 'SUPER_ADMIN' });
        for (const name of ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'] as Staff[]) {
            const u = await m.User.create({ name, email: `${name.toLowerCase()}@platform.example`, password, role: role._id, platformRole: name });
            staff[name] = { id: String(u._id), email: u.email, token: generateAccessToken({ userId: String(u._id), email: u.email, role: 'SUPER_ADMIN' }) };
        }
        companyA = String(f.companyA._id);
        admin = f.actors.admin.token;
        process.env.OUTBOUND_ALLOW_LOCAL = 'true';
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { delete process.env.OUTBOUND_ALLOW_LOCAL; await f?.stop(); });
    beforeEach(async () => {
        await m.PlatformSettings.deleteMany({});
        await m.PlatformSettingsService.refresh();
        sent.length = 0;
    });

    describe('platform settings', () => {
        const general = { APP_NAME: 'Acme Hub', SUPPORT_EMAIL: 'help@acme.example', defaultPlanId: null, INVITATION_EXPIRES_DAYS: 7, RATE_LIMIT_MAX_AUTH: 1500, RATE_LIMIT_MAX_UNAUTH: 200 };

        it('changes the name, the support address and the default plan', async () => {
            const growth = await m.Plan.findOne({ code: 'GROWTH' });
            const before = await m.Plan.findOne({ isDefault: true });
            expect((await setting('general', { ...general, defaultPlanId: String(growth._id) })).status).toBe(200);
            expect((await m.Plan.find({ isDefault: true })).map((p: any) => p.code)).toEqual(['GROWTH']);
            expect((await call(null, 'get', '/public/platform-status')).body.data).toMatchObject({ appName: 'Acme Hub', supportEmail: 'help@acme.example' });
            expect((await setting('general', { ...general, defaultPlanId: String(new Types.ObjectId()) })).status).toBe(400);
            await setting('general', { ...general, defaultPlanId: String(before._id) });
            for (const name of ['SUPPORT', 'FINANCE', 'READ_ONLY'] as Staff[]) {
                expect((await call(staff[name].token, 'put', '/superadmin/platform-settings/general', general)).status, name).toBe(403);
            }
        });

        it('uses the new sign-in limits at once', async () => {
            const security = { SUPER_ADMIN_MFA_REQUIRED: false, LOGIN_MAX_FAILED_ATTEMPTS: 3, LOGIN_LOCKOUT_MINUTES: 7, IMPERSONATION_SESSION_TTL_MINUTES: 20 };
            expect((await setting('security', { ...security, LOGIN_MAX_FAILED_ATTEMPTS: 1 })).status).toBe(400);
            expect((await setting('security', security)).status).toBe(200);
            const wrong = () => call(null, 'post', '/auth/login', { email: f.actors.client.email, password: 'wrong-password' });
            for (let i = 0; i < 3; i++) await wrong();
            const locked = await wrong();
            expect(locked.status).toBe(429);
            expect(locked.body.message).toContain('7 minutes');
            await m.LoginThrottleService.reset(f.actors.client.email);
        });

        it('changes the days of grace after a plan has ended', async () => {
            const sub = { status: 'ACTIVE', currentPeriodEnd: new Date(Date.now() - 5 * DAY) };
            expect(m.evaluateSubscription(sub).state).toBe('EXPIRED');
            expect((await setting('subscriptions', { SUBSCRIPTION_GRACE_DAYS: 10, SUBSCRIPTION_AUTO_SUSPEND_DAYS: 0, RAZORPAY_AUTOPAY_ENABLED: false })).status).toBe(200);
            expect(m.evaluateSubscription(sub).state).toBe('GRACE');
        });

        it('erases deleted companies only once a number of days is set', async () => {
            const gone = await m.Company.create({ name: 'Gone', slug: 'gone', tenantId: 'tenant-gone', companyEmail: 'x@gone.example', status: 'DELETED', deletedAt: new Date(Date.now() - 40 * DAY) });
            expect(m.CompanyDataService.purgeAfterDays()).toBe(0);
            const data = (days: number) => setting('data', { AUDIT_LOG_RETENTION_DAYS: 0, COMPANY_PURGE_AFTER_DAYS: days });
            expect((await data(3)).status).toBe(400);
            const saved = await data(30);
            expect(saved.body.data.data.deletedCompanies).toHaveLength(1);
            expect(m.CompanyDataService.purgeAfterDays()).toBe(30);
            await m.CompanyPurgeJob.tick();
            expect((await m.Company.findById(gone._id)).purgedAt).toBeTruthy();
        });

        it('keeps the mail password secret and never sends it to another server', async () => {
            const mail = { MAIL_HOST: '127.0.0.1', MAIL_PORT: 2525, MAIL_ENCRYPTION: 'none', MAIL_USERNAME: 'acme', password: 'Sm7p-secret', MAIL_FROM_NAME: 'Acme', MAIL_FROM_ADDRESS: 'no-reply@acme.example' };
            const saved = await setting('mail', mail);
            expect(saved.status).toBe(200);
            expect(saved.body.data.mail).toMatchObject({ MAIL_HOST: '127.0.0.1', hasPassword: true, saved: true });
            expect(JSON.stringify(saved.body)).not.toContain('Sm7p-secret');
            expect(env.MAIL_PASSWORD).toBe('Sm7p-secret');
            expect(JSON.stringify(await m.PlatformSettings.findOne({}).lean())).not.toContain('Sm7p-secret');
            await wait(100);
            expect(JSON.stringify(await m.AuditLog.find({}).lean())).not.toContain('Sm7p-secret');
            expect((await setting('mail', { ...mail, password: '', MAIL_FROM_NAME: 'Acme 2' })).status).toBe(200);
            expect(env.MAIL_PASSWORD).toBe('Sm7p-secret');
            for (const change of [{ MAIL_HOST: '127.0.0.2' }, { MAIL_USERNAME: 'other' }]) {
                expect((await setting('mail', { ...mail, password: '', ...change })).status).toBe(400);
                expect((await owner('post', '/superadmin/platform-settings/mail/test', { ...mail, password: '', ...change })).status).toBe(400);
            }
            expect((await owner('delete', '/superadmin/platform-settings/mail')).body.data.mail.saved).toBe(false);
            expect(env.MAIL_PASSWORD).not.toBe('Sm7p-secret');
        });
    });

    describe('announcements', () => {
        const input = (over: object = {}) => ({ title: 'New version', message: 'It is here', audience: 'SELECTED', companyIds: [companyA], recipients: 'ADMINS', channels: { inApp: true, email: false }, ...over });

        it('keeps drafts, sends planned ones on time and only once', async () => {
            const draft = await owner('post', '/superadmin/announcements', input({ draft: true }));
            expect(draft.body.data.status ?? draft.body.data.announcement?.status).toBe('DRAFT');
            const [row] = (await owner('get', '/superadmin/announcements')).body.data.items;
            expect(row).toMatchObject({ status: 'DRAFT', companies: [{ id: companyA }] });
            const at = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
            expect((await owner('put', `/superadmin/announcements/${row.id}`, input({ sendAt: at }))).status).toBe(200);
            expect(await m.AnnouncementService.sendDue()).toBe(0);
            const later = new Date(Date.now() + 2.1 * 60 * 60_000);
            const counts = await Promise.all([m.AnnouncementService.sendDue(later), m.AnnouncementService.sendDue(later)]);
            expect(counts[0] + counts[1]).toBe(1);
            await vi.waitFor(async () => expect((await m.Announcement.findById(row.id)).status).toBe('SENT'), { timeout: 5000 });
            expect((await owner('put', `/superadmin/announcements/${row.id}`, input())).status).toBe(409);
            expect((await owner('delete', `/superadmin/announcements/${row.id}`)).status).toBe(409);
            expect((await owner('post', '/superadmin/announcements', input({ sendAt: new Date(Date.now() - DAY).toISOString() }))).status).toBe(400);
        });

        it('does not send a planned one that is far too late', async () => {
            const doc = await m.Announcement.create({ ...input(), createdById: staff.OWNER.id, createdByName: 'O', status: 'SCHEDULED', scheduledAt: new Date(Date.now() - 7 * 60 * 60_000) });
            expect(await m.AnnouncementService.sendDue()).toBe(0);
            expect(await m.Announcement.findById(doc._id)).toMatchObject({ status: 'DRAFT', error: expect.stringContaining('Not sent') });
            expect((await owner('delete', `/superadmin/announcements/${doc._id}`)).status).toBe(200);
        });
    });

    it('scores companies and says what is wrong', async () => {
        const good = { people: 10, activePeople: 8, lastActiveAt: new Date(), recentTasks: 20, earlierTasks: 20, subscriptionState: 'ACTIVE', periodEnd: null };
        expect(m.scoreCompany(good)).toEqual({ score: 100, level: 'HEALTHY', reasons: [] });
        expect(m.scoreCompany({ ...good, activePeople: 0, lastActiveAt: null, recentTasks: 0, subscriptionState: 'EXPIRED' })).toMatchObject({ score: 0, level: 'AT_RISK' });
        const res = await call(staff.READ_ONLY.token, 'get', '/superadmin/company-health?fresh=1');
        expect(res.status).toBe(200);
        expect(res.body.data.items.map((c: any) => c.companyId)).toContain(companyA);
        expect((await call(admin, 'get', '/superadmin/company-health')).status).toBe(403);
    });

    it('publishes terms, asks for acceptance and records it', async () => {
        expect((await call(null, 'get', '/public/legal/terms')).status).toBe(404);
        const write = (body: string, mustAccept = true) => owner('put', '/superadmin/legal/terms/draft', { title: 'Terms', body, summary: 'Changes', mustAccept });
        await write('First text');
        expect((await call(null, 'get', '/public/legal/terms')).status).toBe(404);
        expect((await owner('post', '/superadmin/legal/terms/publish')).status).toBe(200);
        expect((await call(null, 'get', '/public/legal/terms')).body.data).toMatchObject({ version: 1, body: 'First text' });

        const pending = async () => (await call(admin, 'get', '/legal/pending')).body.data;
        const [first] = await pending();
        expect(first).toMatchObject({ kind: 'TERMS', version: 1, firstTime: true });
        expect((await call(admin, 'post', '/legal/accept', { documentIds: [first.id] })).status).toBe(200);
        expect(await pending()).toEqual([]);
        await write('Second text', false);
        await owner('post', '/superadmin/legal/terms/publish');
        expect(await pending()).toEqual([]); // a small change
        await write('Third text');
        await owner('post', '/superadmin/legal/terms/publish');
        const [third] = await pending();
        expect(third).toMatchObject({ version: 3, firstTime: false });
        expect((await call(admin, 'post', '/legal/accept', { documentIds: [first.id] })).status).toBe(409);
        const csv = await owner('get', `/superadmin/legal/versions/${first.id}/acceptances/export`);
        expect(csv.text).toContain(f.actors.admin.email);
        expect((await call(staff.SUPPORT.token, 'post', '/superadmin/legal/terms/publish')).status).toBe(403);
        await m.LegalService.clearCache();
        await (await import('../src/modules/legal/legal.model')).LegalDocument.deleteMany({});
    });

    it('exports users, subscriptions and revenue to those who may see them', async () => {
        await m.User.updateOne({ _id: f.actors.member.userId }, { $set: { name: '=HYPERLINK("x")' } });
        const users = await owner('get', `/superadmin/exports/users?companyId=${companyA}`);
        expect(users.headers['content-type']).toContain('text/csv');
        expect(users.text).toContain(f.actors.admin.email);
        expect(users.text).toContain(`"'=HYPERLINK`);
        expect(users.text).not.toMatch(/argon2/);
        for (const what of ['subscriptions', 'revenue']) {
            expect((await call(staff.FINANCE.token, 'get', `/superadmin/exports/${what}`)).status, what).toBe(200);
            expect((await call(staff.SUPPORT.token, 'get', `/superadmin/exports/${what}`)).status, what).toBe(403);
        }
        expect((await call(staff.READ_ONLY.token, 'get', '/superadmin/exports/users')).status).toBe(403);
        await m.User.updateOne({ _id: f.actors.member.userId }, { $set: { name: 'member' } });
    });

    it('emails the weekly report once, at the planned hour', async () => {
        const plan = { enabled: true, weekday: 1, hour: 9, timezone: 'Asia/Kolkata', recipients: ['boss@acme.example'] };
        expect((await owner('put', '/superadmin/weekly-report', { ...plan, recipients: [] })).status).toBe(400);
        expect((await owner('put', '/superadmin/weekly-report', plan)).status).toBe(200);
        await m.WeeklyReport.updateOne({}, { $set: { updatedAt: new Date('2026-01-01') } }, { timestamps: false });
        const monday = Date.parse('2026-01-05T03:30:00Z'); // 09:00 in India
        expect(await m.WeeklyReportService.tick(monday - 60_000)).toBe(0);
        const both = await Promise.all([m.WeeklyReportService.tick(monday + 60_000), m.WeeklyReportService.tick(monday + 60_000)]);
        expect(both[0] + both[1]).toBe(1);
        expect(await m.WeeklyReportService.tick(monday + 120_000)).toBe(0);
        expect(sent.filter((x) => String(x.to).includes('boss@acme.example'))).toHaveLength(1);
    });

    describe('API keys', () => {
        const newKey = async (scopes: string[], over: object = {}) => (await call(admin, 'post', '/company/integrations/api-keys', { name: 'Reports', scopes, ...over })).body.data;

        it('reads only its own company, and only what it may', async () => {
            const key = await newKey(['tasks:read', 'projects:read']);
            expect(key.key).toMatch(/^wsk_/);
            expect(JSON.stringify(await m.ApiKey.find({}).select('+keyHash').lean())).not.toContain(key.key);
            const own = await m.Project.findOne({ companyId: companyA }) ?? await m.Project.create({ companyId: companyA, name: 'Own', type: 'InHouse', priority: 'Medium', startDate: new Date(), endDate: new Date(), createdById: f.actors.admin.userId }).catch(() => null);
            const list = await call(key.key, 'get', '/ext/v1/projects');
            expect(list.status).toBe(200);
            if (own) expect(list.body.data.items.map((p: any) => p.id)).toContain(String(own._id));
            const foreign = await m.Task.create({ companyId: f.companyB._id, projectId: new Types.ObjectId(), title: 'Secret of B', createdBy: f.actors.otherAdmin.userId });
            expect((await call(key.key, 'get', `/ext/v1/tasks/${foreign._id}`)).status).toBe(404);
            expect(JSON.stringify((await call(key.key, 'get', '/ext/v1/tasks')).body)).not.toContain('Secret of B');
            expect((await call(key.key, 'get', '/ext/v1/members')).status).toBe(403);
            // A key is not a sign-in.
            for (const path of ['/company/integrations', '/v1/company/profile', '/superadmin/team']) expect((await call(key.key, 'get', path)).status, path).toBe(401);
            expect((await call(admin, 'get', '/ext/v1/tasks')).status).toBe(401);
            expect((await call(key.key, 'post', '/ext/v1/tasks', {})).status).toBe(404);

            expect((await call(admin, 'delete', `/company/integrations/api-keys/${key.id}`)).status).toBe(200);
            expect((await call(key.key, 'get', '/ext/v1/company')).status).toBe(401);
        });

        it('stops when it expires, the company is suspended or the plan no longer includes it', async () => {
            const { key, id } = await newKey(['members:read'], { expiresInDays: 1 });
            const members = await call(key, 'get', '/ext/v1/members');
            expect(members.body.data.items.map((x: any) => x.email)).toContain(f.actors.member.email);
            expect(JSON.stringify(members.body)).not.toMatch(/password|argon2/);
            await m.Company.updateOne({ _id: companyA }, { $set: { status: 'SUSPENDED' } });
            expect((await call(key, 'get', '/ext/v1/members')).status).toBe(403);
            await m.Company.updateOne({ _id: companyA }, { $set: { status: 'ACTIVE' } });
            const feature = await m.Feature.findOne({ key: 'API_ACCESS' });
            await m.PlanFeature.updateMany({ featureId: feature._id }, { $set: { enabled: false } });
            m.EntitlementService.clearAllCache();
            expect((await call(key, 'get', '/ext/v1/members')).status).toBe(403);
            expect((await call(admin, 'post', '/company/integrations/api-keys', { name: 'x', scopes: ['tasks:read'] })).status).toBe(403);
            expect((await call(admin, 'get', '/company/integrations')).body.data.included).toBe(false);
            await m.PlanFeature.updateMany({ featureId: feature._id }, { $set: { enabled: true } });
            m.EntitlementService.clearAllCache();
            await m.ApiKey.updateOne({ _id: id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
            expect((await call(key, 'get', '/ext/v1/members')).status).toBe(401);
        });

        it('is for company admins only', async () => {
            // otherAdmin is an admin of company B who only works in A.
            for (const who of ['member', 'invitedManager', 'client', 'otherAdmin'] as const) {
                expect((await call(f.actors[who].token, 'get', '/company/integrations')).status, who).toBe(403);
                expect((await call(f.actors[who].token, 'get', '/company/sso')).status, who).toBe(403);
            }
        });

        it('gives new plans a setting and leaves changed ones alone', async () => {
            const feature = await m.Feature.findOne({ key: 'SSO' });
            const enterprise = await m.Plan.findOne({ code: 'ENTERPRISE' });
            await m.PlanFeature.updateOne({ featureId: feature._id, planId: enterprise._id }, { $set: { enabled: false } });
            expect(await m.ensureIntegrationFeatures()).toBe(0);
            expect((await m.PlanFeature.findOne({ featureId: feature._id, planId: enterprise._id })).enabled).toBe(false);
            await m.PlanFeature.updateOne({ featureId: feature._id, planId: enterprise._id }, { $set: { enabled: true } });
            m.EntitlementService.clearAllCache();
        });
    });

    describe('customer webhooks', () => {
        let server: http.Server, url: string, answer = 200;
        const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
        beforeAll(async () => {
            server = http.createServer((req, res) => {
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => { got.push({ headers: req.headers, body }); res.writeHead(answer, answer === 302 ? { Location: url } : {}).end(); });
            });
            await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
            url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
        });
        afterAll(() => { server.close(); });
        const add = async (events: string[]) => (await call(admin, 'post', '/company/integrations/webhooks', { url, events })).body.data;

        it('refuses addresses inside our own network', async () => {
            process.env.OUTBOUND_ALLOW_LOCAL = '';
            try {
                for (const bad of ['http://example.com', 'https://127.0.0.1/x', 'https://10.1.2.3', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'https://localhost', 'https://2130706433/', 'ftp://example.com', 'https://user:pw@example.com']) {
                    expect((await call(admin, 'post', '/company/integrations/webhooks', { url: bad, events: ['task.created'] })).status, bad).toBe(400);
                }
                const { default: dns } = await import('dns/promises');
                const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as any);
                await expect(m.outboundRequest('https://innocent.example/')).rejects.toThrow('not a public address');
                lookup.mockRestore();
                for (const [ip, ok] of [['8.8.8.8', true], ['172.31.0.1', false], ['100.64.0.1', false], ['2606:4700::1111', true], ['fe80::1', false], ['fd00::1', false], ['64:ff9b::a00:1', false], ['2002:a00:1::', false]] as const) {
                    expect(m.isPublicAddress(ip), ip).toBe(ok);
                }
            } finally {
                process.env.OUTBOUND_ALLOW_LOCAL = 'true';
            }
        });

        it('sends one signed message for a change', async () => {
            m.CustomerEvents.listen();
            const hook = await add(['task.created', 'task.completed', 'task.deleted']);
            const task = await m.Task.create({ companyId: companyA, projectId: new Types.ObjectId(), title: 'Ship it', createdBy: f.actors.admin.userId });
            task.title = 'Ship it now';
            await task.save(); // the same moment: still one message
            await vi.waitFor(async () => expect(await m.WebhookDelivery.countDocuments({ endpointId: hook.id })).toBe(1), { timeout: 5000 });
            got.length = 0;
            expect(await m.WebhookDeliveryService.sendDue()).toBe(1);
            const [message] = got;
            const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(message.headers['x-worksphere-signature']))!;
            expect(crypto.createHmac('sha256', hook.secret).update(`${t}.${message.body}`).digest('hex')).toBe(v1);
            expect(JSON.parse(message.body)).toMatchObject({ event: 'task.created', companyId: companyA, data: { id: String(task._id), title: 'Ship it now' } });

            await m.Task.updateOne({ _id: task._id }, { $set: { completedDate: new Date() } }); // what the timer does
            await vi.waitFor(async () => expect(await m.WebhookDelivery.countDocuments({ endpointId: hook.id, event: 'task.completed' })).toBe(1), { timeout: 5000 });
            const inB = await m.Task.create({ companyId: f.companyB._id, projectId: new Types.ObjectId(), title: 'Of B', createdBy: f.actors.otherAdmin.userId });
            await wait(1500);
            expect(await m.WebhookDelivery.countDocuments({ payload: new RegExp(String(inB._id)) })).toBe(0);
            await call(admin, 'delete', `/company/integrations/webhooks/${hook.id}`);
            expect(await m.WebhookDelivery.countDocuments({ endpointId: hook.id })).toBe(0);
        });

        it('tries again later, gives up in the end and turns a dead address off', async () => {
            const hook = await add(['task.updated']);
            await m.WebhookDeliveryService.queue(companyA, 'task.updated', { id: '1' });
            answer = 500;
            let now = Date.now();
            expect(await m.WebhookDeliveryService.sendDue(now)).toBe(0);
            const row = () => m.WebhookDelivery.findOne({ endpointId: hook.id }).lean();
            expect(await row()).toMatchObject({ status: 'PENDING', attempts: 1, responseStatus: 500 });
            got.length = 0;
            await m.WebhookDeliveryService.sendDue(now + 30_000);
            expect(got).toHaveLength(0); // not yet
            answer = 302; // a redirect is not followed
            for (let i = 0; i < 6; i++) { now += 13 * 60 * 60_000; await m.WebhookDeliveryService.sendDue(now); }
            expect(got).toHaveLength(6);
            expect(await row()).toMatchObject({ status: 'FAILED', attempts: 7 });
            expect(await m.WebhookEndpoint.findById(hook.id)).toMatchObject({ enabled: false, offReason: expect.stringContaining('three days') });

            answer = 200;
            const id = String((await row())._id);
            expect((await call(admin, 'post', `/company/integrations/webhooks/deliveries/${id}/resend`)).status).toBe(400);
            expect((await call(admin, 'put', `/company/integrations/webhooks/${hook.id}`, { url, events: ['task.updated'], enabled: true })).body.data).toMatchObject({ enabled: true, failingSince: null });
            expect((await call(admin, 'post', `/company/integrations/webhooks/deliveries/${id}/resend`)).status).toBe(200);
            expect(await m.WebhookDeliveryService.sendDue()).toBe(1);
            expect((await call(admin, 'post', `/company/integrations/webhooks/${hook.id}/test`)).body.data).toEqual({ ok: true, status: 200, error: null });
        });
    });

    describe('company login', () => {
        const DOMAIN = 'access.example';
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        let provider: http.Server, issuer: string, tokenAnswer: (form: URLSearchParams) => object;
        const idToken = (over: object = {}, key: crypto.KeyObject = privateKey) =>
            jwt.sign({ iss: issuer, aud: 'client-1', exp: Math.floor(Date.now() / 1000) + 300, email: f.actors.member.email, email_verified: true, ...over }, key, { algorithm: 'RS256', keyid: 'k1' });
        const settings = (over: object = {}) => ({ protocol: 'OIDC', enabled: true, required: false, oidc: { issuer, clientId: 'client-1', clientSecret: 'oidc-secret' }, ...over });
        const save = (over: object = {}) => call(admin, 'put', '/company/sso', settings(over));

        beforeAll(async () => {
            provider = http.createServer((req, res) => {
                const json = (body: object) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(body));
                if (req.url?.includes('openid-configuration')) return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
                if (req.url === '/jwks') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => json(tokenAnswer(new URLSearchParams(body))));
            });
            await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
            issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
        });
        afterAll(() => { provider.close(); });

        const start = async (email = f.actors.member.email) => {
            const res = await call(null, 'post', '/auth/sso/start', { email });
            if (res.status !== 200) return { res } as any;
            const url = new URL(res.body.data.url);
            return { res, url, verifier: res.body.data.verifier, state: url.searchParams.get('state') ?? url.searchParams.get('RelayState'), nonce: url.searchParams.get('nonce') };
        };
        const landing = (res: any) => {
            expect(res.status).toBe(303);
            return new URL(res.headers.location).searchParams;
        };
        const signIn = async (claims: object = {}, key?: crypto.KeyObject) => {
            const s = await start();
            tokenAnswer = () => ({ id_token: idToken({ nonce: s.nonce, ...claims }, key) });
            return { ...s, answer: landing(await call(null, 'get', `/auth/sso/oidc/callback?state=${s.state}&code=abc`)) };
        };

        it('needs a proven domain, which only one company can have', async () => {
            expect((await save()).status).toBe(400);
            const added = await call(admin, 'post', '/company/sso/domains', { domain: DOMAIN });
            expect(added.status).toBe(201);
            const token = added.body.data.domains[0].record.value;
            m.SsoService.resolveTxt = async () => { throw new Error('ENOTFOUND'); };
            expect((await call(admin, 'post', `/company/sso/domains/${DOMAIN}/verify`)).status).toBe(400);
            await m.SsoDomain.create({ _id: DOMAIN, companyId: f.companyB._id });
            m.SsoService.resolveTxt = async (name: string) => (name === `_worksphere-verify.${DOMAIN}` ? [['other'], [token.slice(0, 20), token.slice(20)]] : []);
            expect((await call(admin, 'post', `/company/sso/domains/${DOMAIN}/verify`)).status).toBe(409);
            await m.SsoDomain.deleteMany({});
            expect((await start()).res.status).toBe(404);
            expect((await call(admin, 'post', `/company/sso/domains/${DOMAIN}/verify`)).status).toBe(200);
            const saved = await save();
            expect(saved.status).toBe(200);
            expect(JSON.stringify(saved.body)).not.toContain('oidc-secret');
            // A new provider does not get the saved secret.
            expect((await save({ enabled: false, oidc: { issuer: 'http://127.0.0.1:9', clientId: 'client-1' } })).status).toBe(400);
        });

        it('signs a member in, once, in the browser that started', async () => {
            const s = await start();
            expect(s.url.searchParams.get('code_challenge_method')).toBe('S256');
            let form!: URLSearchParams;
            tokenAnswer = (body) => { form = body; return { id_token: idToken({ nonce: s.nonce }) }; };
            const code = landing(await call(null, 'get', `/auth/sso/oidc/callback?state=${s.state}&code=abc`)).get('code')!;
            expect(crypto.createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(s.url.searchParams.get('code_challenge'));
            expect(landing(await call(null, 'get', `/auth/sso/oidc/callback?state=${s.state}&code=abc`)).get('error')).toBeTruthy();
            const other = await start();
            expect((await call(null, 'post', '/auth/sso/exchange', { code, verifier: other.verifier })).status).toBe(400);
            const both = await Promise.all([1, 2].map(() => call(null, 'post', '/auth/sso/exchange', { code, verifier: s.verifier })));
            expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
            const login = both.find((r) => r.status === 200)!.body.data;
            expect(login.user.email).toBe(f.actors.member.email);
            expect(login.company.id).toBe(companyA);
            expect((await call(login.accessToken, 'get', '/v1/company/profile')).status).toBe(200);
        });

        it('refuses answers that are not meant for this sign-in', async () => {
            const wrongKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
            const cases: [string, object, crypto.KeyObject?][] = [
                ['nonce', { nonce: 'other' }], ['audience', { aud: 'client-2' }], ['issuer', { iss: 'https://evil.example' }],
                ['expired', { exp: Math.floor(Date.now() / 1000) - 600 }], ['key', {}, wrongKey], ['unverified', { email_verified: false }],
                ['foreign domain', { email: 'boss@other.example' }], ['superadmin', { email: staff.OWNER.email }], ['unknown', { email: `nobody@${DOMAIN}` }], ['no email', { email: 'not-an-email' }],
            ];
            for (const [name, claims, key] of cases) {
                const { answer } = await signIn(claims, key);
                expect(answer.get('error'), name).toBeTruthy();
                expect(answer.get('code'), name).toBeNull();
            }
            const s = await start();
            tokenAnswer = () => ({ id_token: jwt.sign({ iss: issuer, aud: 'client-1', nonce: s.nonce, email: f.actors.member.email, exp: 9_999_999_999 }, publicKey.export({ type: 'spki', format: 'pem' }) as string, { algorithm: 'HS256', allowInvalidAsymmetricKeyTypes: true } as any) });
            // Some versions of the library refuse to make such a token at all: then there is nothing to test.
            const res = await call(null, 'get', `/auth/sso/oidc/callback?state=${s.state}&code=abc`).catch(() => null);
            if (res) expect(landing(res).get('error')).toBeTruthy();
        });

        it('keeps the account checks: suspended people, other companies and two-factor', async () => {
            const exchange = async (claims: object) => {
                const s = await signIn(claims);
                return call(null, 'post', '/auth/sso/exchange', { code: s.answer.get('code'), verifier: s.verifier });
            };
            const { outsider } = f.actors;
            await m.User.updateOne({ _id: outsider.userId }, { $set: { status: 'SUSPENDED' } });
            expect((await exchange({ email: outsider.email })).status).toBe(403);
            await m.User.updateOne({ _id: outsider.userId }, { $set: { status: 'ACTIVE' } });
            const stranger = await m.User.create({ name: 'S', email: `stranger@${DOMAIN}`, password: 'x', role: (await m.Role.findOne({ name: 'User' }))._id, companyId: f.companyB._id });
            expect((await exchange({ email: stranger.email })).status).toBe(403);
            await m.User.updateOne({ _id: outsider.userId }, { $set: { mfaEnabled: true } });
            const mfa = await exchange({ email: outsider.email });
            expect(mfa.body.data).toMatchObject({ status: 'MFA_REQUIRED' });
            expect(mfa.body.data.accessToken).toBeUndefined();
            await m.User.updateOne({ _id: outsider.userId }, { $set: { mfaEnabled: false } });
        });

        it('can refuse passwords, but never to company admins', async () => {
            const password = (who: any) => call(null, 'post', '/auth/login', { email: who.email, password: PASSWORD });
            expect((await password(f.actors.member)).status).toBe(200);
            expect((await save({ required: true })).status).toBe(200);
            const refused = await password(f.actors.member);
            expect(refused.status).toBe(403);
            expect(JSON.stringify(refused.body)).toContain('SSO_REQUIRED');
            expect((await password(f.actors.admin)).status).toBe(200);
            expect((await password({ email: f.actors.member.email, password: 'x' })).status).toBe(403);
            // Someone whose home is company B can't get around it by switching.
            const inB = await password(f.actors.otherAdmin);
            expect(inB.status).toBe(200);
            // Without the feature on the plan, nobody is locked out.
            const feature = await m.Feature.findOne({ key: 'SSO' });
            await m.PlanFeature.updateMany({ featureId: feature._id }, { $set: { enabled: false } });
            m.EntitlementService.clearAllCache();
            expect((await password(f.actors.member)).status).toBe(200);
            await m.PlanFeature.updateMany({ featureId: feature._id }, { $set: { enabled: true } });
            m.EntitlementService.clearAllCache();
            expect((await call(inB.body.data.accessToken, 'post', '/auth/switch-tenant', { targetCompanyId: companyA })).status).toBe(403);
        });

        describe('SAML', () => {
            const IDP = 'https://idp.acme.example/entity';
            let certificate: string, key: string;
            beforeAll(async () => {
                ({ certificate, key } = await selfSigned());
                const saved = await call(admin, 'put', '/company/sso', { protocol: 'SAML', enabled: true, required: false, saml: { entryPoint: 'https://idp.acme.example/sso', idpEntityId: IDP, certificate } });
                expect(saved.status, JSON.stringify(saved.body)).toBe(200);
            });

            const response = (requestId: string, over: { email?: string; audience?: string; issuer?: string; inResponseTo?: string; signWith?: string; sign?: boolean; until?: number } = {}) => {
                const time = (ms: number) => new Date(Date.now() + ms).toISOString();
                const acs = `${env.API_PUBLIC_URL}/auth/sso/saml/callback`;
                const to = over.inResponseTo ?? requestId;
                const from = over.issuer ?? IDP;
                const id = `_${crypto.randomUUID()}`;
                let assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${time(0)}"><saml:Issuer>${from}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${over.email ?? f.actors.member.email}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${to}" Recipient="${acs}" NotOnOrAfter="${time(over.until ?? 300_000)}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${time(-600_000)}" NotOnOrAfter="${time(over.until ?? 300_000)}"><saml:AudienceRestriction><saml:Audience>${over.audience ?? `${env.API_PUBLIC_URL}/auth/sso/saml/${companyA}`}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${time(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement></saml:Assertion>`;
                if (over.sign !== false) {
                    const signer = new SignedXml({ privateKey: over.signWith ?? key, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' });
                    signer.addReference({ xpath: "//*[local-name(.)='Assertion']", digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256', transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'] });
                    signer.computeSignature(assertion, { location: { reference: "//*[local-name(.)='Issuer']", action: 'after' } });
                    assertion = signer.getSignedXml();
                }
                const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${crypto.randomUUID()}" Version="2.0" IssueInstant="${time(0)}" Destination="${acs}" InResponseTo="${to}"><saml:Issuer>${from}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`;
                return Buffer.from(xml).toString('base64');
            };
            const begin = async () => {
                const s = await start();
                const login = await m.SsoLogin.findOne({ stateHash: crypto.createHash('sha256').update(s.state).digest('hex') });
                return { ...s, requestId: login.samlRequestId as string };
            };
            const post = (state: string, xml: string) => request(f.app).post('/api/auth/sso/saml/callback').set('Origin', 'https://idp.acme.example').type('form').send({ RelayState: state, SAMLResponse: xml });

            it('signs a member in', async () => {
                const s = await begin();
                expect(s.url.origin).toBe('https://idp.acme.example');
                const xml = response(s.requestId);
                const answer = landing(await post(s.state, xml));
                expect(answer.get('error')).toBeNull();
                const login = await call(null, 'post', '/auth/sso/exchange', { code: answer.get('code'), verifier: s.verifier });
                expect(login.body.data.user.email).toBe(f.actors.member.email);
                expect(landing(await post(s.state, xml)).get('error')).toBeTruthy();
                // The same answer does not fit another sign-in.
                expect(landing(await post((await begin()).state, xml)).get('error')).toBeTruthy();
            });

            it('refuses anything that is not signed by this provider for this company and request', async () => {
                const stranger = await selfSigned();
                for (const [name, over] of Object.entries({
                    unsigned: { sign: false }, 'wrong key': { signWith: stranger.key }, audience: { audience: `${env.API_PUBLIC_URL}/auth/sso/saml/${f.companyB._id}` },
                    issuer: { issuer: 'https://other.example' }, request: { inResponseTo: '_other' }, expired: { until: -300_000 }, 'foreign domain': { email: 'boss@other.example' },
                })) {
                    const s = await begin();
                    const answer = landing(await post(s.state, response(s.requestId, over)));
                    expect(answer.get('error'), name).toBeTruthy();
                    expect(answer.get('code'), name).toBeNull();
                }
                const s = await begin();
                const changed = Buffer.from(Buffer.from(response(s.requestId), 'base64').toString().replace(f.actors.member.email, f.actors.admin.email)).toString('base64');
                expect(landing(await post(s.state, changed)).get('error')).toBeTruthy();
            });
        });
    });

    it('leaves connections and their secrets out of a company export', async () => {
        const { zip } = await m.CompanyDataService.exportCompany(companyA, staff.OWNER.id);
        const names = zip.toString('latin1');
        for (const name of ['ApiKey', 'WebhookEndpoint', 'SsoConnection', 'SsoDomain', 'WebhookDelivery']) expect(names).not.toContain(`${name}.csv`);
    });
});

/** Key and certificate, made on the spot by openssl. */
async function selfSigned(): Promise<{ key: string; certificate: string }> {
    const { execFileSync } = await import('child_process');
    const { mkdtempSync, readFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'saml-'));
    try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
        return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), certificate: readFileSync(join(dir, 'c.pem'), 'utf8') };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
