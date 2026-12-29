/**
 * Member permission migration (PR 9E/9F): read-only preflight, dry-run plan, apply, resume and
 * rollback for moving account-level permission overrides (User.grantedPermissions /
 * revokedPermissions) to the company membership they belong to (CompanyMember).
 *
 * Works on a raw MongoDB database handle (its own client, like the access preflight), in
 * batches of memberships ordered by _id, so memory stays bounded whatever the size of the
 * database. Output holds counts and record ids only: never names, emails or credentials.
 *
 * Plan per membership (docs/ACCESS_CONTROL_BASELINE.md, PR 9):
 *
 *   already migrated (permissionVersion set)       SKIP, never overwritten
 *   membership not ACTIVE                          REVIEW (suspended, inactive)
 *   account missing or deleted                     SKIP
 *   home company (User.companyId), active          MIGRATE_COPY: the account lists, which only this
 *                                                  company's admins could edit. Unknown keys (ids
 *                                                  that resolve to no permission) are dropped: they
 *                                                  have no effect today. A key in both lists is
 *                                                  kept as revoked (revocation wins today too)
 *   another company, account has revocations       REVIEW: copying them would distribute them,
 *                                                  dropping them would lift a restriction
 *   another company, account has overrides but     REVIEW: where the overrides belong is unclear
 *     no active home membership
 *   another company, otherwise                     MIGRATE_EMPTY: account grants are never carried
 *                                                  into another company
 *
 * Apply writes one membership per transaction (the membership and its migration event, or
 * neither). Each write requires the membership still unmigrated and the account lists unchanged
 * since they were read; otherwise it is skipped as changed and picked up by a later run. The
 * account lists themselves are never modified. Re-running is idempotent.
 */
import mongoose, { type mongo } from 'mongoose';
import { createHash, randomUUID } from 'crypto';
import { computeEffectivePermissions } from '../permissions/effective-permissions';
import { permissionCatalogue } from '../permissions/permission-catalogue';

type Db = mongo.Db;
type MongoClient = mongo.MongoClient;
const toObjectId = (id: string): mongo.ObjectId => new mongoose.mongo.ObjectId(id);

export const MEMBER_PERMISSION_MIGRATION_VERSION = 1;
export const MIGRATION_RUNS = 'member_permission_migration_runs';
export const MIGRATION_EVENTS = 'member_permission_migration_events';

const COLLECTIONS = { users: 'users', members: 'companymembers', permissions: 'permissions', roles: 'roles', companies: 'companies' };

export type PlanAction = 'MIGRATE_COPY' | 'MIGRATE_EMPTY' | 'REVIEW' | 'SKIP';
export type PlanReason =
    | 'HOME_COMPANY'
    | 'OTHER_COMPANY_NO_ACCOUNT_REVOCATIONS'
    | 'OTHER_COMPANY_ACCOUNT_REVOCATIONS'
    | 'HOME_MEMBERSHIP_NOT_ACTIVE'
    | 'MEMBERSHIP_NOT_ACTIVE'
    | 'ALREADY_MIGRATED'
    | 'ACCOUNT_MISSING';

export interface MembershipPlan {
    membershipId: string;
    userId: string;
    companyId: string;
    action: PlanAction;
    reason: PlanReason;
    granted: string[];
    revoked: string[];
    legacyGranted: string[];
    legacyRevoked: string[];
    /** Account lists as read (ids), to detect a change before the write. */
    fingerprint: string;
    unknownKeys: number;
    conflicts: number;
    outsideCatalogue: number;
    /** Compared with today (account lists everywhere): what the plan would add or remove. */
    increase: boolean;
    reduction: boolean;
}

export interface MigrationCounts {
    scanned: number;
    migrateCopy: number;
    migrateEmpty: number;
    review: number;
    skipped: number;
    alreadyMigrated: number;
    written: number;
    changedDuringRun: number;
    potentialIncreases: number;
    potentialReductions: number;
    unknownKeysDropped: number;
    conflictsResolved: number;
    batches: number;
}

