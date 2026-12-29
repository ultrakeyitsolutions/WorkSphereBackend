import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks for the billing lifecycle job ──────────────────────────────────────
const subFind = vi.fn();
const subUpdateOne = vi.fn();
const eventCreate = vi.fn().mockResolvedValue({});
const notifyInApp = vi.fn().mockResolvedValue(1);
const sendEmail = vi.fn().mockResolvedValue({ sent: 1, failed: 0 });
const recipients = vi.fn().mockResolvedValue([{ id: 'a1', email: 'admin@acme.test', name: 'Admin' }]);
const suspendCompany = vi.fn().mockResolvedValue({});

/** Mongoose-style chain: find().select().populate().limit().lean() */
const chain = (rows: unknown[]) => {
    const q: any = {};
    q.select = () => q;
    q.populate = () => q;
    q.limit = () => q;
    q.sort = () => q;
    q.lean = () => Promise.resolve(rows);
    return q;
};

vi.mock('../src/modules/super-admin/subscriptions/subscription.model', () => ({
    Subscription: { find: (...a: unknown[]) => subFind(...a), updateOne: (...a: unknown[]) => subUpdateOne(...a) },
}));
vi.mock('../src/modules/super-admin/subscriptions/subscription-event.model', () => ({
    SubscriptionEvent: { create: (...a: unknown[]) => eventCreate(...a) },
}));
vi.mock('../src/modules/super-admin/shared/company-recipients', () => ({ companyRecipients: (...a: unknown[]) => recipients(...a) }));
vi.mock('../src/modules/super-admin/shared/platform-messaging', async (orig) => ({
    ...(await orig<any>()),
    deliverInAppNotifications: (...a: unknown[]) => notifyInApp(...a),
    sendPlatformEmail: (...a: unknown[]) => sendEmail(...a),
}));
vi.mock('../src/modules/audit-logs/audit-log.service', () => ({ AuditLogService: { log: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('../src/modules/super-admin/companies/company.service', () => ({ CompanyService: { suspendCompany: (...a: unknown[]) => suspendCompany(...a) } }));
vi.mock('../src/modules/super-admin/companies/company.model', () => ({
    Company: { findOne: () => ({ select: () => ({ lean: () => Promise.resolve({ _id: 'c1', name: 'Acme' }) }) }) },
}));
vi.mock('../src/modules/roles/role.model', () => ({
    Role: { findOne: () => ({ select: () => ({ lean: () => Promise.resolve({ _id: 'r-sa' }) }) }) },
}));
vi.mock('../src/modules/users/user.model', () => ({
    User: { findOne: () => ({ sort: () => ({ select: () => ({ lean: () => Promise.resolve({ _id: 'sa1' }) }) }) }) },
}));

import { env } from '../src/config/env';
import { SubscriptionLifecycleJob } from '../src/modules/super-admin/subscriptions/subscription-lifecycle.job';
import { escapeHtml, renderPlatformEmail } from '../src/modules/super-admin/shared/platform-messaging';
import { createAnnouncementSchema } from '../src/modules/super-admin/announcements/announcement.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-03T10:00:00Z');

/** Routes Subscription.find calls by which window the job is querying. */
function subsByWindow(map: { d7?: any[]; d1?: any[]; ended?: any[]; expired?: any[]; pastDue?: any[] }) {
    subFind.mockImplementation((filter: any) => {
        if (filter.status === 'PAST_DUE') return chain(map.pastDue || []);
        const end = filter.currentPeriodEnd;
        if (end.$lte && !end.$gt) return chain(map.expired || []);
        const gt = +end.$gt;
        if (gt > NOW.getTime()) return chain(map.d7 || []);
        if (gt === NOW.getTime()) return chain(map.d1 || []);
        return chain(map.ended || []);
    });
}

describe('SubscriptionLifecycleJob', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        env.SUBSCRIPTION_AUTO_SUSPEND_DAYS = 0;
    });

    it('sends the 7-day reminder once per period, in-app and by email', async () => {
        const sub = { _id: 's1', companyId: 'c1', planId: { name: 'Pro' }, currentPeriodEnd: new Date(NOW.getTime() + 5 * DAY) };
        subsByWindow({ d7: [sub] });
        subUpdateOne.mockResolvedValue({ modifiedCount: 1 });

        const res = await SubscriptionLifecycleJob.tick(NOW);

        expect(res.d7).toBe(1);
        expect(notifyInApp).toHaveBeenCalledWith(expect.objectContaining({ type: 'SUBSCRIPTION_EXPIRING', title: 'Your plan ends in 7 days' }));
        expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: ['admin@acme.test'] }));
        // The claim is keyed on this exact period end, so a renewal re-arms it.
        expect(subUpdateOne.mock.calls[0][0]).toMatchObject({ _id: 's1', 'lifecycleNotices.d7': { $ne: sub.currentPeriodEnd } });
    });

    it('skips a reminder another server already claimed', async () => {
        subsByWindow({ d1: [{ _id: 's1', companyId: 'c1', currentPeriodEnd: new Date(NOW.getTime() + DAY / 2) }] });
        subUpdateOne.mockResolvedValue({ modifiedCount: 0 });

        const res = await SubscriptionLifecycleJob.tick(NOW);

        expect(res.d1).toBe(0);
        expect(notifyInApp).not.toHaveBeenCalled();
    });

    it('skips a reminder already sent for the same period end', async () => {
        const end = new Date(NOW.getTime() + 3 * DAY);
        subsByWindow({ d7: [{ _id: 's1', companyId: 'c1', currentPeriodEnd: end, lifecycleNotices: { d7: end } }] });

        await SubscriptionLifecycleJob.tick(NOW);

        expect(subUpdateOne).not.toHaveBeenCalled();
    });

    it('after the grace period marks PAST_DUE (not EXPIRED, so renewals still find the record)', async () => {
        const sub = { _id: 's1', companyId: 'c1', status: 'ACTIVE', planId: { _id: 'p1', name: 'Pro' }, currentPeriodEnd: new Date(NOW.getTime() - 5 * DAY) };
        subsByWindow({ expired: [sub] });
        subUpdateOne.mockResolvedValue({ modifiedCount: 1 });

        const res = await SubscriptionLifecycleJob.tick(NOW);

        expect(res.expired).toBe(1);
        expect(subUpdateOne).toHaveBeenCalledWith(
            { _id: 's1', status: 'ACTIVE', currentPeriodEnd: sub.currentPeriodEnd },
            { $set: { status: 'PAST_DUE', 'lifecycleNotices.expired': sub.currentPeriodEnd } }
        );
        expect(eventCreate).toHaveBeenCalledWith(expect.objectContaining({ type: 'SUBSCRIPTION_EXPIRED', toStatus: 'PAST_DUE' }));
        expect(notifyInApp).toHaveBeenCalledWith(expect.objectContaining({ type: 'SUBSCRIPTION_EXPIRED' }));
    });

    it('never auto-suspends unless SUBSCRIPTION_AUTO_SUSPEND_DAYS is set', async () => {
        subsByWindow({ pastDue: [{ companyId: 'c1', currentPeriodEnd: new Date(NOW.getTime() - 60 * DAY) }] });

        const off = await SubscriptionLifecycleJob.tick(NOW);
        expect(off.suspended).toBe(0);
        expect(suspendCompany).not.toHaveBeenCalled();

        env.SUBSCRIPTION_AUTO_SUSPEND_DAYS = 14;
        const on = await SubscriptionLifecycleJob.tick(NOW);
        expect(on.suspended).toBe(1);
        expect(suspendCompany).toHaveBeenCalledWith('c1', expect.stringContaining('unpaid'), 'sa1');
    });
});

