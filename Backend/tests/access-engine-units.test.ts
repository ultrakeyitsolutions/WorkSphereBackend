/**
 * PR 8: building blocks of the centralized access engine, without a database: rule parsing,
 * the rollout comparison, public redaction, grant sources, the request context and the policy
 * registry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

const load = async () => {
    const rules = await import('../src/modules/access-control/access-rules');
    const rollout = await import('../src/modules/access-control/access-engine-rollout');
    const decision = await import('../src/modules/access-control/access-decision');
    const context = await import('../src/modules/access-control/access-context');
    const sources = await import('../src/modules/access-control/grant-source.types');
    return { rules, rollout, decision, context, sources };
};

describe('rule access-engine', () => {
    afterEach(async () => {
        const { rules } = await load();
        rules.setRuleModeForTests('access-engine', 'off');
    });

    it('is the eighth rule, off by default, and parsed like the others', async () => {
        const { rules } = await load();
        expect(rules.ACCESS_RULES).toContain('access-engine');
        // PR 9, PR 10, ORG 5, ORG 8 and ORG 9 added rules after it; the order of the first eight is unchanged.
        expect(rules.ACCESS_RULES).toHaveLength(13);
        expect(rules.ACCESS_RULES.indexOf('access-engine')).toBe(7);
        expect(rules.ACCESS_RULES[8]).toBe('company-member-permissions');
        expect(rules.ACCESS_RULES[9]).toBe('entitlement-resolution');
        expect(rules.ACCESS_RULES[10]).toBe('organization-permissions');
        expect(rules.ACCESS_RULES[11]).toBe('organization-delegation');
        expect(rules.ACCESS_RULES[12]).toBe('organization-approvals');
        expect(rules.parseRuleModes('', '').modes['access-engine']).toBe('off');
        expect(rules.parseRuleModes('access-engine', '').modes['access-engine']).toBe('enforce');
        // In both lists: shadow, as for every rule.
        expect(rules.parseRuleModes('access-engine', 'access-engine').modes['access-engine']).toBe('shadow');
        // Enabling it enables nothing else.
        const { modes } = rules.parseRuleModes('access-engine', '');
        for (const rule of rules.ACCESS_RULES.filter((r) => r !== 'access-engine')) expect(modes[rule]).toBe('off');
    });

    it('the test switch is refused outside tests', async () => {
        const { rules } = await load();
        const env = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
        process.env.NODE_ENV = 'production';
        delete process.env.VITEST;
        try {
            expect(() => rules.setRuleModeForTests('access-engine', 'enforce')).toThrow(/only available in tests/);
        } finally {
            process.env.NODE_ENV = env.NODE_ENV;
            if (env.VITEST !== undefined) process.env.VITEST = env.VITEST;
        }
    });
});

describe('rule company-member-permissions (PR 9)', () => {
    it('is off by default, parsed like the others, and enables nothing else', async () => {
        const { rules } = await load();
        const RULE = 'company-member-permissions';
        expect(rules.parseRuleModes('', '').modes[RULE]).toBe('off');
        expect(rules.parseRuleModes(RULE, '').modes[RULE]).toBe('enforce');
        expect(rules.parseRuleModes(RULE, RULE).modes[RULE]).toBe('shadow');
        const { modes } = rules.parseRuleModes(RULE, '');
        for (const rule of rules.ACCESS_RULES.filter((r) => r !== RULE)) expect(modes[rule]).toBe('off');
        // Enforcing every other rule leaves it off.
        const others = rules.ACCESS_RULES.filter((r) => r !== RULE).join(',');
        expect(rules.parseRuleModes(others, '').modes[RULE]).toBe('off');
    });
});

describe('rule entitlement-resolution (PR 10)', () => {
    it('is off by default, parsed like the others, and enables nothing else', async () => {
        const { rules } = await load();
        const RULE = 'entitlement-resolution';
        expect(rules.parseRuleModes('', '').modes[RULE]).toBe('off');
        expect(rules.parseRuleModes(RULE, '').modes[RULE]).toBe('enforce');
        expect(rules.parseRuleModes(RULE, RULE).modes[RULE]).toBe('shadow');
        const { modes } = rules.parseRuleModes(RULE, '');
        for (const rule of rules.ACCESS_RULES.filter((r) => r !== RULE)) expect(modes[rule]).toBe('off');
        const others = rules.ACCESS_RULES.filter((r) => r !== RULE).join(',');
        expect(rules.parseRuleModes(others, '').modes[RULE]).toBe('off');
    });
});

describe('per-organization rule modes (PR 10A3)', () => {
    const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';

    it('keeps only company-scoped rules, known modes and valid ids', async () => {
        const { rules } = await load();
        expect(rules.COMPANY_SCOPED_RULES).toEqual(['company-member-permissions', 'entitlement-resolution', 'organization-permissions', 'organization-delegation', 'organization-approvals']);
        const parsed = rules.parseCompanyRuleModes(
            `entitlement-resolution:shadow:${A}|${B.toUpperCase()}; company-member-permissions:enforce:${A}|not-an-id; ` +
                `project-write:enforce:${A}; access-engine:shadow:${B}; entitlement-resolution:loud:${A}; garbage`
        );
        expect(parsed.modes['entitlement-resolution']?.get(A)).toBe('shadow');
        expect(parsed.modes['entitlement-resolution']?.get(B)).toBe('shadow');
        expect(parsed.modes['company-member-permissions']?.get(A)).toBe('enforce');
        expect(parsed.modes['project-write']).toBeUndefined();
        expect(parsed.modes['access-engine']).toBeUndefined();
        // not-an-id, project-write, access-engine, the unknown mode and the malformed entry.
        expect(parsed.ignored).toBe(5);
        expect(rules.parseCompanyRuleModes(undefined)).toEqual({ modes: {}, ignored: 0 });
    });

    it('keeps the more cautious mode when a company is listed twice', async () => {
        const { rules } = await load();
        const parsed = rules.parseCompanyRuleModes(`entitlement-resolution:enforce:${A};entitlement-resolution:shadow:${A};entitlement-resolution:off:${B};entitlement-resolution:enforce:${B}`);
        expect(parsed.modes['entitlement-resolution']?.get(A)).toBe('shadow');
        expect(parsed.modes['entitlement-resolution']?.get(B)).toBe('enforce');
    });

    it('applies only to the listed company and only to company-scoped rules', async () => {
        const { rules } = await load();
        const before = rules.getRuleMode('entitlement-resolution');
        rules.setRuleModeForTests('entitlement-resolution', 'off');
        try {
            rules.setCompanyRuleModeForTests('entitlement-resolution', A, 'enforce');
            expect(rules.getRuleMode('entitlement-resolution', A)).toBe('enforce');
            expect(rules.getRuleMode('entitlement-resolution', A.toUpperCase())).toBe('enforce');
            expect(rules.getRuleMode('entitlement-resolution', B)).toBe('off');
            expect(rules.getRuleMode('entitlement-resolution')).toBe('off');
            expect(rules.getRuleMode('company-member-permissions', A)).toBe(rules.getRuleMode('company-member-permissions'));
            // Enforced for A only: a denial is refused for A and only noted for nobody else.
            expect(rules.applyRule('entitlement-resolution', false, { companyId: A })).toBe(false);
            expect(rules.applyRule('entitlement-resolution', false, { companyId: B })).toBe(true);
            expect(() => rules.setCompanyRuleModeForTests('project-write', A, 'enforce')).toThrow(/cannot be set per organization/);
        } finally {
            rules.setCompanyRuleModeForTests('entitlement-resolution', A, null);
            rules.setRuleModeForTests('entitlement-resolution', before);
        }
        expect(rules.getRuleMode('entitlement-resolution', A)).toBe(before);
    });
});

describe('decideThroughEngine', () => {
    const allowed = { allowed: true, reason: 'ALLOWED', layer: 'PERMISSION', policy: 'p' } as any;
    const refused = { allowed: false, reason: 'MISSING_PERMISSION', layer: 'PERMISSION', policy: 'p', http: { status: 403, message: 'no' } } as any;

    afterEach(async () => {
        const { rules, rollout } = await load();
        rules.setRuleModeForTests('access-engine', 'off');
        rollout.AccessEngineParity.reset();
    });

    it('off: only the existing check runs', async () => {
        const { rules, rollout } = await load();
        rules.setRuleModeForTests('access-engine', 'off');
        const engine = vi.fn(() => refused);
        expect(await rollout.decideThroughEngine('t', {}, () => allowed, engine)).toBe(allowed);
        expect(engine).not.toHaveBeenCalled();
    });

    it('shadow: the existing check decides; differences are recorded in both directions', async () => {
        const { rules, rollout } = await load();
        rules.setRuleModeForTests('access-engine', 'shadow');
        const observe = vi.fn(() => refused);
        expect(await rollout.decideThroughEngine('a', {}, () => allowed, observe)).toBe(allowed);
        expect(observe).toHaveBeenCalledWith(true);
        expect(await rollout.decideThroughEngine('b', {}, () => refused, () => allowed)).toBe(refused);
        expect(await rollout.decideThroughEngine('c', {}, () => refused, () => ({ ...refused, http: { status: 500, message: 'x' } }))).toBe(refused);
        expect(await rollout.decideThroughEngine('d', {}, () => allowed, () => allowed)).toBe(allowed);
        const snap = rollout.AccessEngineParity.snapshot();
        expect(snap.compared).toBe(4);
        expect(snap.differences.map((d) => d.direction)).toEqual(['LEGACY_ALLOWED_ENGINE_REFUSED', 'LEGACY_REFUSED_ENGINE_ALLOWED', 'STATUS_DIFFERS']);
    });

    it('shadow: an engine failure never changes the answer', async () => {
        const { rules, rollout } = await load();
        rules.setRuleModeForTests('access-engine', 'shadow');
        const answer = await rollout.decideThroughEngine('e', {}, () => allowed, () => { throw new Error('boom'); });
        expect(answer).toBe(allowed);
        expect(rollout.AccessEngineParity.snapshot().engineErrors).toBe(1);
    });

    it('enforce: only the engine runs', async () => {
        const { rules, rollout } = await load();
        rules.setRuleModeForTests('access-engine', 'enforce');
        const legacy = vi.fn(() => allowed);
        expect(await rollout.decideThroughEngine('f', {}, legacy, (observe) => ({ ...refused, observe }) as any)).toMatchObject({ allowed: false, observe: false });
        expect(legacy).not.toHaveBeenCalled();
    });
});

describe('public decisions', () => {
    it('hide policy internals and mask what would reveal a resource', async () => {
        const { decision } = await load();
        const full = decision.deny('CONFIDENTIAL_PROJECT', {
            layer: 'CONFIDENTIALITY', policy: 'PROJECT', rule: 'project-write', rolloutMode: 'enforce',
            trace: [{ layer: 'CONFIDENTIALITY', outcome: 'FAIL' }], http: { status: 403, message: 'x' },
        });
        expect(decision.toPublicDecision(full)).toEqual({ allowed: false, reason: 'NOT_AUTHORIZED_FOR_RESOURCE', message: 'You do not have permission to do this.' });
        for (const reason of ['OUT_OF_SCOPE', 'OTHER_COMPANY'] as const) {
            expect(decision.toPublicDecision(decision.deny(reason, { layer: 'RESOURCE', policy: 'x' })).reason).toBe('NOT_AUTHORIZED_FOR_RESOURCE');
        }
        expect(decision.toPublicDecision(decision.deny('PERMISSION_REVOKED', { layer: 'PERMISSION', policy: 'x' })))
            .toEqual({ allowed: false, reason: 'PERMISSION_REVOKED', message: 'Your administrator has turned this off for you.' });
        expect(decision.toPublicDecision(decision.allow({ layer: 'ROLE', policy: 'x' }))).toEqual({ allowed: true, reason: null, message: null });
        const stripped = decision.withoutDiagnostics(full);
        expect(stripped).not.toHaveProperty('trace');
        expect(stripped).not.toHaveProperty('http');
        expect(stripped.reason).toBe('CONFIDENTIAL_PROJECT');
    });

    it('every reason has a plain message', async () => {
        const { decision } = await load();
        for (const reason of decision.ACCESS_REASONS.filter((r) => r !== 'ALLOWED')) {
            expect(decision.publicMessage(reason)).toEqual(expect.any(String));
        }
    });
});

describe('grant sources', () => {
    it('registers the implemented sources and keeps Department as a future extension', async () => {
        const { sources } = await load();
        expect(sources.GRANT_SOURCES.map((s) => s.type)).toEqual([...sources.PERMISSION_SOURCE_TYPES]);
        // ORG 5: department policies are an implemented source (applied under rule organization-permissions).
        expect(sources.isImplementedSource('DEPARTMENT')).toBe(true);
        expect(sources.isImplementedSource('SUB_DEPARTMENT')).toBe(true);
        for (const type of ['COMPANY', 'ROLE', 'MEMBER', 'MANAGER', 'TEAM', 'PROJECT'] as const) expect(sources.isImplementedSource(type)).toBe(true);
        expect(sources.isImplementedSource('GROUP' as any)).toBe(false);
        // ORG 12.1D (D5): the unused provider registry was removed; each source is read by its own service.
        expect('registerPermissionSourceProvider' in sources).toBe(false);
        expect('registeredProviders' in sources).toBe(false);
    });

    it('describes where a member permission comes from, revokes as DENY', async () => {
        const { sources } = await load();
        const found = sources.memberPermissionSources({
            userId: 'u', companyId: 'c', roleName: 'User', permissionKey: 'QUICK_MEETING_CREATE', baseRolePermissions: [],
            defaultOn: true, grantedPermissions: [], revokedPermissions: ['QUICK_MEETING_CREATE'],
        });
        expect(found.map((s) => [s.sourceType, s.effect, s.sourceRef?.collection])).toEqual([
            ['ROLE', 'ALLOW', 'DEFAULT_ON_MEMBER_PERMISSIONS'],
            ['MEMBER', 'DENY', 'users.revokedPermissions'],
        ]);
    });
});

describe('request context', () => {
    afterEach(async () => {
        const { rules } = await load();
        rules.setRuleModeForTests('access-engine', 'off');
    });

    it('reuses a value within one policy revision, recomputes after a change, forgets failures', async () => {
        const { context } = await load();
        const ctx = new context.AccessRequestContext();
        const compute = vi.fn(async () => 1);
        await ctx.memo('k', compute);
        await ctx.memo('k', compute);
        expect(compute).toHaveBeenCalledTimes(1);
        context.bumpPolicyRevision();
        await ctx.memo('k', compute);
        expect(compute).toHaveBeenCalledTimes(2);
        // Keys are separate (company, person, resource, action are part of them).
        await ctx.memo('k2', compute);
        expect(compute).toHaveBeenCalledTimes(3);
        const failing = vi.fn(async () => { throw new Error('x'); });
        await expect(ctx.memo('f', failing)).rejects.toThrow('x');
        await expect(ctx.memo('f', failing)).rejects.toThrow('x');
        expect(failing).toHaveBeenCalledTimes(2);
        expect(ctx.stats).toEqual({ hits: 1, misses: 5 });
    });

    it('memoizeInRequest reuses only inside a context and only while the engine is on', async () => {
        const { context, rules } = await load();
        const compute = vi.fn(async () => 'v');
        await context.memoizeInRequest('x', compute);
        await context.memoizeInRequest('x', compute);
        expect(compute).toHaveBeenCalledTimes(2); // no context
        await context.runWithAccessContext(async () => {
            await context.memoizeInRequest('x', compute);
            await context.memoizeInRequest('x', compute);
        });
        expect(compute).toHaveBeenCalledTimes(4); // engine off
        rules.setRuleModeForTests('access-engine', 'shadow');
        await context.runWithAccessContext(async () => {
            await context.memoizeInRequest('x', compute);
            await context.memoizeInRequest('x', compute);
        });
        expect(compute).toHaveBeenCalledTimes(5);
        // A second request starts empty.
        await context.runWithAccessContext(async () => { await context.memoizeInRequest('x', compute); });
        expect(compute).toHaveBeenCalledTimes(6);
    });
});

describe('resource policy registry', () => {
    it('covers every domain, documents it, and refuses what it cannot evaluate', async () => {
        const { RESOURCE_POLICIES, evaluateWithPolicy } = await import('../src/modules/access-control/resource-policies');
        const types = ['PROJECT', 'TASK', 'TEAM', 'MEETING', 'CALENDAR', 'MANAGER_WORKSPACE', 'ATTENDANCE', 'LEAVE', 'TIMESHEET', 'REPORT',
            'MONITORING', 'STATUS_UPDATE', 'USER_REVIEW', 'ESCALATION', 'TASK_TEMPLATE', 'COMPANY_DIRECTORY', 'MEMBER_MANAGEMENT', 'MODULE_ACCESS', 'PERMISSION_MANAGEMENT',
            // ORG 1: read-only departments
            'DEPARTMENT'];
        expect(Object.keys(RESOURCE_POLICIES).sort()).toEqual([...types].sort());
        for (const policy of Object.values(RESOURCE_POLICIES)) {
            expect(policy.existingAuthorization.length).toBeGreaterThan(0);
            expect(policy.centralEntryPoint).toMatch(/AccessControlService/);
            expect(policy.tests.length).toBeGreaterThan(0);
            expect(typeof policy.evaluate).toBe('function');
        }
        const subject = { userId: '0'.repeat(24), companyId: '1'.repeat(24), role: 'User' };
        expect(await evaluateWithPolicy({ subject, resourceType: 'REPORT', action: 'DELETE' } as any)).toMatchObject({ allowed: false, reason: 'NOT_IMPLEMENTED' });
        expect(await evaluateWithPolicy({ subject: { ...subject, companyId: '' }, resourceType: 'REPORT', action: 'VIEW' } as any)).toMatchObject({ allowed: false, reason: 'NOT_AUTHENTICATED' });
    });
});