export interface MigrationReport {
    runId: string;
    mode: 'dry-run' | 'apply';
    migrationVersion: number;
    companyId: string | null;
    startedAt: string;
    finishedAt: string;
    status: 'COMPLETED' | 'INTERRUPTED';
    lastMembershipId: string | null;
    counts: MigrationCounts;
    samples: Record<string, string[]>;
}

export interface MigrationOptions {
    mode?: 'dry-run' | 'apply';
    companyId?: string;
    batchSize?: number;
    sampleSize?: number;
    /** Continue a run from its checkpoint (same company selection). */
    resumeRunId?: string;
    /** Tests: stop after this many batches, as an interruption would. */
    stopAfterBatches?: number;
    onProgress?: (progress: { batches: number; scanned: number; written: number; lastMembershipId: string | null }) => void;
    now?: Date;
}

const emptyCounts = (): MigrationCounts => ({
    scanned: 0, migrateCopy: 0, migrateEmpty: 0, review: 0, skipped: 0, alreadyMigrated: 0, written: 0, changedDuringRun: 0,
    potentialIncreases: 0, potentialReductions: 0, unknownKeysDropped: 0, conflictsResolved: 0, batches: 0,
});

const fingerprintOf = (user: any): string =>
    createHash('sha1')
        .update(JSON.stringify([(user?.grantedPermissions || []).map(String).sort(), (user?.revokedPermissions || []).map(String).sort()]))
        .digest('hex')
        .slice(0, 16);

const isMigratedDoc = (m: any) => typeof m?.permissionVersion === 'number' && m.permissionVersion >= 1;

/** Lookup tables loaded once per run (small collections). */
async function loadReference(db: Db) {
    const [permissions, roles] = await Promise.all([
        db.collection(COLLECTIONS.permissions).find({}, { projection: { name: 1 } }).toArray(),
        db.collection(COLLECTIONS.roles).find({}, { projection: { name: 1, permissions: 1 } }).toArray(),
    ]);
    const nameOf = new Map<string, string>(permissions.map((p: any) => [String(p._id), String(p.name)]));
    const roleOf = new Map<string, { name: string; permissions: string[] }>(
        roles.map((r: any) => [String(r._id), { name: String(r.name || ''), permissions: (r.permissions || []).map((id: unknown) => nameOf.get(String(id))).filter(Boolean) }])
    );
    const catalogue = new Set(permissionCatalogue().permissions.map((p) => p.key));
    return { nameOf, roleOf, catalogue };
}

type Reference = Awaited<ReturnType<typeof loadReference>>;

