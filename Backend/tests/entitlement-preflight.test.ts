/**
 * PR 10M: the read-only entitlement preflight, against fixtures in an isolated database only.
 * Checks each finding on known data, that nothing is written, and that the report holds ids and
 * counts only. ENTITLEMENT_PREFLIGHT_REPORT=<file> also writes the report there (for the PR).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { writeFileSync } from 'fs';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import type { EntitlementPreflightReport } from '../src/modules/entitlements/entitlement-preflight';

const DAY = 86_400_000;
const inDays = (d: number) => new Date(Date.now() + d * DAY);

let f: AccessFixture;
let report: EntitlementPreflightReport;
let ids: Record<string, string>;
let planIds: Record<string, string>;
let hashBefore: unknown;
let hashAfter: unknown;

beforeAll(async () => {
    f = await createAccessFixture();
    const { Company } = await import('../src/modules/super-admin/companies/company.model');
    const { Subscription } = await import('../src/modules/super-admin/subscriptions/subscription.model');
    const { Plan } = await import('../src/modules/super-admin/plans/plans.model');
    const { Feature } = await import('../src/modules/super-admin/features/features.model');
    const { CompanySettings } = await import('../src/modules/companyadmin/settings/company-settings.model');
    const { CompanyModuleAccess } = await import('../src/modules/companyadmin/module-access/module-access.model');
    const { Project } = await import('../src/modules/companyadmin/projects/project.model');
    planIds = Object.fromEntries((await Plan.find({}, 'code').lean()).map((p: any) => [p.code, String(p._id)]));

    let n = 0;
    const company = async (code: string | null, subs: Array<{ status: string; end: number }> = []) => {
        const c = await Company.create({ name: `Preflight ${++n}`, slug: `pf-${n}`, tenantId: `t-pf-${n}`, companyEmail: `o${n}@pf.example` });
        for (const s of subs) {
            await Subscription.create({ companyId: c._id, planId: planIds[code!], status: s.status, startedAt: inDays(-60), currentPeriodStart: inDays(-30), currentPeriodEnd: inDays(s.end) } as any);
        }
        return String(c._id);
    };
    ids = {
        starter: await company('STARTER', [{ status: 'ACTIVE', end: 20 }]),
        starterExpired: await company('STARTER', [{ status: 'EXPIRED', end: -10 }]),
        pastGrace: await company('GROWTH', [{ status: 'ACTIVE', end: -5 }]),
        grace: await company('ENTERPRISE', [{ status: 'TRIALING', end: -1 }]),
        twoLive: await company('ENTERPRISE', [{ status: 'ACTIVE', end: 10 }, { status: 'TRIALING', end: 5 }]),
        none: await company(null),
    };
    // A toggle on although the Starter plan does not include it; user reviews switched on explicitly.
    await CompanySettings.create({ companyId: ids.starter, features: { enableLiveMonitoring: true, enableChat: true } } as any);
    await CompanyModuleAccess.create({ companyId: ids.starter, globalSettings: { 'user-reviews': true, 'live-monitoring': true } } as any);
    // Four projects against Starter's limit of three (a downgrade leaves data in place).
    for (let i = 0; i < 4; i++) {
        await Project.create({ companyId: new Types.ObjectId(ids.starter), name: `PF${i}`, type: 'New', priority: 'Medium', startDate: inDays(-1), endDate: inDays(9), createdById: new Types.ObjectId() } as any);
    }
    // A second spelling of an existing key (inactive): a duplicate definition.
    await Feature.collection.insertOne({ key: 'live-monitoring', name: 'Live monitoring (old)', description: 'old', category: 'MONITORING', type: 'BOOLEAN', isActive: false } as any);

    const db = mongoose.connection.db!;
    hashBefore = (await db.command({ dbHash: 1 })).md5;
    const { runEntitlementPreflight } = await import('../src/modules/entitlements/entitlement-preflight');
    report = await runEntitlementPreflight(db as any, { sampleSize: 50 });
    hashAfter = (await db.command({ dbHash: 1 })).md5;
    if (process.env.ENTITLEMENT_PREFLIGHT_REPORT) writeFileSync(process.env.ENTITLEMENT_PREFLIGHT_REPORT, JSON.stringify(report, null, 2));
}, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await f?.stop(); }, 60_000);

describe('entitlement preflight (fixtures only)', () => {
    it('writes nothing', () => {
        expect(hashAfter).toBe(hashBefore);
        expect(report.readOnly).toBe(true);
    });

    it('counts the catalogue: every catalogue key defined, USER_REVIEW_LINKS not, one duplicate', () => {
        expect(report.totals.plans).toBe(3);
        expect(report.catalogue.missingDefinitions).toEqual([]);
        expect(report.catalogue.unresolvedRequestedKeys).toEqual(['USER_REVIEW_LINKS']);
        expect(report.catalogue.duplicateKeys).toEqual([{ canonical: 'LIVE_MONITORING', featureIds: expect.any(Array) }]);
        expect(report.catalogue.duplicateKeys[0].featureIds).toHaveLength(2);
        expect(report.planMappings.orphaned.count).toBe(0);
        expect(report.planMappings.invalidLimits.count).toBe(0);
    });

    it('lists what exact matching would change, per plan and key', () => {
        const starter = planIds.STARTER;
        const reductions = report.exactMatching.possibleReductions.map((r) => `${r.planId === starter ? 'STARTER' : r.planId}:${r.key}:${r.preserved}`);
        expect(reductions.sort()).toEqual(
            ['STARTER:RECURRING_TASKS:false', 'STARTER:TASK_TEMPLATES:false', 'STARTER:TASK_WORKFLOWS:false',
                ...['ENTERPRISE', 'GROWTH', 'STARTER'].map((p) => `${p === 'STARTER' ? 'STARTER' : planIds[p]}:USER_REVIEW_LINKS:true`)].sort()
        );
        expect(report.exactMatching.possibleIncreases).toEqual([]);
        // Only companies with a valid subscription on Starter are affected (preserved key excluded).
        expect(report.exactMatching.companiesAffected.samples).toEqual([ids.starter]);
        expect(report.exactMatching.companiesAffected.byPlan).toEqual({ [starter]: 1 });
        // Without preservation: every company with a valid subscription (USER_REVIEW_LINKS on every plan).
        const valid = [ids.starter, ids.grace, ids.twoLive, String(f.companyA._id), String(f.companyB._id)];
        expect(report.exactMatching.companiesAffectedWithoutPreservation.samples.sort()).toEqual(valid.sort());
    });

    it('reports status inconsistencies with the one validity policy', () => {
        expect(report.subscriptions.liveStatusPastGrace.samples).toHaveLength(1);
        expect(report.subscriptions.inGrace.count).toBe(1);
        expect(report.subscriptions.multipleLive.samples).toEqual([ids.twoLive]);
        expect(report.subscriptions.companiesWithoutSubscription.samples).toEqual([ids.none]);
        expect(report.subscriptions.unknownStatus.count).toBe(0);
        expect(report.subscriptions.byStatus).toMatchObject({ ACTIVE: 5, TRIALING: 2, EXPIRED: 1 });
    });

    it('finds toggles and modules on without the entitlement, and quotas over the limit', () => {
        // Stored values (schema defaults are on): the settings screen hides them, the checks refuse them.
        const only = { count: 1, samples: [ids.starter] };
        expect(report.featuresEnabledWithoutEntitlement).toEqual({
            enableLiveMonitoring: only, enableDetailedMonitoring: only, enableAttendanceAdjustments: only, enableTimesheets: only,
        });
        expect(report.modulesEnabledWithoutEntitlement['live-monitoring']).toEqual(only);
        expect(report.modulesEnabledWithoutEntitlement.chat).toBeUndefined();
        expect(report.quotas.projects.overLimit.samples).toEqual([ids.starter]);
    });

    it('USER_REVIEW_LINKS: included today through USERS, by no exact definition, preserved', () => {
        const u = report.userReviewLinks;
        expect(u.defined).toBe(false);
        expect(u.preserved).toBe(true);
        expect(Object.values(u.includedByPlanLegacy)).toEqual([true, true, true]);
        expect(Object.values(u.includedByPlanExact)).toEqual([false, false, false]);
        expect(u.companiesLosingItIfNotPreserved.count).toBe(5);
        expect(u.modulesExplicitlyEnabled.samples).toEqual([ids.starter]);
    });

    it('holds ids and counts only', () => {
        const text = JSON.stringify(report);
        expect(text).not.toMatch(/@|price|Preflight \d|Starter Plan|Enterprise Plan|currency|INR/);
    });
});
