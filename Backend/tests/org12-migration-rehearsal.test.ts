/**
 * ORG 12M: migration and rollback rehearsal on a disposable in-memory MongoDB replica set with
 * synthetic data only. Never run against a real database.
 *
 * ORG 12 adds no data migration. Its only database change is five additive indexes
 * ({companyId, createdAt, _id}) on the history and event collections. The rehearsal:
 *   1. starts from the pre-ORG 12 state (the five indexes absent) with synthetic history;
 *   2. runs the real index step (ensureIndexes, as `npm run db:indexes`) twice: the indexes are
 *      created, nothing is dropped, no document changes, the second run is a no-op;
 *   3. runs the read-only organization preflight and checks it wrote nothing;
 *   4. rolls back: the foundation off closes the ORG 12 endpoints; dropping the five indexes leaves
 *      every document as it was and the analytics still answer (slower, same result);
 *   5. re-applies.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

/**
 * ORG 12 found that the Notification idempotency index could not be created (sparse mixed with
 * partialFilterExpression). Fixed in ORG 12.1B (tests/notification-idempotency-index.test.ts): every
 * model's indexes must now install.
 */
const PRE_EXISTING_INDEX_FAILURES: string[] = [];
const failedModels = (lines: string[], tag: string) => lines.filter((l) => l.startsWith(tag) && !l.includes('ensured for'))
    .map((l) => /\[Indexes\] (\w+):/.exec(l)?.[1]).filter(Boolean).sort();

const NEW_INDEXES: Array<[string, string]> = [
    ['DepartmentHistory', 'company_history_recent'],
    ['TeamHistory', 'company_team_history_recent'],
    ['DepartmentMembershipEvent', 'company_membership_events_recent'],
    ['OrgDelegationEvent', 'company_delegation_events_recent'],
    ['OrgApprovalEvent', 'company_approval_events_recent'],
];

