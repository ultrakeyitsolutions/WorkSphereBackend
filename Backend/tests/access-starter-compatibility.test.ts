/**
 * PR 12A: the Starter compatibility configuration, proved on an isolated database.
 *
 * With rule entitlement-resolution enforced, Starter's TASK_TEMPLATES, RECURRING_TASKS and
 * TASK_WORKFLOWS (disabled in the plan, allowed today through the related key TASKS) would be
 * refused (tests/helpers/entitlement-resolution-suite.ts). The proposed configuration keeps
 * today's answers for those keys and USER_REVIEW_LINKS, without touching any plan:
 *
 *   ENTITLEMENT_PRESERVED_LEGACY_KEYS=USER_REVIEW_LINKS,TASK_TEMPLATES,RECURRING_TASKS,TASK_WORKFLOWS
 *
 * Only this test sets it; no environment file or plan definition is changed.
 */
import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const COMPATIBILITY_KEYS = ['USER_REVIEW_LINKS', 'TASK_TEMPLATES', 'RECURRING_TASKS', 'TASK_WORKFLOWS'];
const STARTER_DISABLED = ['TASK_TEMPLATES', 'RECURRING_TASKS', 'TASK_WORKFLOWS'];
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

describe('Starter compatibility configuration (entitlement-resolution enforced)', () => {
    let f: AccessFixture;
    let Company: any, Subscription: any, Plan: any, User: any, Role: any;
    let EntitlementService: typeof import('../src/services/entitlement.service').EntitlementService;
    let rules: typeof import('../src/modules/access-control/access-rules');
    let starterBefore: Record<string, unknown>;
    let sequence = 0;

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = 'entitlement-resolution';
        process.env.ACCESS_RULES_SHADOW = '';
        process.env.ENTITLEMENT_PRESERVED_LEGACY_KEYS = COMPATIBILITY_KEYS.join(',');
        f = await createAccessFixture();
        ({ Company } = await import('../src/modules/super-admin/companies/company.model'));
        ({ Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model'));
        ({ Plan } = await import('../src/modules/super-admin/plans/plans.model'));
        ({ User } = await import('../src/modules/users/user.model'));
        ({ Role } = await import('../src/modules/roles/role.model'));
        ({ EntitlementService } = await import('../src/services/entitlement.service'));
        rules = await import('../src/modules/access-control/access-rules');
        starterBefore = JSON.parse(JSON.stringify(await Plan.findOne({ code: 'STARTER' }).lean()));
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        delete process.env.ENTITLEMENT_PRESERVED_LEGACY_KEYS;
        await f?.stop();
    }, 60_000);

    /** A company on `plan` with its own Company Admin. */
    const company = async (plan: 'STARTER' | 'GROWTH') => {
        const n = ++sequence;
        const c = await Company.create({ name: `Compat ${n}`, slug: `compat-${n}`, tenantId: `tenant-compat-${n}`, companyEmail: `office@compat-${n}.example` });
        await Subscription.create({
            companyId: c._id, planId: (await Plan.findOne({ code: plan }))!._id, status: 'ACTIVE',
            startedAt: inDays(-5), currentPeriodStart: inDays(-5), currentPeriodEnd: inDays(25),
        } as any);
        const role = (await Role.findOne({ name: 'COMPANY_ADMIN' }))!._id;
        const admin = await User.create({ name: `Admin ${n}`, email: `admin${n}@compat.example`, password: 'x'.repeat(60), role, companyId: c._id } as any);
        await Company.updateOne({ _id: c._id }, { $set: { adminId: admin._id } });
        return { id: String(c._id), token: f.tokenFor(admin, 'COMPANY_ADMIN', c) };
    };
    const get = (token: string, path: string) => request(f.app).get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`);

    it('runs with the rule enforced and exactly the four keys preserved', () => {
        expect(rules.getRuleMode('entitlement-resolution')).toBe('enforce');
        for (const key of COMPATIBILITY_KEYS) expect(EntitlementService.isPreservedLegacyKey(key), key).toBe(true);
        expect(EntitlementService.isPreservedLegacyKey('LIVE_MONITORING')).toBe(false);
    });

    it('Starter keeps task templates, recurring tasks, workflows and user reviews', async () => {
        const starter = await company('STARTER');
        for (const key of COMPATIBILITY_KEYS) {
            expect(await EntitlementService.hasFeature(starter.id, key), key).toBe(true);
        }
    });

    it('the gated endpoints answer Starter as before (no plan refusal)', async () => {
        const starter = await company('STARTER');
        const templates = await get(starter.token, '/company/task-templates');
        expect(templates.status, JSON.stringify(templates.body)).toBe(200);
        // Workflows: creating a status is gated by TASK_WORKFLOWS; a validation error (400), not 403, proves the gate passed.
        const status = await request(f.app).post('/api/v1/company/statuses').set('Authorization', `Bearer ${starter.token}`).send({});
        expect(status.status).not.toBe(403);
    });

    it('nothing else is preserved: a key the plan really lacks is still refused', async () => {
        const starter = await company('STARTER');
        expect(await EntitlementService.hasFeature(starter.id, 'LIVE_MONITORING')).toBe(false);
        expect(await EntitlementService.hasFeature(starter.id, 'DETAILED_MONITORING')).toBe(false);
    });

    it('Growth is unchanged', async () => {
        const growth = await company('GROWTH');
        for (const key of STARTER_DISABLED) expect(await EntitlementService.hasFeature(growth.id, key), key).toBe(true);
    });

    it('no plan definition, price or limit was changed', async () => {
        const starterAfter = JSON.parse(JSON.stringify(await Plan.findOne({ code: 'STARTER' }).lean()));
        expect(starterAfter).toEqual(starterBefore);
        const entitlements = (starterAfter.entitlements ?? starterAfter.features ?? {}) as Record<string, { enabled?: boolean }>;
        for (const key of STARTER_DISABLED) {
            if (entitlements[key]) expect(entitlements[key].enabled, key).toBe(false);
        }
    });
});