/** The plan for one batch of memberships: 3 queries for any batch size. */
async function planBatch(db: Db, ref: Reference, memberships: any[]): Promise<MembershipPlan[]> {
    const userIds = [...new Set(memberships.map((m) => String(m.userId)))];
    const ids = memberships.map((m) => m.userId);
    const [users, allMemberships] = await Promise.all([
        db.collection(COLLECTIONS.users).find({ _id: { $in: ids } }, { projection: { companyId: 1, role: 1, grantedPermissions: 1, revokedPermissions: 1, isDeleted: 1 } }).toArray(),
        db.collection(COLLECTIONS.members).find({ userId: { $in: ids } }, { projection: { userId: 1, companyId: 1, status: 1 } }).toArray(),
    ]);
    const userById = new Map<string, any>(users.map((u: any) => [String(u._id), u]));
    const membershipsOf = new Map<string, any[]>(userIds.map((id) => [id, []]));
    for (const m of allMemberships) membershipsOf.get(String(m.userId))?.push(m);

    return memberships.map((m): MembershipPlan => {
        const userId = String(m.userId);
        const companyId = String(m.companyId);
        const user = userById.get(userId);
        const base = {
            membershipId: String(m._id), userId, companyId, granted: [] as string[], revoked: [] as string[],
            legacyGranted: [] as string[], legacyRevoked: [] as string[], fingerprint: fingerprintOf(user),
            unknownKeys: 0, conflicts: 0, outsideCatalogue: 0, increase: false, reduction: false,
        };
        if (isMigratedDoc(m)) return { ...base, action: 'SKIP', reason: 'ALREADY_MIGRATED' };
        if (!user || user.isDeleted === true) return { ...base, action: 'SKIP', reason: 'ACCOUNT_MISSING' };

        const rawGranted = (user.grantedPermissions || []).map(String);
        const rawRevoked = (user.revokedPermissions || []).map(String);
        const named = (list: string[]) => list.map((id) => ref.nameOf.get(id)).filter((n): n is string => !!n);
        const legacyGranted = named(rawGranted);
        const legacyRevoked = named(rawRevoked);
        const unknownKeys = rawGranted.length + rawRevoked.length - legacyGranted.length - legacyRevoked.length;
        const conflicts = legacyGranted.filter((k) => legacyRevoked.includes(k)).length;
        const outsideCatalogue = [...legacyGranted, ...legacyRevoked].filter((k) => !ref.catalogue.has(k)).length;
        const facts = { ...base, legacyGranted, legacyRevoked, unknownKeys, conflicts, outsideCatalogue };

        const status = String(m.status ?? 'ACTIVE');
        if (status !== 'ACTIVE') return { ...facts, action: 'REVIEW', reason: 'MEMBERSHIP_NOT_ACTIVE' };

        // Compared with today: the account lists apply in every company.
        const role = ref.roleOf.get(String(user.role)) ?? { name: '', permissions: [] };
        const effective = (granted: string[], revoked: string[]) =>
            new Set(computeEffectivePermissions({ role, grantedPermissions: granted, revokedPermissions: revoked }).effectivePermissions);
        const today = effective(legacyGranted, legacyRevoked);
        const withPlan = (granted: string[], revoked: string[]) => {
            const after = effective(granted, revoked);
            return { increase: [...after].some((k) => !today.has(k)), reduction: [...today].some((k) => !after.has(k)) };
        };

        const home = String(user.companyId || '') === companyId;
        if (home) {
            const revoked = [...new Set(legacyRevoked)];
            const granted = [...new Set(legacyGranted)].filter((k) => !revoked.includes(k));
            return { ...facts, ...withPlan(granted, revoked), action: 'MIGRATE_COPY', reason: 'HOME_COMPANY', granted, revoked };
        }
        const hasOverrides = legacyGranted.length + legacyRevoked.length > 0;
        const homeActive = (membershipsOf.get(userId) || []).some((x) => String(x.companyId) === String(user.companyId || '') && String(x.status ?? 'ACTIVE') === 'ACTIVE');
        if (hasOverrides && !homeActive) return { ...facts, ...withPlan([], legacyRevoked), action: 'REVIEW', reason: 'HOME_MEMBERSHIP_NOT_ACTIVE' };
        if (legacyRevoked.length > 0) return { ...facts, ...withPlan([], legacyRevoked), action: 'REVIEW', reason: 'OTHER_COMPANY_ACCOUNT_REVOCATIONS' };
        return { ...facts, ...withPlan([], []), action: 'MIGRATE_EMPTY', reason: 'OTHER_COMPANY_NO_ACCOUNT_REVOCATIONS' };
    });
}

