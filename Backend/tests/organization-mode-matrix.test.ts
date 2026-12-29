/**
 * ORG 12H: the three organization rules (organization-permissions, organization-delegation,
 * organization-approvals) in every combination of off / shadow / enforce, plus the organization
 * foundation off, against the real Express app and an isolated in-memory MongoDB replica set
 * (synthetic data only).
 *
 * For each of the 27 combinations it checks what each surface exposes, that a published policy
 * changes a decision only where organization-permissions is enforced (whatever the other two say),
 * and that no request switches another rule on. The per-rule suites cover behaviour in depth; this
 * file covers the mixed states between them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import { asCompanyBAdmin } from './helpers/org-foreign-member';

type Mode = 'off' | 'shadow' | 'enforce';
const MODES: Mode[] = ['off', 'shadow', 'enforce'];
const COMBINATIONS = MODES.flatMap((p) => MODES.flatMap((d) => MODES.map((ap) => ({ p, d, ap }))));

describe('ORG 12H organization rule mode matrix', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let ctx: typeof import('../src/modules/access-control/access-context');
    let AccessControlService: typeof import('../src/modules/access-control/access-control.service').AccessControlService;
    let a = '';

    const set = (p: Mode | null, d: Mode | null, ap: Mode | null) => {
        rules.setCompanyRuleModeForTests('organization-permissions', a, p);
        rules.setCompanyRuleModeForTests('organization-delegation', a, d);
        rules.setCompanyRuleModeForTests('organization-approvals', a, ap);
    };
    const general = (permission: string) => ctx.runWithAccessContext(async () =>
        (await AccessControlService.decidePermissions({ userId: f.actors.member.userId, companyId: a, role: f.actors.member.role } as any, [permission])).allowed);

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ctx = await import('../src/modules/access-control/access-context');
        ({ AccessControlService } = await import('../src/modules/access-control/access-control.service'));
        const models = await import('../src/modules/organization/permissions/org-permission.models');
        await Promise.all([models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        rollout.setOrganizationFoundationForTests('pilot', [a]);

        // One published company policy: deny PROJECT_UPDATE to everyone it applies to.
        const api = (p: string) => `/organization-permissions${p}`;
        const target = { targetType: 'COMPANY' };
        const saved = await f.as('admin', 'put', api('/policy/draft'), { target, rules: [{ permission: 'PROJECT_UPDATE', state: 'DENY' }], draftVersion: null, reason: 'matrix' });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        const preview = await f.as('admin', 'post', api('/policy/preview'), { target });
        const published = await f.as('admin', 'post', api('/policy/publish'), {
            target, draftVersion: saved.body.data.draftVersion, companyRevision: preview.body.data.basis.companyRevision, confirm: true, reason: 'matrix',
        });
        expect(published.status, JSON.stringify(published.body)).toBe(200);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        if (rules) set(null, null, null);
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    it.each(COMBINATIONS)('permissions=$p delegation=$d approvals=$ap', async ({ p, d, ap }) => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        set(p, d, ap);
        const delegationOn = p !== 'off' && d !== 'off';

        // organization-permissions
        const mine = await f.as('member', 'get', '/organization-permissions/me');
        expect(mine.status).toBe(200);
        expect(mine.body.data.organizationPolicies).toBe(p === 'off' ? 'OFF' : p === 'enforce' ? 'APPLIED' : 'NOT_APPLIED_YET');
        expect(await general('PROJECT_UPDATE'), 'policy DENY applies only in enforce').toBe(p !== 'enforce');

        // organization-delegation: needs organization-permissions; applied only when both enforce
        const dAccess = await f.as('admin', 'get', '/organization-delegations/access');
        expect(dAccess.body.data).toMatchObject({ enabled: delegationOn, enforced: p === 'enforce' && d === 'enforce' });
        expect((await f.as('admin', 'get', '/organization-delegations/dashboard')).status).toBe(delegationOn ? 200 : 404);

        // organization-approvals: independent of the other two; submitting only in enforce
        const apAccess = await f.as('admin', 'get', '/organization-approvals/access');
        expect(apAccess.body.data).toMatchObject({ enabled: ap !== 'off', rolloutMode: ap, canSubmit: ap === 'enforce' });
        expect((await f.as('admin', 'get', '/organization-approvals/requests')).status).toBe(ap === 'off' ? 404 : 200);

        // analytics depend on the foundation only
        expect((await f.as('admin', 'get', '/organization-analytics/access')).status).toBe(200);

        // no request switched any rule
        expect([rules.getRuleMode('organization-permissions', a), rules.getRuleMode('organization-delegation', a), rules.getRuleMode('organization-approvals', a)]).toEqual([p, d, ap]);
    });

    it('foundation off: every organization surface is closed and the policy has no effect, even with all three rules enforced', async () => {
        set('enforce', 'enforce', 'enforce');
        rollout.setOrganizationFoundationForTests('off');
        try {
            expect((await f.as('member', 'get', '/organization-permissions/me')).body.data.organizationPolicies).toBe('OFF');
            expect((await f.as('admin', 'get', '/organization-permissions/catalogue')).status).toBe(404);
            expect((await f.as('admin', 'get', '/organization-delegations/dashboard')).status).toBe(404);
            expect((await f.as('admin', 'get', '/organization-approvals/requests')).status).toBe(404);
            expect((await f.as('admin', 'get', '/organization-analytics/overview')).status).toBe(404);
            expect(await general('PROJECT_UPDATE')).toBe(true);
        } finally {
            rollout.setOrganizationFoundationForTests('pilot', [a]);
        }
    });

    it('another company with the foundation off is unaffected by this company\u2019s rules', async () => {
        set('enforce', 'enforce', 'enforce');
        const b = String(f.companyB._id);
        expect(rules.getRuleMode('organization-permissions', b)).toBe('off');
        expect(rules.getRuleMode('organization-delegation', b)).toBe('off');
        expect(rules.getRuleMode('organization-approvals', b)).toBe('off');
        expect((await asCompanyBAdmin(f, 'get', '/organization-delegations/dashboard')).status).toBe(404);
        expect((await asCompanyBAdmin(f, 'get', '/organization-approvals/requests')).status).toBe(404);
    });
});
