/**
 * PR 9E/9F: member permission preflight, migration, resume and rollback, only against the
 * isolated local database. Checks the plan per kind of membership, that the dry run and the
 * preflight write nothing, that apply is idempotent and detects changes made meanwhile, that an
 * interrupted run resumes, that rollback never gives back revoked access, and that a large
 * synthetic dataset is processed in bounded batches.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { assertLocalUri, DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Migration = typeof import('../src/modules/access-control/member-permission-migration');

const oid = (id: unknown) => new Types.ObjectId(String(id));
let f: AccessFixture;
let M: Migration;
let db: mongoose.mongo.Db;
let client: mongoose.mongo.MongoClient;
const ids: Record<string, string> = {};
const memberships: Record<string, string> = {};
let sequence = 0;
/** MIGRATION_REPORT=<file>: the fixture results as JSON (counts and outcomes only), for the PR report. */
const results: Record<string, unknown> = {};

async function permissionId(name: string) {
    return (await (f.models as any).Permission.findOne({ name }, '_id').lean())._id;
}

/** A person with raw (pre-PR 9) records. Returns the user id; membership ids land in `memberships`. */
async function person(label: string, spec: {
    home?: 'A' | 'B'; in: Array<{ company: 'A' | 'B'; status?: string; own?: { granted: string[]; revoked: string[] } }>;
    grant?: string[]; revoke?: string[]; extraIds?: Types.ObjectId[];
}): Promise<string> {
    const company = (c: 'A' | 'B') => (c === 'A' ? f.companyA._id : f.companyB._id);
    const role = await (f.models as any).Role.findOne({ name: 'User' }, '_id').lean();
    const granted = [...await Promise.all((spec.grant ?? []).map(permissionId)), ...(spec.extraIds ?? [])];
    const revoked = await Promise.all((spec.revoke ?? []).map(permissionId));
    const user = await db.collection('users').insertOne({
        name: `Migration ${label}`, email: `migration${++sequence}@pr9.example`, password: 'x', role: role._id, isActive: true, status: 'ACTIVE',
        companyId: company(spec.home ?? 'A'), grantedPermissions: granted, revokedPermissions: revoked,
    });
    for (const m of spec.in) {
        const doc = await db.collection('companymembers').insertOne({
            companyId: company(m.company), userId: user.insertedId, memberType: 'EMPLOYEE', status: m.status ?? 'ACTIVE',
            roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), joinedAt: new Date(),
            ...(m.own ? { grantedPermissions: m.own.granted, revokedPermissions: m.own.revoked, permissionVersion: 1 } : {}),
        });
        memberships[`${label}:${m.company}`] = String(doc.insertedId);
    }
    ids[label] = String(user.insertedId);
    return String(user.insertedId);
}

async function snapshot(): Promise<string> {
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
    return JSON.stringify(await Promise.all(names.map(async (name) => [name, await db.collection(name).find().sort({ _id: 1 }).toArray()])));
}
const member = (key: string) => db.collection('companymembers').findOne({ _id: oid(memberships[key]) });