/** Writes one planned membership and its event in one transaction. */
async function writePlan(db: Db, client: MongoClient, plan: MembershipPlan, runId: string, now: Date): Promise<'WRITTEN' | 'CHANGED'> {
    const session = client.startSession();
    try {
        let outcome: 'WRITTEN' | 'CHANGED' = 'CHANGED';
        await session.withTransaction(async () => {
            outcome = 'CHANGED';
            const oid = toObjectId;
            // The account lists must be what the plan read (an admin may have changed them since).
            const user = await db.collection(COLLECTIONS.users).findOne({ _id: oid(plan.userId) }, { projection: { grantedPermissions: 1, revokedPermissions: 1 }, session });
            if (!user || fingerprintOf(user) !== plan.fingerprint) return;
            const update = await db.collection(COLLECTIONS.members).updateOne(
                { _id: oid(plan.membershipId), status: 'ACTIVE', permissionVersion: { $exists: false } },
                {
                    $set: {
                        grantedPermissions: plan.granted,
                        revokedPermissions: plan.revoked,
                        permissionVersion: 1,
                        permissionsMigratedAt: now,
                        permissionsUpdatedAt: now,
                        permissionsOrigin: {
                            kind: 'MIGRATION', at: now, runId,
                            legacyGranted: plan.legacyGranted, legacyRevoked: plan.legacyRevoked,
                        },
                    },
                },
                { session }
            );
            if (update.matchedCount !== 1) return;
            await db.collection(MIGRATION_EVENTS).insertOne(
                {
                    runId, action: 'MIGRATED', membershipId: oid(plan.membershipId), userId: oid(plan.userId), companyId: oid(plan.companyId),
                    planAction: plan.action, granted: plan.granted, revoked: plan.revoked,
                    legacyGranted: plan.legacyGranted, legacyRevoked: plan.legacyRevoked,
                    migrationVersion: MEMBER_PERMISSION_MIGRATION_VERSION, at: now,
                },
                { session }
            );
            outcome = 'WRITTEN';
        });
        return outcome;
    } finally {
        await session.endSession();
    }
}

async function ensureCollections(db: Db): Promise<void> {
    await db.collection(MIGRATION_EVENTS).createIndex({ membershipId: 1, action: 1, runId: 1 }, { unique: true, name: 'membership_action_run' });
}

/**
 * Plans (dry run) or applies the migration. A dry run writes nothing at all, not even a run
 * record. Apply records the run, its checkpoint after each batch, and one event per membership.
 */
export async function runMemberPermissionMigration(db: Db, client: MongoClient, options: MigrationOptions = {}): Promise<MigrationReport> {
    const mode = options.mode ?? 'dry-run';
    const batchSize = Math.min(Math.max(options.batchSize ?? 500, 1), 5000);
    const sampleSize = options.sampleSize ?? 10;
    const now = options.now ?? new Date();
    const counts = emptyCounts();
    const samples: Record<string, string[]> = {};
    const sample = (key: string, id: string) => {
        if (sampleSize <= 0) return;
        const list = (samples[key] ??= []);
        if (list.length < sampleSize) list.push(id);
    };

    let runId: string = randomUUID();
    let afterId: string | null = null;
    let companyId = options.companyId ?? null;
    if (options.resumeRunId) {
        const run: any = await db.collection(MIGRATION_RUNS).findOne({ _id: options.resumeRunId as any });
        if (!run) throw new Error('No migration run with that id');
        if (run.status === 'COMPLETED') throw new Error('That migration run already completed');
        if (run.mode !== 'apply') throw new Error('Only an applied run can be resumed');
        runId = String(run._id);
        afterId = run.lastMembershipId ?? null;
        companyId = run.companyId ?? null;
        Object.assign(counts, run.counts ?? {});
    }
    if (mode === 'apply') {
        await ensureCollections(db);
        await db.collection(MIGRATION_RUNS).updateOne(
            { _id: runId as any },
            {
                $set: { status: 'RUNNING', mode, resumedAt: options.resumeRunId ? now : null },
                $setOnInsert: { startedAt: now, companyId, batchSize, migrationVersion: MEMBER_PERMISSION_MIGRATION_VERSION, counts },
            },
            { upsert: true }
        );
    }

    const ref = await loadReference(db);
    const members = db.collection(COLLECTIONS.members);
    let status: MigrationReport['status'] = 'COMPLETED';
    let batchesThisRun = 0;

    for (;;) {
        const filter: Record<string, unknown> = {};
        if (companyId) filter.companyId = toObjectId(companyId);
        if (afterId) filter._id = { $gt: toObjectId(afterId) };
        const batch = await members
            .find(filter, { projection: { userId: 1, companyId: 1, status: 1, permissionVersion: 1 } })
            .sort({ _id: 1 })
            .limit(batchSize)
            .toArray();
        if (batch.length === 0) break;

        const plans = await planBatch(db, ref, batch);
        for (const plan of plans) {
            counts.scanned++;
            if (plan.reason === 'ALREADY_MIGRATED') counts.alreadyMigrated++;
            if (plan.action === 'SKIP') counts.skipped++;
            if (plan.action === 'REVIEW') {
                counts.review++;
                sample(`review:${plan.reason}`, plan.membershipId);
            }
            if (plan.action === 'MIGRATE_COPY') counts.migrateCopy++;
            if (plan.action === 'MIGRATE_EMPTY') counts.migrateEmpty++;
            if (plan.increase) {
                counts.potentialIncreases++;
                sample('potential-increase', plan.membershipId);
            }
            if (plan.reduction) {
                counts.potentialReductions++;
                sample('potential-reduction', plan.membershipId);
            }
            if (plan.action === 'MIGRATE_COPY' || plan.action === 'MIGRATE_EMPTY') {
                counts.unknownKeysDropped += plan.unknownKeys;
                counts.conflictsResolved += plan.conflicts;
                if (mode === 'apply') {
                    const outcome = await writePlan(db, client, plan, runId, now);
                    if (outcome === 'WRITTEN') counts.written++;
                    else {
                        counts.changedDuringRun++;
                        sample('changed-during-run', plan.membershipId);
                    }
                }
            }
        }
        afterId = String(batch[batch.length - 1]._id);
        counts.batches++;
        batchesThisRun++;
        if (mode === 'apply') {
            await db.collection(MIGRATION_RUNS).updateOne({ _id: runId as any }, { $set: { lastMembershipId: afterId, counts, checkpointAt: new Date() } });
        }
        options.onProgress?.({ batches: counts.batches, scanned: counts.scanned, written: counts.written, lastMembershipId: afterId });
        if (options.stopAfterBatches !== undefined && batchesThisRun >= options.stopAfterBatches) {
            status = 'INTERRUPTED';
            break;
        }
        if (batch.length < batchSize) break;
    }

    const finishedAt = new Date();
    if (mode === 'apply') {
        await db.collection(MIGRATION_RUNS).updateOne(
            { _id: runId as any },
            { $set: { status, finishedAt, counts, lastMembershipId: afterId } }
        );
    }
    return {
        runId, mode, migrationVersion: MEMBER_PERMISSION_MIGRATION_VERSION, companyId,
        startedAt: now.toISOString(), finishedAt: finishedAt.toISOString(), status, lastMembershipId: afterId, counts, samples,
    };
}

