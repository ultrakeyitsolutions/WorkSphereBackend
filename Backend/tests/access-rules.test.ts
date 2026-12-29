import { afterEach, describe, expect, it, vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../src/config/logger', () => ({ logger: { warn, info: vi.fn(), error: vi.fn() } }));

const USER = '0123456789abcdef01234567';
const COMPANY = 'abcdef0123456789abcdef01';

/** Loads the module as a fresh process with these settings would. */
async function load(settings: { enforced?: string; shadow?: string } = {}) {
    vi.resetModules();
    warn.mockClear();
    vi.stubEnv('ACCESS_RULES_ENFORCED', settings.enforced);
    vi.stubEnv('ACCESS_RULES_SHADOW', settings.shadow);
    return import('../src/modules/access-control/access-rules');
}

afterEach(() => vi.unstubAllEnvs());

describe('access rule modes', () => {
    it('are all off when nothing is configured', async () => {
        const { ACCESS_RULES, getRuleMode } = await load();
        expect(ACCESS_RULES.map(getRuleMode)).toEqual(ACCESS_RULES.map(() => 'off'));
        expect(warn).not.toHaveBeenCalled();
    });

    it('are set per rule, ignoring case, spaces and empty entries', async () => {
        const { getRuleMode } = await load({ enforced: ' Company-Role ,,', shadow: 'task-write, project-write' });
        expect(getRuleMode('company-role')).toBe('enforce');
        expect(getRuleMode('task-write')).toBe('shadow');
        expect(getRuleMode('project-write')).toBe('shadow');
        expect(getRuleMode('admin-endpoints')).toBe('off');
    });

    it('use shadow when a rule is in both lists', async () => {
        const { getRuleMode } = await load({ enforced: 'company-role', shadow: 'company-role' });
        expect(getRuleMode('company-role')).toBe('shadow');
    });

    it('ignore unknown names, including "all", and warn without repeating the value', async () => {
        const { ACCESS_RULES, getRuleMode } = await load({ enforced: 'all,compny-role', shadow: '*' });
        expect(ACCESS_RULES.map(getRuleMode)).toEqual(ACCESS_RULES.map(() => 'off'));
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('compny-role');
    });
});

describe('applyRule', () => {
    it('off: continues and logs nothing, whatever the new check says', async () => {
        const { applyRule } = await load();
        expect(applyRule('project-write', false)).toBe(true);
        expect(applyRule('project-write', true)).toBe(true);
        expect(warn).not.toHaveBeenCalled();
    });

    it('shadow: continues, and logs only would-be refusals', async () => {
        const { applyRule } = await load({ shadow: 'project-write' });
        expect(applyRule('project-write', true)).toBe(true);
        expect(warn).not.toHaveBeenCalled();
        expect(applyRule('project-write', false, { reason: 'NO_PROJECT_ACCESS', userId: USER, companyId: COMPANY })).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toMatchObject({
            accessRule: 'project-write', mode: 'shadow', reason: 'NO_PROJECT_ACCESS', userId: USER, companyId: COMPANY,
        });
    });

    it('enforce: returns the decision of the new check', async () => {
        const { applyRule } = await load({ enforced: 'project-write' });
        expect(applyRule('project-write', true)).toBe(true);
        expect(applyRule('project-write', false)).toBe(false);
        // Other rules are unaffected.
        expect(applyRule('task-write', false)).toBe(true);
    });

    it('never logs personal data or tokens, even when a caller passes them', async () => {
        const { applyRule } = await load({ shadow: 'task-write' });
        applyRule('task-write', false, {
            reason: 'person@example.com asked', userId: 'person@example.com',
            resourceType: 'Bearer abc.def', resourceId: 'eyJhbGciOi.secret.token',
            ...({ email: 'person@example.com', token: 'secret-token' } as object),
        });
        const logged = JSON.stringify(warn.mock.calls);
        for (const value of ['person@example.com', 'Bearer', 'eyJhbGciOi', 'secret-token']) {
            expect(logged).not.toContain(value);
        }
    });
});