beforeAll(async () => {
    process.env.ACCESS_RULES_ENFORCED = '';
    process.env.ACCESS_RULES_SHADOW = '';
    f = await createAccessFixture();
    M = await import('../src/modules/access-control/member-permission-migration');
    db = mongoose.connection.db as any;
    client = mongoose.connection.getClient() as any;

    // Home company, overrides incl. a key in both lists and an id that resolves to no permission.
    await person('home', { in: [{ company: 'A' }], grant: ['PROJECT_DELETE', 'TASK_DELETE'], revoke: ['TASK_DELETE', 'QUICK_MEETING_CREATE'], extraIds: [new Types.ObjectId()] });
    // Two companies: home A with grants only; B gets nothing carried over.
    await person('multiGrants', { in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
    // Two companies with an account-level revocation: B needs review.
    await person('multiRevokes', { in: [{ company: 'A' }, { company: 'B' }], revoke: ['QUICK_MEETING_CREATE'] });
    // Suspended membership: review.
    await person('suspended', { in: [{ company: 'A', status: 'SUSPENDED' }], grant: ['PROJECT_DELETE'] });
    // Already migrated: never touched.
    await person('migrated', { in: [{ company: 'A', own: { granted: ['TASK_ASSIGN'], revoked: [] } }], grant: ['PROJECT_DELETE'] });
    // Home membership inactive, overrides, active elsewhere: review.
    await person('homeGone', { in: [{ company: 'A', status: 'INACTIVE' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
}, DATABASE_START_TIMEOUT_MS);

afterAll(async () => {
    if (process.env.MIGRATION_REPORT) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(process.env.MIGRATION_REPORT, JSON.stringify(results, null, 1));
    }
    await f?.stop();
}, 60_000);

describe('member permission preflight (read only)', () => {
    it('reports each count and changes nothing', async () => {
        const before = await snapshot();
        const report = await M.runMemberPermissionPreflight(db, client, { sampleSize: 50 });
        expect(await snapshot()).toBe(before);
        expect(report.mode).toBe('read-only');
        const t = report.totals;
        results.preflight = t;
        for (const key of [
            'totalUsers', 'totalCompanies', 'activeMemberships', 'usersWithMultipleMemberships', 'usersWithGrants', 'usersWithRevocations',
            'usersWithoutValidHomeMembership', 'missingHomeMembershipRecords', 'suspendedOrInactiveMemberships', 'duplicateMemberships',
            'conflictingOverrides', 'usersWithUnknownKeys', 'membershipsWithOwnOverrides', 'alreadyMigrated', 'requiringManualReview',
            'potentialAccessIncreases', 'potentialAccessReductions',
        ]) expect(t[key], key).toBeTypeOf('number');
        expect(t.totalCompanies).toBe(2);
        expect(t.usersWithMultipleMemberships).toBeGreaterThanOrEqual(3);
        expect(t.conflictingOverrides).toBe(1);
        expect(t.usersWithUnknownKeys).toBe(1);
        expect(t.alreadyMigrated).toBe(1);
        expect(t.membershipsWithOwnOverrides).toBe(1);
        expect(t.duplicateMemberships).toBe(0);
        expect(t.suspendedOrInactiveMemberships).toBe(2);
        expect(t.requiringManualReview).toBe(4); // multiRevokes:B, suspended, homeGone:A (inactive), homeGone:B
        expect(report.samples['user-conflicting-overrides']).toEqual([ids.home]);
        expect(report.samples['user-without-valid-home-membership']).toEqual(expect.arrayContaining([ids.suspended, ids.homeGone]));
        // multiGrants:B loses the account grant it received before.
        expect(report.samples['potential-reduction']).toContain(memberships['multiGrants:B']);
        expect(t.potentialAccessIncreases).toBe(0);
    });

    it('ids and counts only: no names or emails', async () => {
        const text = JSON.stringify(await M.runMemberPermissionPreflight(db, client, { sampleSize: 50 }));
        expect(text).not.toMatch(/Migration |@pr9\.example|@access\.example/);
        expect(JSON.stringify(await M.runMemberPermissionPreflight(db, client, { sampleSize: 0 }))).not.toMatch(/[a-f0-9]{24}/);
    });
});

describe('plan', () => {
    it('one outcome per kind of membership', async () => {
        const plans = await M.migrationInternals.plan(db, Object.values(memberships));
        results.plan = Object.fromEntries(Object.entries(memberships).map(([key, id]) => {
            const p = plans.find((x) => x.membershipId === id)!;
            return [key, `${p.action} (${p.reason})`];
        }));
        const of = (key: string) => plans.find((p) => p.membershipId === memberships[key])!;
        expect(of('home:A')).toMatchObject({ action: 'MIGRATE_COPY', reason: 'HOME_COMPANY', unknownKeys: 1, conflicts: 1 });
        expect(of('home:A').granted).toEqual(['PROJECT_DELETE']); // TASK_DELETE: revocation wins
        expect(of('home:A').revoked.sort()).toEqual(['QUICK_MEETING_CREATE', 'TASK_DELETE']);
        expect(of('multiGrants:A')).toMatchObject({ action: 'MIGRATE_COPY', granted: ['PROJECT_DELETE'] });
        expect(of('multiGrants:B')).toMatchObject({ action: 'MIGRATE_EMPTY', granted: [], revoked: [], reduction: true });
        expect(of('multiRevokes:B')).toMatchObject({ action: 'REVIEW', reason: 'OTHER_COMPANY_ACCOUNT_REVOCATIONS' });
        expect(of('suspended:A')).toMatchObject({ action: 'REVIEW', reason: 'MEMBERSHIP_NOT_ACTIVE' });
        expect(of('migrated:A')).toMatchObject({ action: 'SKIP', reason: 'ALREADY_MIGRATED' });
        expect(of('homeGone:B')).toMatchObject({ action: 'REVIEW', reason: 'HOME_MEMBERSHIP_NOT_ACTIVE' });
    });

    it('the dry run writes nothing, not even a run record', async () => {
        const before = await snapshot();
        const report = await M.runMemberPermissionMigration(db, client, { mode: 'dry-run', batchSize: 2 });
        expect(await snapshot()).toBe(before);
        expect(report.counts.written).toBe(0);
        expect(report.counts.batches).toBeGreaterThan(1);
        results.dryRun = report.counts;
    });
});

describe('apply, idempotency, interruption and resume', () => {
    it('a change made after planning is detected and the membership is left for a later run', async () => {
        const label = await person('changing', { in: [{ company: 'A' }], grant: ['PROJECT_DELETE'] });
        const [plan] = await M.migrationInternals.plan(db, [memberships['changing:A']]);
        await db.collection('users').updateOne({ _id: oid(label) }, { $push: { revokedPermissions: await permissionId('TASK_DELETE') } as any });
        expect(await M.migrationInternals.write(db, client, plan, 'test-run')).toBe('CHANGED');
        expect((await member('changing:A'))!.permissionVersion).toBeUndefined();
        // A membership an admin initialized meanwhile is not overwritten either.
        const [plan2] = await M.migrationInternals.plan(db, [memberships['changing:A']]);
        await db.collection('companymembers').updateOne({ _id: oid(memberships['changing:A']) }, { $set: { grantedPermissions: [], revokedPermissions: [], permissionVersion: 1 } });
        expect(await M.migrationInternals.write(db, client, plan2, 'test-run')).toBe('CHANGED');
        expect((await member('changing:A'))!.grantedPermissions).toEqual([]);
    });

    it('an interrupted run resumes from its checkpoint; repeated runs write nothing twice', async () => {
        const accountsBefore = JSON.stringify(await db.collection('users').find({}, { projection: { grantedPermissions: 1, revokedPermissions: 1 } }).sort({ _id: 1 }).toArray());
        const first = await M.runMemberPermissionMigration(db, client, { mode: 'apply', batchSize: 2, stopAfterBatches: 2 });
        expect(first.status).toBe('INTERRUPTED');
        const run: any = await db.collection(M.MIGRATION_RUNS).findOne({ _id: first.runId as any });
        expect(run.status).toBe('INTERRUPTED');
        expect(run.lastMembershipId).toBe(first.lastMembershipId);

        const resumed = await M.runMemberPermissionMigration(db, client, { mode: 'apply', batchSize: 2, resumeRunId: first.runId });
        expect(resumed.runId).toBe(first.runId);
        expect(resumed.status).toBe('COMPLETED');
        results.interrupted = { status: first.status, counts: first.counts };
        results.resumed = { status: resumed.status, counts: resumed.counts };
        const events = await db.collection(M.MIGRATION_EVENTS).countDocuments({ runId: first.runId, action: 'MIGRATED' });
        expect(events).toBe(resumed.counts.written);

        // Account-level lists are never modified.
        expect(JSON.stringify(await db.collection('users').find({}, { projection: { grantedPermissions: 1, revokedPermissions: 1 } }).sort({ _id: 1 }).toArray())).toBe(accountsBefore);

        const home: any = await member('home:A');
        expect(home).toMatchObject({ grantedPermissions: ['PROJECT_DELETE'], permissionVersion: 1 });
        expect(home.permissionsOrigin).toMatchObject({ kind: 'MIGRATION', runId: first.runId });
        expect(home.permissionsOrigin.legacyRevoked.sort()).toEqual(['QUICK_MEETING_CREATE', 'TASK_DELETE']);
        expect((await member('multiGrants:B'))).toMatchObject({ grantedPermissions: [], revokedPermissions: [], permissionVersion: 1 });
        expect((await member('multiRevokes:B'))!.permissionVersion).toBeUndefined();
        expect((await member('suspended:A'))!.permissionVersion).toBeUndefined();
        expect((await member('migrated:A'))).toMatchObject({ grantedPermissions: ['TASK_ASSIGN'] });

        const again = await M.runMemberPermissionMigration(db, client, { mode: 'apply', batchSize: 2 });
        expect(again.counts.written).toBe(0);
        results.repeated = again.counts;
        expect(await db.collection(M.MIGRATION_EVENTS).countDocuments({ action: 'MIGRATED' })).toBe(events);
        await expect(M.runMemberPermissionMigration(db, client, { mode: 'apply', resumeRunId: first.runId })).rejects.toThrow(/already completed/);
    });

    it('company selection migrates only that company', async () => {
        await person('selectA', { in: [{ company: 'A' }] });
        await person('selectB', { home: 'B', in: [{ company: 'B' }] });
        const report = await M.runMemberPermissionMigration(db, client, { mode: 'apply', companyId: String(f.companyB._id) });
        expect(report.counts.written).toBeGreaterThanOrEqual(1);
        expect((await member('selectB:B'))!.permissionVersion).toBe(1);
        expect((await member('selectA:A'))!.permissionVersion).toBeUndefined();
    });
});

describe('rollback', () => {
    it('undoes unchanged migrations, keeps memberships changed since, and never gives back a revocation', async () => {
        await person('rb1', { in: [{ company: 'A' }], grant: ['PROJECT_DELETE'] });
        await person('rb2', { in: [{ company: 'A' }] });
        const run = await M.runMemberPermissionMigration(db, client, { mode: 'apply', companyId: String(f.companyA._id) });
        expect((await member('rb1:A'))!.permissionVersion).toBe(1);
        // An admin revokes something in rb2's membership after the migration (enforce).
        await db.collection('companymembers').updateOne({ _id: oid(memberships['rb2:A']) }, { $set: { revokedPermissions: ['QUICK_MEETING_CREATE'], permissionVersion: 2 } });

        const dry = await M.rollbackMemberPermissionMigration(db, client, { runId: run.runId });
        expect(dry.mode).toBe('dry-run');
        expect((await member('rb1:A'))!.permissionVersion).toBe(1);

        const done = await M.rollbackMemberPermissionMigration(db, client, { runId: run.runId, apply: true });
        expect(done.rolledBack).toBeGreaterThanOrEqual(1);
        expect(done.keptChangedSince).toBe(1);
        results.rollback = { dryRun: { rolledBack: dry.rolledBack, keptChangedSince: dry.keptChangedSince }, applied: { rolledBack: done.rolledBack, keptChangedSince: done.keptChangedSince } };
        const rb1: any = await member('rb1:A');
        expect(rb1.permissionVersion).toBeUndefined();
        expect(rb1.grantedPermissions).toBeUndefined();
        expect((await member('rb2:A'))).toMatchObject({ revokedPermissions: ['QUICK_MEETING_CREATE'], permissionVersion: 2 });
        expect(await db.collection(M.MIGRATION_EVENTS).countDocuments({ runId: run.runId, action: 'ROLLED_BACK' })).toBe(done.rolledBack);

        // rb2's revocation still applies after the rollback, whatever the rule's mode.
        const rules = await import('../src/modules/access-control/access-rules');
        const { CompanyActorService } = await import('../src/modules/access-control/actor.service');
        const { UserService } = await import('../src/modules/users/user.service');
        const { computeEffectivePermissions } = await import('../src/modules/permissions/effective-permissions');
        await db.collection('users').updateOne({ _id: oid(ids.rb2) }, { $set: { membershipPermissionsSince: new Date() } });
        for (const mode of ['off', 'shadow', 'enforce'] as const) {
            rules.setRuleModeForTests('company-member-permissions', mode);
            const subject = await CompanyActorService.permissionSubject((await UserService.findById(ids.rb2)) as any, f.companyId);
            expect(computeEffectivePermissions(subject).effectivePermissions.includes('QUICK_MEETING_CREATE'), mode).toBe(false);
        }
        rules.setRuleModeForTests('company-member-permissions', 'off');
    });
});

describe('large synthetic dataset', () => {
    it('is processed in bounded batches, never all records at once', async () => {
        const company = new Types.ObjectId();
        await db.collection('companies').insertOne({ _id: company, name: 'Synthetic', slug: 'synthetic' });
        const role = await (f.models as any).Role.findOne({ name: 'User' }, '_id').lean();
        const grant = await permissionId('PROJECT_DELETE');
        const COUNT = 6000;
        const users = Array.from({ length: COUNT }, (_, i) => ({
            _id: new Types.ObjectId(), name: `Synthetic ${i}`, email: `synthetic${i}@pr9.example`, password: 'x', role: role._id,
            companyId: company, grantedPermissions: i % 3 === 0 ? [grant] : [], revokedPermissions: [],
        }));
        await db.collection('users').insertMany(users, { ordered: false });
        await db.collection('companymembers').insertMany(users.map((u) => ({
            companyId: company, userId: u._id, memberType: 'EMPLOYEE', status: 'ACTIVE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId(),
        })), { ordered: false });

        let largestBatch = 0;
        let previousScanned = 0;
        const started = Date.now();
        const report = await M.runMemberPermissionMigration(db, client, {
            mode: 'dry-run', companyId: String(company), batchSize: 500,
            onProgress: (p) => { largestBatch = Math.max(largestBatch, p.scanned - previousScanned); previousScanned = p.scanned; },
        });
        const ms = Date.now() - started;
        expect(report.counts.scanned).toBe(COUNT);
        expect(report.counts.batches).toBe(COUNT / 500);
        expect(largestBatch).toBe(500);
        expect(report.counts.migrateCopy).toBe(COUNT);
        results.synthetic = { memberships: COUNT, batchSize: 500, batches: report.counts.batches, largestBatch, ms };
        console.log(`[PR 9L] synthetic dry run: ${COUNT} memberships, ${report.counts.batches} batches of ≤500, ${ms} ms`);
    }, 300_000);
});

describe('command line', () => {
    it('dry run by default; --apply needs the database name; the preflight refuses write flags', async () => {
        const uri = process.env.MONGODB_URI!;
        assertLocalUri(uri);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const root = path.resolve(__dirname, '..');
        const command = (script: string, ...args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = spawn(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/scripts', script), ...args], {
                cwd: __dirname,
                env: { ...process.env, NODE_ENV: 'development', VITEST: '', MONGODB_URI: uri, JWT_ACCESS_SECRET: 'local-only', JWT_REFRESH_SECRET: 'local-only', BETTERSTACK_SOURCE_TOKEN: '' },
            });
            let output = '';
            let errors = '';
            child.stdout.on('data', (chunk) => { output += chunk; });
            child.stderr.on('data', (chunk) => { errors += chunk; });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, output: code === 0 ? output : errors }));
        });
        const before = await snapshot();
        const dry = await command('migrate-member-permissions.ts', '--samples=0');
        expect(dry.code, dry.output).toBe(0);
        expect(JSON.parse(dry.output).mode).toBe('dry-run');
        const preflight = await command('member-permissions-preflight.ts', '--samples=0');
        expect(preflight.code, preflight.output).toBe(0);
        expect(JSON.parse(preflight.output).mode).toBe('read-only');
        expect(await snapshot()).toBe(before);

        const noConfirm = await command('migrate-member-permissions.ts', '--apply');
        expect(noConfirm.code).toBe(1);
        expect(noConfirm.output).toMatch(/confirm-database/);
        const wrong = await command('migrate-member-permissions.ts', '--apply', '--confirm-database=production');
        expect(wrong.code).toBe(1);
        expect((await command('member-permissions-preflight.ts', '--apply')).output).toMatch(/only reads/);
        expect(await snapshot()).toBe(before);
    }, 180_000);
});