export interface RollbackReport {
    runId: string;
    mode: 'dry-run' | 'apply';
    candidates: number;
    rolledBack: number;
    /** Changed by an admin after the migration: kept (rolling back would restore account lists). */
    keptChangedSince: number;
    samples: Record<string, string[]>;
}

/**
 * Undoes one applied run: memberships it migrated and nobody changed since lose their
 * company-specific storage again (the previous state: account lists under the compatibility
 * policy). Memberships changed after the migration are kept and listed, so no revocation an
 * admin made afterwards is lifted. The account lists were never modified, so nothing needs
 * restoring there. Dry run by default.
 */
export async function rollbackMemberPermissionMigration(db: Db, client: MongoClient, options: { runId: string; apply?: boolean; sampleSize?: number; now?: Date }): Promise<RollbackReport> {
    const mode = options.apply ? 'apply' : 'dry-run';
    const sampleSize = options.sampleSize ?? 10;
    const samples: Record<string, string[]> = {};
    const sample = (key: string, id: string) => {
        if (sampleSize <= 0) return;
        const list = (samples[key] ??= []);
        if (list.length < sampleSize) list.push(id);
    };
    const run: any = await db.collection(MIGRATION_RUNS).findOne({ _id: options.runId as any });
    if (!run) throw new Error('No migration run with that id');

    const report: RollbackReport = { runId: options.runId, mode, candidates: 0, rolledBack: 0, keptChangedSince: 0, samples };
    const cursor = db.collection(COLLECTIONS.members).find(
        { 'permissionsOrigin.kind': 'MIGRATION', 'permissionsOrigin.runId': options.runId },
        { projection: { permissionVersion: 1, userId: 1, companyId: 1 } }
    );
    for await (const m of cursor) {
        report.candidates++;
        if (m.permissionVersion !== 1) {
            report.keptChangedSince++;
            sample('kept-changed-since', String(m._id));
            continue;
        }
        if (mode === 'dry-run') {
            report.rolledBack++;
            continue;
        }
        const session = client.startSession();
        try {
            await session.withTransaction(async () => {
                const update = await db.collection(COLLECTIONS.members).updateOne(
                    { _id: m._id, permissionVersion: 1, 'permissionsOrigin.runId': options.runId },
                    { $unset: { grantedPermissions: '', revokedPermissions: '', permissionVersion: '', permissionsMigratedAt: '', permissionsUpdatedAt: '', permissionsOrigin: '' } },
                    { session }
                );
                if (update.matchedCount !== 1) return;
                await db.collection(MIGRATION_EVENTS).insertOne(
                    { runId: options.runId, action: 'ROLLED_BACK', membershipId: m._id, userId: m.userId, companyId: m.companyId, at: options.now ?? new Date() },
                    { session }
                );
                report.rolledBack++;
            });
        } finally {
            await session.endSession();
        }
    }
    if (mode === 'apply') {
        await db.collection(MIGRATION_RUNS).updateOne({ _id: options.runId as any }, { $set: { rolledBackAt: new Date(), rollback: { rolledBack: report.rolledBack, keptChangedSince: report.keptChangedSince } } });
    }
    return report;
}