describe('platform emails', () => {
    it('escapes HTML in every user-supplied part', () => {
        expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
        const { html } = renderPlatformEmail({ title: '<b>Hi</b>', message: 'a\n<script>x</script>', actionUrl: '/x"onclick="y' });
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<b>Hi</b>');
        expect(html).toContain('a<br>&lt;script&gt;');
        expect(html).not.toContain('"onclick="');
    });
});

describe('announcement validation', () => {
    const base = { title: 'Maintenance', message: 'Down for 10 minutes', audience: 'ALL', channels: { inApp: true, email: false } };

    it('accepts a minimal announcement and fills defaults', () => {
        const r = createAnnouncementSchema.parse(base);
        expect(r.level).toBe('INFO');
        expect(r.recipients).toBe('ALL_USERS');
    });

    it('needs at least one channel', () => {
        expect(createAnnouncementSchema.safeParse({ ...base, channels: { inApp: false, email: false } }).success).toBe(false);
    });

    it('needs companies when the audience is SELECTED', () => {
        expect(createAnnouncementSchema.safeParse({ ...base, audience: 'SELECTED', companyIds: [] }).success).toBe(false);
        expect(
            createAnnouncementSchema.safeParse({ ...base, audience: 'SELECTED', companyIds: ['64b7f0c2a1b2c3d4e5f60718'] }).success
        ).toBe(true);
    });

    it('rejects javascript: and plain http links', () => {
        expect(createAnnouncementSchema.safeParse({ ...base, actionUrl: 'javascript:alert(1)' }).success).toBe(false);
        expect(createAnnouncementSchema.safeParse({ ...base, actionUrl: 'http://evil.test' }).success).toBe(false);
        expect(createAnnouncementSchema.safeParse({ ...base, actionUrl: '/companyadmin/pages/billing' }).success).toBe(true);
    });
});
