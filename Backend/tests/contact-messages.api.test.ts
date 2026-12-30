/**
 * The public contact page: what a visitor sends reaches the support address and the platform team,
 * and an answer is emailed back. Real Express app, in-memory MongoDB, a mail transport that sends nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Staff = 'OWNER' | 'SUPPORT' | 'FINANCE' | 'READ_ONLY';
const FORM = { name: 'Ravi Kumar', email: 'Ravi@Visitor.example', company: 'Kumar & Sons', phone: '+91 98765 43210', topic: 'DEMO', message: 'Hello <b>team</b>,\nwe want a demo. {{link}}' };

describe('contact messages', () => {
    let f: AccessFixture;
    let env: any, ContactMessage: any, mailer: any;
    let visitor = 0;
    const staff = {} as Record<Staff, string>;
    const sent: any[] = [];

    const call = (token: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
        const req = request(f.app)[method](`/api/superadmin/contact-messages${path}`).set('Authorization', `Bearer ${token}`);
        return body ? req.send(body) : req;
    };
    /** Each visitor has an address of their own, or the limit per address would stop the tests. */
    const submit = (body: object, ip = `203.0.113.${++visitor}`) => request(f.app).post('/api/v1/public/contact').set('X-Forwarded-For', ip).send(body);
    const mailsTo = (to: string) => vi.waitFor(() => {
        const found = sent.filter((m) => [m.to].flat().includes(to));
        expect(found.length).toBeGreaterThan(0);
        return found;
    }, 5000);

    beforeAll(async () => {
        f = await createAccessFixture();
        f.app.set('trust proxy', true);
        ({ env } = await import('../src/config/env'));
        ({ ContactMessage } = await import('../src/modules/contact/contact-message.model'));
        const { User } = await import('../src/modules/users/user.model');
        const { Role } = await import('../src/modules/roles/role.model');
        const { getMailTransporter } = await import('../src/config/mail');
        mailer = vi.spyOn(getMailTransporter(), 'sendMail').mockImplementation(async (mail: any) => { sent.push(mail); return { messageId: '<1@test>' } as any; });
        const { generateAccessToken } = await import('../src/utils/tokens');
        const { hashPassword } = await import('../src/utils/password');
        const password = await hashPassword(PASSWORD);
        const role = await Role.findOne({ name: 'SUPER_ADMIN' });
        for (const name of ['OWNER', 'SUPPORT', 'FINANCE', 'READ_ONLY'] as Staff[]) {
            const u: any = await User.create({ name, email: `${name.toLowerCase()}@platform.example`, password, role: role!._id, platformRole: name } as any);
            staff[name] = generateAccessToken({ userId: String(u._id), email: u.email, role: 'SUPER_ADMIN' } as any);
        }
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });
    beforeEach(async () => {
        env.SUPPORT_EMAIL = 'help@platform.example';
        await ContactMessage.deleteMany({});
        sent.length = 0;
    });

    it('reaches the support address and is answered by email', async () => {
        expect((await submit(FORM)).status).toBe(201);
        const [alert] = await mailsTo('help@platform.example');
        expect(alert.replyTo).toBe('ravi@visitor.example');
        expect(alert.subject).toContain('Ravi Kumar');
        expect(alert.html).toContain('&lt;b&gt;team&lt;/b&gt;');
        expect(alert.html).not.toContain('<b>team</b>');
        expect(alert.text).toContain('{{link}}');

        const list = (await call(staff.SUPPORT, 'get', '?search=kumar')).body.data;
        expect(list.waiting).toBe(1);
        expect(list.items[0]).toMatchObject({ email: 'ravi@visitor.example', topic: 'DEMO', status: 'NEW', unread: true });
        const id = list.items[0].id;

        await call(staff.READ_ONLY, 'get', `/${id}`);
        expect((await call(staff.OWNER, 'get', '')).body.data.items[0].unread).toBe(true);
        expect((await call(staff.SUPPORT, 'get', `/${id}`)).body.data).toMatchObject({ phone: '+91 98765 43210', message: FORM.message, replies: [] });
        expect((await call(staff.OWNER, 'get', '')).body.data.items[0].unread).toBe(false);

        const answered = await call(staff.SUPPORT, 'post', `/${id}/replies`, { message: 'Does Tuesday suit you?' });
        expect(answered.status).toBe(201);
        expect(answered.body.data).toMatchObject({ status: 'ANSWERED', replies: [{ body: 'Does Tuesday suit you?', authorName: 'SUPPORT' }] });
        const [mail] = await mailsTo('ravi@visitor.example');
        expect(mail.replyTo).toBe('help@platform.example');
        expect(mail.text).toContain('Does Tuesday suit you?');
        expect(mail.text).toContain('we want a demo');
    });

    it('goes to the owners and support staff while no support address is set', async () => {
        env.SUPPORT_EMAIL = '';
        await submit(FORM);
        const [mail] = await mailsTo('owner@platform.example');
        expect(mail.to).toContain('support@platform.example');
        expect(mail.to).not.toContain('finance@platform.example');
    });

    it('saves no answer when the email fails', async () => {
        await submit(FORM);
        await mailsTo('help@platform.example');
        const id = (await call(staff.OWNER, 'get', '')).body.data.items[0].id;
        mailer.mockRejectedValueOnce(new Error('connection refused'));
        const res = await call(staff.OWNER, 'post', `/${id}/replies`, { message: 'Hi' });
        expect(res.status).toBe(422);
        expect(res.body.message).toContain('could not be sent');
        expect((await call(staff.OWNER, 'get', `/${id}`)).body.data).toMatchObject({ status: 'NEW', replies: [] });
    });

    it('refuses bad input and drops what form fillers send', async () => {
        for (const bad of [{ email: 'nobody' }, { name: '' }, { message: 'hi' }, { message: 'x'.repeat(5001) }, { topic: 'HACK' }, { phone: 'call me' }, { status: 'CLOSED' }, { email: { $ne: null } }]) {
            expect((await submit({ ...FORM, ...bad })).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
        }
        expect((await submit({ ...FORM, website: 'https://spam.example' })).status).toBe(201);
        expect(await ContactMessage.countDocuments({})).toBe(0);
    });

    it('takes a limited number of messages from one address', async () => {
        const codes: number[] = [];
        for (let i = 0; i < 9; i++) codes.push((await submit({ ...FORM, website: 'x' }, '198.51.100.9')).status);
        expect(codes).toEqual([...Array(8).fill(201), 429]);
    });

    it('is open to owners and support staff only', async () => {
        await submit(FORM);
        const id = (await call(staff.OWNER, 'get', '')).body.data.items[0].id;
        for (const who of ['FINANCE', 'READ_ONLY'] as Staff[]) {
            expect((await call(staff[who], 'get', `/${id}`)).status, who).toBe(200);
            expect((await call(staff[who], 'post', `/${id}/replies`, { message: 'Hi' })).status, who).toBe(403);
            expect((await call(staff[who], 'patch', `/${id}`, { status: 'CLOSED' })).status, who).toBe(403);
            expect((await call(staff[who], 'delete', `/${id}`)).status, who).toBe(403);
        }
        expect((await call(f.actors.admin.token, 'get', '')).status).toBe(403);
        expect((await call(staff.SUPPORT, 'patch', `/${id}`, { status: 'CLOSED' })).body.data.status).toBe('CLOSED');
        expect((await call(staff.SUPPORT, 'delete', `/${id}`)).status).toBe(200);
        expect((await call(staff.SUPPORT, 'get', `/${id}`)).status).toBe(404);
        expect((await call(staff.SUPPORT, 'get', '/nonsense')).status).toBe(404);
    });
});
