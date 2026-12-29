/**
 * Organization features by plan: no company ids anywhere. The plan opens them, a plan or
 * subscription change is followed, and Super Admin choices survive a restart.
 * Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('organization features by plan', () => {
    let f: AccessFixture;
    let models: any, org: any, rollout: any, rules: any;
    const usePlan = async (code: string, over: object = {}) => {
        const plan = await models.Plan.findOne({ code });
        await models.Subscription.updateMany({ companyId: f.companyA._id }, { $set: { planId: plan._id, status: 'ACTIVE', ...over } });
        await org.refreshPlanCompanies();
    };
    /** What Settings asks before it shows the links. */
    const access = async () => {
        const get = async (path: string) => (await f.as('admin', 'get', path)).body.data;
        const [departments, approvals, delegations] = [await get('/departments/access'), await get('/organization-approvals/access'), await get('/organization-delegations/access')];
        return [departments.enabled, approvals.canManageWorkflows, delegations.canManage];
    };

    beforeAll(async () => {
        f = await createAccessFixture();
        models = {
            Plan: (await import('../src/modules/super-admin/plans/plans.model')).Plan,
            Subscription: (await import('../src/modules/super-admin/subscriptions/subscription.model')).Subscription,
            Feature: (await import('../src/modules/super-admin/features/features.model')).Feature,
            PlanFeature: (await import('../src/modules/super-admin/plan-features/plan-features.model')).PlanFeature,
        };
        org = await import('../src/modules/organization/organization-plan');
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        rollout.setOrganizationFoundationForTests('plan');
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    it('follows the plan of the company', async () => {
        await usePlan('ENTERPRISE');
        expect(await access()).toEqual([true, true, true]);
        expect((await f.as('member', 'get', '/organization-approvals/access')).body.data.canManageWorkflows).toBe(false);
        await usePlan('STARTER');
        expect(await access()).toEqual([false, false, false]);
        expect((await f.as('admin', 'get', '/departments')).status).toBe(404);
        await usePlan('GROWTH');
        expect(await access()).toEqual([true, true, true]);
    });

    it('stops when the subscription ends', async () => {
        await usePlan('ENTERPRISE', { status: 'CANCELLED' });
        expect(rollout.isOrganizationFoundationEnabled(f.companyA._id)).toBe(false);
        expect(rules.getRuleMode('organization-approvals', f.companyA._id)).toBe('off');
        await usePlan('ENTERPRISE');
        expect(rules.getRuleMode('organization-approvals', f.companyA._id)).toBe('enforce');
        expect(rules.getRuleMode('project-write', f.companyA._id)).toBe('off');
    });

    it('sets up existing plans once and keeps later choices', async () => {
        const [feature, enterprise] = await Promise.all([models.Feature.findOne({ key: org.ORGANIZATION_FEATURE_KEY }), models.Plan.findOne({ code: 'ENTERPRISE' })]);
        await models.PlanFeature.deleteMany({ featureId: feature._id });
        await models.Feature.deleteOne({ _id: feature._id });
        expect(await org.ensureOrganizationFeature()).toEqual({ featureCreated: true, plansIncluded: 2 });
        const created = await models.Feature.findOne({ key: org.ORGANIZATION_FEATURE_KEY });
        const enabled = await models.PlanFeature.countDocuments({ featureId: created._id, enabled: true });
        expect(enabled).toBe(2); // Growth and Enterprise, as custom roles
        // Unticked and saved in Super Admin > Plans, which removes the setting; then a restart.
        const { PlanService } = await import('../src/modules/super-admin/plans/plans.service');
        await PlanService.updatePlan(String(enterprise._id), { features: [] } as any);
        expect(await org.ensureOrganizationFeature()).toEqual({ featureCreated: false, plansIncluded: 0 });
        await usePlan('ENTERPRISE');
        expect(rollout.isOrganizationFoundationEnabled(f.companyA._id)).toBe(false);
    });
});