describe('ORG 12M migration and rollback rehearsal (in-memory, synthetic)', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let ensureIndexes: typeof import('../src/database/ensure-indexes').ensureIndexes;
    let cache: typeof import('../src/modules/organization/analytics/org-analytics.cache');
    const log: string[] = [];

    const db = () => mongoose.connection.db!;
    const collectionOf = (model: string) => mongoose.model(model).collection.name;
    const indexNames = async (model: string) => {
        try { return (await db().collection(collectionOf(model)).indexes()).map((i: any) => i.name as string); } catch { return [] as string[]; }
    };
    /** Every collection's document count and every index name: the database's observable state. */
    const snapshot = async () => {
        const out: Record<string, { count: number; indexes: string[] }> = {};
        for (const c of await db().listCollections().toArray()) {
            const col = db().collection(c.name);
            out[c.name] = { count: await col.countDocuments(), indexes: (await col.indexes()).map((i: any) => i.name).sort() };
        }
        return out;
    };
    type Snapshot = Awaited<ReturnType<typeof snapshot>>;
    /** Same documents: every collection of `base` keeps its count; a collection the index step created is empty. */
    const expectSameData = (base: Snapshot, now: Snapshot) => {
        for (const [c, v] of Object.entries(base)) expect(now[c]?.count, c).toBe(v.count);
        for (const [c, v] of Object.entries(now)) if (!(c in base)) expect(v.count, `${c} (created by the index step)`).toBe(0);
    };
    /** Same indexes as `base` on every collection of `base`. */
    const expectSameIndexes = (base: Snapshot, now: Snapshot) => {
        for (const [c, v] of Object.entries(base)) expect(now[c]?.indexes, c).toEqual(v.indexes);
    };
    const dropNew = async () => {
        for (const [model, name] of NEW_INDEXES) {
            if ((await indexNames(model)).includes(name)) await db().collection(collectionOf(model)).dropIndex(name);
        }
    };
    const overview = async () => {
        cache.clearOrganizationAnalyticsCache();
        const res = await f.as('admin', 'get', '/organization-analytics/overview?fresh=1');
        expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
        // generatedAt and the rolling window (last 30 days ending now) move with the clock.
        const { generatedAt, filters, ...rest } = res.body.data;
        const { from, to, ...otherFilters } = filters ?? {};
        return { ...rest, filters: otherFilters };
    };

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ ensureIndexes } = await import('../src/database/ensure-indexes'));
        cache = await import('../src/modules/organization/analytics/org-analytics.cache');
        // Register every model the index step covers.
        await import('../src/modules/organization/department-history.model');
        await import('../src/modules/teams/organization/team-history.model');
        await import('../src/modules/organization/memberships/membership-event.model');
        await import('../src/modules/organization/delegations/delegation.model');
        await import('../src/modules/organization/approvals/approval.models');
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        rollout.setOrganizationFoundationForTests('pilot', [f.companyId]);

        // Synthetic organization with history.
        const dept = await f.as('admin', 'post', '/departments', { name: 'Rehearsal Engineering' });
        expect(dept.status, JSON.stringify(dept.body)).toBe(201);
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        await DepartmentHistory.insertMany(Array.from({ length: 50 }, (_, i) => ({
            companyId: f.companyA._id, departmentId: new Types.ObjectId(dept.body.data.department.id), action: 'UPDATED', version: 1,
            actorId: new Types.ObjectId(f.actors.admin.userId), createdAt: new Date(Date.now() - i * 86_400_000),
        })), { timestamps: false } as any);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        if (process.env.ORG12_REHEARSAL_OUT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ORG12_REHEARSAL_OUT, log.join('\n') + '\n');
        }
        await f?.stop();
    }, 60_000);

    it('applies, verifies, rolls back and re-applies without changing any document', async () => {
        // 1. pre-ORG 12 state: every earlier schema index present (as on a deployed database), the five ORG 12 ones absent
        await ensureIndexes(() => undefined);
        await dropNew();
        for (const [model, name] of NEW_INDEXES) expect(await indexNames(model), model).not.toContain(name);
        const before = await snapshot();
        const resultBefore = await overview();
        log.push(`pre-state: ${Object.keys(before).length} collections, ${Object.values(before).reduce((n, c) => n + c.count, 0)} documents; ORG 12 indexes absent`);

        // 2. index step, twice
        const first = await ensureIndexes((m) => log.push(`ensureIndexes#1 ${m}`));
        expect(failedModels(log, 'ensureIndexes#1')).toEqual(PRE_EXISTING_INDEX_FAILURES);
        expect(first.failed).toBe(PRE_EXISTING_INDEX_FAILURES.length);
        const afterApply = await snapshot();
        for (const [model, name] of NEW_INDEXES) expect(await indexNames(model), model).toContain(name);
        for (const [c, v] of Object.entries(before)) {
            for (const idx of v.indexes) expect(afterApply[c]?.indexes, `${c}: ${idx} dropped`).toContain(idx);
        }
        expectSameData(before, afterApply);
        const second = await ensureIndexes((m) => log.push(`ensureIndexes#2 ${m}`));
        expect(failedModels(log, 'ensureIndexes#2')).toEqual(PRE_EXISTING_INDEX_FAILURES);
        expect(await snapshot()).toEqual(afterApply);
        log.push(`apply: 5 indexes created, 0 dropped; index failures: ${PRE_EXISTING_INDEX_FAILURES.length}, document counts unchanged; second run changed nothing`);

        // same answers with and without the indexes
        expect(await overview()).toEqual(resultBefore);

        // 3. read-only preflight
        const { runOrganizationPreflight } = await import('../src/modules/organization/organization-preflight');
        const report = await runOrganizationPreflight(db() as any, { companyId: f.companyId, sampleSize: 0 });
        expect(report).toBeTruthy();
        expect(await snapshot()).toEqual(afterApply);
        log.push('preflight: completed, wrote nothing');

        // 4. rollback: feature off, then indexes dropped
        rollout.setOrganizationFoundationForTests('off');
        expect((await f.as('admin', 'get', '/organization-analytics/overview')).status).toBe(404);
        expectSameData(before, await snapshot());
        rollout.setOrganizationFoundationForTests('pilot', [f.companyId]);
        await dropNew();
        const afterRollback = await snapshot();
        expectSameData(before, afterRollback);
        expectSameIndexes(before, afterRollback);
        expect(await overview()).toEqual(resultBefore);
        log.push('rollback: foundation off closes ORG 12 endpoints; dropping the 5 indexes restores the exact pre-state; analytics still answer identically');

        // 5. re-apply
        expect((await ensureIndexes(() => undefined)).failed).toBe(PRE_EXISTING_INDEX_FAILURES.length);
        expect(await snapshot()).toEqual(afterApply);
        log.push('re-apply: identical to the first application');
    }, 300_000);
});
