/**
 * PR 10: database queries of entitlement checks, rule entitlement-resolution off vs shadow vs
 * enforce. Counted with mongoose debug on cold caches (the expensive case) and warm caches.
 * ENTITLEMENT_QUERY_REPORT=<file> also writes the table (for the PR report).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';

describe('database queries, entitlement-resolution off vs shadow vs enforce', () => {
    let f: AccessFixture;
    let rules: typeof import('../src/modules/access-control/access-rules');
    let EntitlementService: typeof import('../src/services/entitlement.service').EntitlementService;
    let FeatureAccessService: typeof import('../src/modules/companyadmin/settings/feature-access.service').FeatureAccessService;
    const table: Array<Record<string, unknown>> = [];

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rules = await import('../src/modules/access-control/access-rules');
        ({ EntitlementService } = await import('../src/services/entitlement.service'));
        ({ FeatureAccessService } = await import('../src/modules/companyadmin/settings/feature-access.service'));
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        rules.setRuleModeForTests('entitlement-resolution', 'off');
        console.log('\n[PR 10] queries per check\n' + JSON.stringify(table, null, 1));
        if (process.env.ENTITLEMENT_QUERY_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ENTITLEMENT_QUERY_REPORT, JSON.stringify(table, null, 1));
        }
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    const counted = async (run: () => Promise<unknown>) => {
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        try {
            await run();
        } finally {
            mongoose.set('debug', false);
        }
        return queries;
    };
    const cold = () => { EntitlementService.clearAllCache(); FeatureAccessService.clearAllCache(); };

    const measure = async (name: string, run: () => Promise<unknown>) => {
        const row: Record<string, unknown> = { check: name };
        for (const mode of ['off', 'shadow', 'enforce'] as Mode[]) {
            rules.setRuleModeForTests('entitlement-resolution', mode);
            // Refreshes the short-lived caches around the check (sign-in, company): on a slow machine
            // they run out between two modes, and their queries are not what is compared here.
            await run();
            cold();
            row[`${mode} cold`] = await counted(run);
            row[`${mode} warm`] = await counted(run);
        }
        table.push(row);
        return row;
    };

    it('hasFeature: the same queries in every mode for a key the plan has', async () => {
        const row = await measure('hasFeature(CHAT)', () => EntitlementService.hasFeature(f.companyId, 'CHAT'));
        expect(row['shadow cold']).toBe(row['off cold']);
        expect(row['enforce cold']).toBe(row['off cold']);
        expect(row['off warm']).toBe(0);
        expect(row['enforce warm']).toBe(0);
    });

    it('hasFeature for an unknown key: enforce never needs more than off', async () => {
        const row = await measure('hasFeature(NOT_A_FEATURE)', () => EntitlementService.hasFeature(f.companyId, 'NOT_A_FEATURE'));
        expect(row['enforce cold'] as number).toBeLessThanOrEqual(row['off cold'] as number);
    });

    it('getEntitlementDetails: shadow adds one Feature lookup to compare; enforce adds none', async () => {
        const row = await measure('getEntitlementDetails(TASK_TEMPLATES)', () => EntitlementService.getEntitlementDetails(f.companyId, 'TASK_TEMPLATES'));
        expect(row['shadow cold']).toBe((row['off cold'] as number) + 1);
        expect(row['enforce cold']).toBe(row['off cold']);
    });

    it('FeatureAccessService.checkAccess: unchanged by the rule', async () => {
        const row = await measure('checkAccess(enableChat)', () => FeatureAccessService.checkAccess(f.companyId, 'enableChat'));
        expect(row['enforce cold']).toBe(row['off cold']);
    });

    it('member view and admin summary: bounded, the same in every mode', async () => {
        const member = await measure('GET /access/features (member)', () => f.as('member', 'get', '/access/features'));
        const admin = await measure('GET /company/settings/entitlements (admin)', () => f.as('admin', 'get', '/company/settings/entitlements'));
        for (const row of [member, admin]) {
            expect(row['enforce cold']).toBe(row['off cold']);
            expect(row['off cold'] as number).toBeLessThan(40);
        }
    });
});