// ── Preflight (read only) ─────────────────────────────────────────────────────

export interface MemberPermissionPreflight {
    generatedAt: string;
    mode: 'read-only';
    companyId: string | null;
    totals: Record<string, number>;
    plan: MigrationCounts;
    samples: Record<string, string[]>;
}

/**
 * Counts for deciding on the migration. Reads only: aggregations for the totals and the
 * dry-run planner (batched) for the per-membership outcome. Ids and counts only.
 */
export async function runMemberPermissionPreflight(db: Db, client: MongoClient, options: { companyId?: string; sampleSize?: number; batchSize?: number } = {}): Promise<MemberPermissionPreflight> {
    const sampleSize = options.sampleSize ?? 10;
    const users = db.collection(COLLECTIONS.users);
    const members = db.collection(COLLECTIONS.members);
    const memberMatch: Record<string, unknown> = options.companyId ? { companyId: toObjectId(options.companyId) } : {};
    const count = async (pipeline: object[], coll = members) => ((await coll.aggregate([...pipeline, { $count: 'n' }]).toArray())[0] as any)?.n ?? 0;
    const ids = async (pipeline: object[], coll = members, field = '_id') =>
        sampleSize <= 0 ? [] : (await coll.aggregate([...pipeline, { $limit: sampleSize }, { $project: { [field]: 1 } }]).toArray()).map((d: any) => String(d[field]));
    const live = { isDeleted: { $ne: true } };
    const nonEmpty = (field: string) => ({ [`${field}.0`]: { $exists: true } });

    const homeLookup = [
        { $match: { ...live, companyId: { $ne: null } } },
        { $lookup: { from: COLLECTIONS.members, let: { u: '$_id', c: '$companyId' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$userId', '$$u'] }, { $eq: ['$companyId', '$$c'] }] } } }, { $project: { status: 1 } }], as: 'home' } },
    ];
    const duplicates = [{ $match: memberMatch }, { $group: { _id: { c: '$companyId', u: '$userId' }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }];
    const multi = [{ $group: { _id: '$userId', n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }];
    const conflicting = [
        { $match: { ...live, ...nonEmpty('grantedPermissions'), ...nonEmpty('revokedPermissions') } },
        { $match: { $expr: { $gt: [{ $size: { $setIntersection: ['$grantedPermissions', '$revokedPermissions'] } }, 0] } } },
    ];
    const permissionIds = (await db.collection(COLLECTIONS.permissions).find({}, { projection: { _id: 1 } }).toArray()).map((p: any) => p._id);
    const unknownKeys = [
        { $match: { ...live, $or: [nonEmpty('grantedPermissions'), nonEmpty('revokedPermissions')] } },
        { $match: { $expr: { $gt: [{ $size: { $setDifference: [{ $setUnion: [{ $ifNull: ['$grantedPermissions', []] }, { $ifNull: ['$revokedPermissions', []] }] }, permissionIds] } }, 0] } } },
    ];

    const [
        totalUsers, totalCompanies, activeMemberships, notActiveMemberships, usersWithMultipleMemberships, usersWithGrants, usersWithRevocations,
        usersWithoutValidHomeMembership, missingHomeMembershipRecords, duplicateMemberships, conflictingOverrides, usersWithUnknownKeys,
        membershipsWithOwnOverrides, alreadyMigrated,
    ] = await Promise.all([
        users.countDocuments(live),
        db.collection(COLLECTIONS.companies).countDocuments(options.companyId ? { _id: toObjectId(options.companyId) } : {}),
        members.countDocuments({ ...memberMatch, $or: [{ status: 'ACTIVE' }, { status: { $exists: false } }] }),
        members.countDocuments({ ...memberMatch, status: { $in: ['INACTIVE', 'SUSPENDED'] } }),
        count(multi),
        users.countDocuments({ ...live, ...nonEmpty('grantedPermissions') }),
        users.countDocuments({ ...live, ...nonEmpty('revokedPermissions') }),
        count([...homeLookup, { $match: { $nor: [{ home: { $elemMatch: { $or: [{ status: 'ACTIVE' }, { status: { $exists: false } }] } } }] } }], users),
        count([...homeLookup, { $match: { home: { $size: 0 } } }], users),
        count(duplicates),
        count(conflicting, users),
        count(unknownKeys, users),
        members.countDocuments({ ...memberMatch, $or: [nonEmpty('grantedPermissions'), nonEmpty('revokedPermissions')] }),
        members.countDocuments({ ...memberMatch, permissionVersion: { $gte: 1 } }),
    ]);

    const dryRun = await runMemberPermissionMigration(db, client, { mode: 'dry-run', companyId: options.companyId, sampleSize, batchSize: options.batchSize });
    const samples: Record<string, string[]> = {
        ...dryRun.samples,
        'user-without-valid-home-membership': await ids([...homeLookup, { $match: { $nor: [{ home: { $elemMatch: { $or: [{ status: 'ACTIVE' }, { status: { $exists: false } }] } } }] } }], users),
        'user-conflicting-overrides': await ids(conflicting, users),
        'user-unknown-keys': await ids(unknownKeys, users),
    };
    return {
        generatedAt: new Date().toISOString(),
        mode: 'read-only',
        companyId: options.companyId ?? null,
        totals: {
            totalUsers, totalCompanies, activeMemberships, suspendedOrInactiveMemberships: notActiveMemberships, usersWithMultipleMemberships,
            usersWithGrants, usersWithRevocations, usersWithoutValidHomeMembership, missingHomeMembershipRecords, duplicateMemberships,
            conflictingOverrides, usersWithUnknownKeys, membershipsWithOwnOverrides, alreadyMigrated,
            requiringManualReview: dryRun.counts.review, potentialAccessIncreases: dryRun.counts.potentialIncreases,
            potentialAccessReductions: dryRun.counts.potentialReductions,
        },
        plan: dryRun.counts,
        samples,
    };
}

export function formatMigrationReport(report: MigrationReport | MemberPermissionPreflight | RollbackReport): string {
    return JSON.stringify(report, null, 2);
}

/** Tests only: plan given memberships, and write one plan (to check change detection). */
export const migrationInternals = {
    async plan(db: Db, membershipIds: string[]): Promise<MembershipPlan[]> {
        const ref = await loadReference(db);
        const memberships = await db.collection(COLLECTIONS.members)
            .find({ _id: { $in: membershipIds.map(toObjectId) } }, { projection: { userId: 1, companyId: 1, status: 1, permissionVersion: 1 } })
            .toArray();
        return planBatch(db, ref, memberships);
    },
    async write(db: Db, client: MongoClient, plan: MembershipPlan, runId: string): Promise<'WRITTEN' | 'CHANGED'> {
        await ensureCollections(db);
        return writePlan(db, client, plan, runId, new Date());
    },
};
