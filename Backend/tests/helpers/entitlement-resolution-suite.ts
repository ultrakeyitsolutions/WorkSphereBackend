/**
 * PR 10: rule entitlement-resolution through the real services, the real app and an isolated
 * database, with the seeded catalogue and plans. Run by tests/access-entitlement-resolution.*.test.ts
 * in each mode.
 *
 *   rule     the mode of entitlement-resolution
 *   others   the nine other rules together
 *
 * Every test creates its own company (and subscription), so no result depends on another test.
 * No payment provider is called: subscriptions are written directly, as the billing code would.
 */
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface EntitlementModes { rule: Mode; others?: Mode }

const RULE = 'entitlement-resolution';
const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions', 'access-engine', 'company-member-permissions'];
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

export function entitlementResolutionSuite(modes: EntitlementModes) {
    const enforce = modes.rule === 'enforce';
    const shadow = modes.rule === 'shadow';
    const others = modes.others ?? 'off';

    let f: AccessFixture;
    let logs: Array<Record<string, unknown>> = [];
    let Company: any, Subscription: any, Plan: any, CompanySettings: any, CompanyModuleAccess: any, Project: any;
    let EntitlementService: typeof import('../../src/services/entitlement.service').EntitlementService;
    let FeatureAccessService: typeof import('../../src/modules/companyadmin/settings/feature-access.service').FeatureAccessService;
    let FeatureAvailabilityService: typeof import('../../src/modules/entitlements/feature-availability.service').FeatureAvailabilityService;
    let SubscriptionQuotaService: typeof import('../../src/services/subscription-quota.service').SubscriptionQuotaService;
    let rules: typeof import('../../src/modules/access-control/access-rules');
    let sequence = 0;

    beforeAll(async () => {
        const modeOf: Record<string, Mode> = { [RULE]: modes.rule };
        for (const name of OTHER_RULES) modeOf[name] = others;
        const pick = (mode: Mode) => Object.entries(modeOf).filter(([, m]) => m === mode).map(([n]) => n).join(',');
        process.env.ACCESS_RULES_ENFORCED = pick('enforce');
        process.env.ACCESS_RULES_SHADOW = pick('shadow');
        f = await createAccessFixture();
        ({ Company } = await import('../../src/modules/super-admin/companies/company.model'));
        ({ Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model'));
        ({ Plan } = await import('../../src/modules/super-admin/plans/plans.model'));
        ({ CompanySettings } = await import('../../src/modules/companyadmin/settings/company-settings.model'));
        ({ CompanyModuleAccess } = await import('../../src/modules/companyadmin/module-access/module-access.model'));
        ({ Project } = await import('../../src/modules/companyadmin/projects/project.model'));
        ({ EntitlementService } = await import('../../src/services/entitlement.service'));
        ({ FeatureAccessService } = await import('../../src/modules/companyadmin/settings/feature-access.service'));
        ({ FeatureAvailabilityService } = await import('../../src/modules/entitlements/feature-availability.service'));
        ({ SubscriptionQuotaService } = await import('../../src/services/subscription-quota.service'));
        rules = await import('../../src/modules/access-control/access-rules');
        const { logger } = await import('../../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation(((entry: any) => { if (entry?.accessRule) logs.push(entry); }) as any);
    }, DATABASE_START_TIMEOUT_MS);

    afterEach(() => {
        logs = [];
    });

    afterAll(async () => {
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    const planId = async (code: 'STARTER' | 'GROWTH' | 'ENTERPRISE') => (await Plan.findOne({ code }))!._id;

    /** A company with one subscription. Returns its id. */
    const company = async (code: 'STARTER' | 'GROWTH' | 'ENTERPRISE', status = 'ACTIVE', periodEndInDays: number | null = 30): Promise<string> => {
        const slug = `pr10-${++sequence}`;
        const c = await Company.create({ name: `PR10 ${sequence}`, slug, tenantId: `tenant-${slug}`, companyEmail: `office@${slug}.example` });
        await Subscription.create({
            companyId: c._id, planId: await planId(code), status,
            startedAt: inDays(-40), currentPeriodStart: inDays(-40), currentPeriodEnd: periodEndInDays === null ? undefined : inDays(periodEndInDays),
        } as any);
        return String(c._id);
    };
    const differences = (reason: string) => logs.filter((l) => l.accessRule === RULE && l.reason === reason);

    describe(`entitlement-resolution: ${modes.rule}, other rules ${others}`, () => {
        it('reports its mode, and enabling it enabled nothing else', () => {
            expect(rules.getRuleMode(RULE)).toBe(modes.rule);
            for (const name of OTHER_RULES) expect(rules.getRuleMode(name as any)).toBe(others);
        });

        it('exact keys and approved aliases decide the same in every mode', async () => {
            const id = await company('STARTER');
            expect(await EntitlementService.hasFeature(id, 'CHAT')).toBe(true);
            expect(await EntitlementService.hasFeature(id, 'LIVE_MONITORING')).toBe(false);
            expect(await EntitlementService.hasFeature(id, 'QUICK_MEETING')).toBe(true);
            expect(await EntitlementService.hasFeature(id, 'quick meetings')).toBe(true);
            expect(await EntitlementService.hasFeature(id, 'MAX_USERS')).toBe(true);
            expect(await EntitlementService.hasFeature(id, 'CUSTOM_EMAIL')).toBe(false);
            expect(differences('ENTITLEMENT_WOULD_DENY')).toHaveLength(0);
            expect(differences('ENTITLEMENT_WOULD_ALLOW')).toHaveLength(0);
        });

        it('a key the plan disables is no longer answered by a related key once enforced (Starter TASK_*)', async () => {
            const id = await company('STARTER');
            for (const key of ['TASK_TEMPLATES', 'RECURRING_TASKS', 'TASK_WORKFLOWS']) {
                // Legacy: TASKS (enabled) answered for them. Enforced: the plan's own entry (disabled).
                expect(await EntitlementService.hasFeature(id, key)).toBe(!enforce);
            }
            expect(differences('ENTITLEMENT_WOULD_DENY')).toHaveLength(shadow ? 3 : 0);
            // The details read the key's own feature once enforced.
            const details = await EntitlementService.getEntitlementDetails(id, 'TASK_TEMPLATES');
            expect(details).toMatchObject(enforce ? { key: 'TASK_TEMPLATES', enabled: false } : { key: 'TASKS', enabled: true });
            expect(differences('ENTITLEMENT_FEATURE_WOULD_CHANGE')).toHaveLength(shadow ? 1 : 0);
            // Growth and Enterprise include them: no change there.
            const growth = await company('ENTERPRISE');
            for (const key of ['TASK_TEMPLATES', 'RECURRING_TASKS', 'TASK_WORKFLOWS']) expect(await EntitlementService.hasFeature(growth, key)).toBe(true);
        });

        it('USER_REVIEW_LINKS (in no catalogue) keeps its current answer while preserved', async () => {
            expect(EntitlementService.isPreservedLegacyKey('USER_REVIEW_LINKS')).toBe(true);
            for (const code of ['STARTER', 'GROWTH', 'ENTERPRISE'] as const) {
                const id = await company(code);
                expect(await EntitlementService.hasFeature(id, 'USER_REVIEW_LINKS'), code).toBe(true);
            }
            // The explanation says it is preserved and not configured exactly.
            const id = await company('STARTER');
            const explained = await FeatureAvailabilityService.explainPlanFeature(id, 'USER_REVIEW_LINKS');
            expect(explained).toMatchObject({ preservedLegacy: true, included: true, legacyOnly: true, resolution: { status: 'UNRESOLVED' } });
            expect(explained.available).toBe(true);
        });

        it('a key that resolves to nothing is unavailable, never guessed', async () => {
            const id = await company('ENTERPRISE');
            expect(await EntitlementService.hasFeature(id, 'NOT_A_FEATURE')).toBe(false);
            const explained = await FeatureAvailabilityService.explainPlanFeature(id, 'NOT_A_FEATURE');
            expect(explained).toMatchObject({ included: false, available: false, state: 'PENDING_CONFIGURATION', reason: 'FEATURE_CONFIGURATION_MISSING' });
        });

        it.each([
            ['ACTIVE', 30, true, 'ACTIVE'],
            ['TRIALING', 10, true, 'TRIALING'],
            ['ACTIVE', -1, true, 'GRACE'],
            ['ACTIVE', -4, false, 'EXPIRED'],
            ['EXPIRED', 30, false, 'EXPIRED'],
            ['CANCELLED', 30, false, 'CANCELLED'],
            ['PAST_DUE', -4, false, 'PAST_DUE'],
            ['PAUSED', 30, false, 'PAUSED'],
            ['PENDING', 30, false, 'PENDING'],
        ])('subscription %s ending in %i days: features %s (%s) in every mode', async (status, days, valid, state) => {
            const id = await company('ENTERPRISE', status, days);
            expect(await EntitlementService.hasFeature(id, 'CHAT')).toBe(valid);
            const summary = await FeatureAvailabilityService.summary(id);
            expect(summary.subscription).toMatchObject({ status, state, valid, inGrace: state === 'GRACE' });
            const chat = summary.toggles.find((t) => t.key === 'enableChat')!;
            expect(chat.state).toBe(valid ? 'ENABLED' : 'SUBSCRIPTION_INACTIVE');
            const users = summary.quotas.find((q) => q.resource === 'users')!;
            expect(users.included).toBe(valid);
        });

        it('no subscription: nothing included, and nothing invented', async () => {
            const c = await Company.create({ name: 'PR10 none', slug: `pr10-none-${++sequence}`, tenantId: `t-none-${sequence}`, companyEmail: `n${sequence}@none.example` });
            const summary = await FeatureAvailabilityService.summary(String(c._id));
            expect(summary.subscription).toMatchObject({ present: false, planName: null, valid: false, state: 'NONE', reason: 'NO_SUBSCRIPTION' });
            expect(summary.quotas.every((q) => q.limit === null && !q.included)).toBe(true);
        });

        it('quick meetings: PAST_DUE inside the grace window counts only until enforced', async () => {
            const id = await company('ENTERPRISE', 'PAST_DUE', -1);
            const limits = await EntitlementService.getQuickMeetingLimits(id);
            expect(limits.enabled).toBe(!enforce);
            expect(differences('SUBSCRIPTION_WOULD_BE_INVALID')).toHaveLength(shadow ? 1 : 0);
        });

        it('upgrade and downgrade apply after invalidation, and a downgrade deletes nothing', async () => {
            const id = await company('ENTERPRISE');
            for (let i = 0; i < 5; i++) {
                await Project.create({ companyId: new Types.ObjectId(id), name: `P${i}`, type: 'New', priority: 'Medium', startDate: inDays(-1), endDate: inDays(30), createdById: new Types.ObjectId() } as any);
            }
            expect(await EntitlementService.hasFeature(id, 'LIVE_MONITORING')).toBe(true);
            await Subscription.updateOne({ companyId: id }, { $set: { planId: await planId('STARTER') } });
            EntitlementService.invalidateCache(id);
            expect(await EntitlementService.hasFeature(id, 'LIVE_MONITORING')).toBe(false);
            const projects = (await FeatureAvailabilityService.summary(id)).quotas.find((q) => q.resource === 'projects')!;
            expect(projects).toMatchObject({ limit: 3, usage: 5, remaining: 0, limitReached: true, overLimit: true, included: true });
            expect(await Project.countDocuments({ companyId: id })).toBe(5);
            const blocked = await SubscriptionQuotaService.checkQuota(id, 'projects', 1);
            expect(blocked.allowed).toBe(false);
            expect(blocked.reason).toBe('PLAN_LIMIT_REACHED');
            await Subscription.updateOne({ companyId: id }, { $set: { planId: await planId('ENTERPRISE') } });
            EntitlementService.invalidateCache(id);
            expect(await EntitlementService.hasFeature(id, 'LIVE_MONITORING')).toBe(true);
            expect((await SubscriptionQuotaService.checkQuota(id, 'projects', 1)).allowed).toBe(true);
        });

        it('a cached answer is replaced on invalidation, for that company only', async () => {
            const a = await company('ENTERPRISE');
            const b = await company('ENTERPRISE');
            expect(await EntitlementService.hasFeature(a, 'CHAT')).toBe(true);
            expect(await EntitlementService.hasFeature(b, 'CHAT')).toBe(true);
            await Subscription.updateMany({ companyId: { $in: [a, b] } }, { $set: { status: 'CANCELLED' } });
            expect(await EntitlementService.hasFeature(a, 'CHAT')).toBe(true); // cached
            EntitlementService.invalidateCache(a);
            expect(await EntitlementService.hasFeature(a, 'CHAT')).toBe(false);
            expect(await EntitlementService.hasFeature(b, 'CHAT')).toBe(true); // still cached: other company
            EntitlementService.invalidateCache(b);
            expect(await EntitlementService.hasFeature(b, 'CHAT')).toBe(false);
        });

        it('the lifecycle job marking a subscription PAST_DUE invalidates the cached answer at once', async () => {
            const id = await company('ENTERPRISE');
            expect(await EntitlementService.hasFeature(id, 'CHAT')).toBe(true);
            // The period ended four days ago (beyond the grace period); the answer is still cached.
            await Subscription.updateOne({ companyId: id }, { $set: { currentPeriodEnd: inDays(-4) } });
            expect(await EntitlementService.hasFeature(id, 'CHAT')).toBe(true);
            const { SubscriptionLifecycleJob } = await import('../../src/modules/super-admin/subscriptions/subscription-lifecycle.job');
            const notices = vi.spyOn(SubscriptionLifecycleJob as any, 'notifyCompany').mockResolvedValue(undefined);
            try {
                await SubscriptionLifecycleJob.tick(new Date());
            } finally {
                notices.mockRestore();
            }
            expect((await Subscription.findOne({ companyId: id }).lean()).status).toBe('PAST_DUE');
            expect(await EntitlementService.hasFeature(id, 'CHAT')).toBe(false);
        });

        it('plan first, then the company toggle; a member grant overrides neither', async () => {
            const starter = await company('STARTER');
            expect(await FeatureAccessService.checkAccess(starter, 'enableLiveMonitoring')).toMatchObject({ allowed: false, reason: 'PLAN_UPGRADE_REQUIRED' });
            const ent = await company('ENTERPRISE');
            await CompanySettings.create({ companyId: ent, features: { enableChat: false } } as any);
            FeatureAccessService.invalidateCache(ent);
            expect(await FeatureAccessService.checkAccess(ent, 'enableChat')).toMatchObject({ allowed: false, reason: 'FEATURE_DISABLED_BY_COMPANY' });
            expect(await FeatureAccessService.checkAccess(ent, 'enableQuickMeetings')).toEqual({ allowed: true });

            // Module explicitly ENABLED for one member: the plan and the toggle still decide.
            const userId = new Types.ObjectId();
            await CompanyModuleAccess.create({ companyId: starter, employeeOverrides: [{ employeeId: userId, overrides: { 'live-monitoring': 'ENABLED' } }] } as any);
            await CompanyModuleAccess.create({ companyId: ent, employeeOverrides: [{ employeeId: userId, overrides: { chat: 'ENABLED' } }] } as any);
            const s = await FeatureAvailabilityService.forMember(starter, String(userId), 'User');
            expect(s.modules.find((m) => m.key === 'live-monitoring')).toMatchObject({ available: false, state: 'UNAVAILABLE_UNDER_PLAN' });
            const e = await FeatureAvailabilityService.forMember(ent, String(userId), 'User');
            expect(e.modules.find((m) => m.key === 'chat')).toMatchObject({ available: false, state: 'DISABLED_BY_COMPANY', message: 'This feature is disabled by your Company Admin.' });
            expect(e.features.find((m) => m.key === 'enableChat')).toMatchObject({ available: false, reason: 'FEATURE_DISABLED_BY_ADMIN' });

            // The admin summary tells company-disabled and plan-unavailable apart.
            const summary = await FeatureAvailabilityService.summary(starter);
            expect(summary.toggles.find((t) => t.key === 'enableLiveMonitoring')).toMatchObject({ state: 'UNAVAILABLE_UNDER_PLAN', reason: 'PLAN_UPGRADE_REQUIRED' });
            const entSummary = await FeatureAvailabilityService.summary(ent);
            expect(entSummary.toggles.find((t) => t.key === 'enableChat')).toMatchObject({ state: 'DISABLED_BY_COMPANY', reason: 'FEATURE_DISABLED_BY_ADMIN' });
        });

        it('settings that cannot be read close the toggles only when enforced (no fallback to everything on)', async () => {
            const id = await company('ENTERPRISE');
            FeatureAccessService.invalidateCache(id);
            const spy = vi.spyOn(CompanySettings, 'findOne').mockImplementation((() => { throw new Error('lookup failed'); }) as any);
            try {
                const result = await FeatureAccessService.checkAccess(id, 'enableChat');
                if (enforce) expect(result).toMatchObject({ allowed: false, reason: 'FEATURE_CONFIGURATION_UNAVAILABLE' });
                else expect(result).toEqual({ allowed: true });
                expect(differences('SETTINGS_UNAVAILABLE_WOULD_CLOSE')).toHaveLength(shadow ? 1 : 0);
                // Never cached: the next read succeeds as soon as the settings can be read.
            } finally {
                spy.mockRestore();
            }
            expect(await FeatureAccessService.checkAccess(id, 'enableChat')).toEqual({ allowed: true });
        });

        it('a settings timeout is not cached and, when enforced, closes instead of opening', async () => {
            const id = await company('ENTERPRISE');
            await CompanySettings.create({ companyId: id, features: { enableChat: false } } as any);
            FeatureAccessService.invalidateCache(id);
            const spy = vi.spyOn(CompanySettings, 'findOne').mockReturnValue({ lean: () => new Promise(() => {}) } as any);
            let flags: Awaited<ReturnType<typeof FeatureAccessService.readFlags>>;
            try {
                flags = await FeatureAccessService.readFlags(id);
            } finally {
                spy.mockRestore();
            }
            expect(flags.unavailable).toBe(true);
            // Previously the defaults (everything on, including the disabled chat); enforced, everything off.
            expect(flags.features.enableChat).toBe(!enforce);
            expect((await FeatureAccessService.readFlags(id)).features.enableChat).toBe(false);
        }, 15_000);

        it('concurrent reservations never exceed the limit (5 rounds of 20 parallel requests)', async () => {
            const id = await company('STARTER');
            // Starter: 3 projects. Ids are assigned before the inserts land, so requests overlap.
            for (let round = 0; round < 5; round++) {
                const attempts = await Promise.allSettled(Array.from({ length: 20 }, () => SubscriptionQuotaService.reserveQuota(id, 'projects', 1)));
                const granted = attempts.filter((a) => a.status === 'fulfilled') as PromiseFulfilledResult<any>[];
                expect(granted.length, `round ${round}`).toBeLessThanOrEqual(3);
                expect(granted.length, `round ${round}`).toBeGreaterThanOrEqual(1);
                for (const a of attempts.filter((x) => x.status === 'rejected') as PromiseRejectedResult[]) {
                    expect(a.reason?.details?.code ?? a.reason?.code ?? 'PLAN_LIMIT_REACHED').toBe('PLAN_LIMIT_REACHED');
                    expect(String(a.reason?.message ?? a.reason)).toMatch(/allows up to 3 projects|maximum limit/);
                }
                await Promise.all(granted.map((g) => g.value.release()));
            }
        }, 60_000);

        it('a reservation whose insert lands late (lower id) cannot push usage over the limit', async () => {
            const id = await company('STARTER');
            for (let i = 0; i < 2; i++) {
                await Project.create({ companyId: new Types.ObjectId(id), name: `L${i}`, type: 'New', priority: 'Medium', startDate: inDays(-1), endDate: inDays(30), createdById: new Types.ObjectId() } as any);
            }
            // One project left. The first request gets the lower id, but its insert lands after the
            // second request has counted: the interleaving that let both through before PR 10.
            const { QuotaReservation } = await import('../../src/modules/super-admin/entitlements/quota-reservation.model');
            const original = QuotaReservation.create.bind(QuotaReservation);
            let calls = 0;
            const spy = vi.spyOn(QuotaReservation, 'create').mockImplementation((async (doc: any) => {
                if (calls++ === 0) {
                    const early = { ...doc, _id: new Types.ObjectId() };
                    await new Promise((resolve) => setTimeout(resolve, 150));
                    return original(early);
                }
                return original(doc);
            }) as any);
            try {
                const attempts = await Promise.allSettled([
                    SubscriptionQuotaService.reserveQuota(id, 'projects', 1),
                    new Promise((resolve) => setTimeout(resolve, 20)).then(() => SubscriptionQuotaService.reserveQuota(id, 'projects', 1)),
                ]);
                const granted = attempts.filter((a) => a.status === 'fulfilled') as PromiseFulfilledResult<any>[];
                expect(granted).toHaveLength(1);
                await Promise.all(granted.map((g) => g.value.release()));
            } finally {
                spy.mockRestore();
            }
        });

        it('a pilot company follows its own mode; every other company the global one', async () => {
            const pilot = await company('STARTER');
            const other = await company('STARTER');
            const pilotMode: Mode = enforce ? 'off' : 'enforce';
            rules.setCompanyRuleModeForTests(RULE as any, pilot, pilotMode);
            try {
                expect(EntitlementService.mode(pilot)).toBe(pilotMode);
                expect(EntitlementService.mode(other)).toBe(modes.rule);
                expect(await EntitlementService.hasFeature(pilot, 'TASK_TEMPLATES')).toBe(pilotMode !== 'enforce');
                expect(await EntitlementService.hasFeature(other, 'TASK_TEMPLATES')).toBe(!enforce);
            } finally {
                rules.setCompanyRuleModeForTests(RULE as any, pilot, null);
                EntitlementService.invalidateCache(pilot);
            }
        });

        it('Company Admins get the summary; members get states and messages, never billing data', async () => {
            const summary = await f.as('admin', 'get', '/company/settings/entitlements');
            expect(summary.status).toBe(200);
            const data = summary.body.data ?? summary.body;
            expect(data.subscription).toMatchObject({ planName: 'Enterprise Plan', status: 'ACTIVE', valid: true });
            expect(data.rule.mode).toBe(modes.rule);
            expect(Array.isArray(data.quotas)).toBe(true);
            expect(JSON.stringify(data)).not.toMatch(/price|razorpay|cardLast|paymentMethod|gatewayCustomer/i);

            const explained = await f.as('admin', 'get', '/company/settings/entitlements?feature=TASK_TEMPLATES');
            expect(explained.status).toBe(200);
            expect((explained.body.data ?? explained.body).featureKey).toBe('TASK_TEMPLATES');

            for (const actor of ['member', 'client', 'roleManager'] as const) {
                expect((await f.as(actor, 'get', '/company/settings/entitlements')).status, actor).toBe(403);
                const mine = await f.as(actor, 'get', '/access/features');
                expect(mine.status, actor).toBe(200);
                const body = mine.body.data ?? mine.body;
                expect(body.canManageBilling).toBe(false);
                expect(body.subscriptionActive).toBe(true);
                expect(JSON.stringify(body)).not.toMatch(/planName|price|billingCycle|currentPeriodEnd|Enterprise|usage/i);
            }
            const admin = await f.as('admin', 'get', '/access/features');
            expect((admin.body.data ?? admin.body).canManageBilling).toBe(true);
            expect((await f.send(null, 'get', '/access/features')).status).toBe(401);
        });
    });
}
