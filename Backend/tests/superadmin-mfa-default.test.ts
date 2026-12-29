import { afterEach, describe, expect, it, vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('two-factor for superadmins', () => {
    it.each([[undefined, true], ['', true], ['false', false], ['true', true]])('setting %s -> required: %s', async (value, required) => {
        vi.resetModules();
        vi.stubEnv('SUPER_ADMIN_MFA_REQUIRED', value as string);
        expect((await import('../src/config/env')).env.SUPER_ADMIN_MFA_REQUIRED).toBe(required);
    });
});
