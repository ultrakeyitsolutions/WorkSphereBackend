import mongoose from 'mongoose';

/**
 * Creates any schema index that does not exist yet. Never drops an index.
 *
 * Replaces Mongoose `autoIndex` in production: instead of every instance
 * re-sending ~600 index definitions to Atlas while it boots, one instance does
 * it once, sequentially, a minute after the server is listening.
 *
 * Also runnable by hand: `npm run db:indexes`.
 */
export async function ensureIndexes(log: (msg: string) => void = console.log): Promise<{ ok: number; failed: number }> {
    let ok = 0;
    let failed = 0;
    const started = Date.now();
    await dropRetiredIndexes(log);
    for (const name of mongoose.modelNames()) {
        try {
            await mongoose.model(name).createIndexes();
            ok++;
        } catch (err: any) {
            failed++;
            log(`[Indexes] ${name}: ${err?.codeName || err?.code || 'error'} — ${err?.message}`);
        }
    }
    log(`[Indexes] ensured for ${ok} models (${failed} failed) in ${Date.now() - started}ms`);
    return { ok, failed };
}

/**
 * Indexes that were removed from a schema but may still exist in the database.
 * Mongoose never drops indexes on its own, so they are dropped here (idempotent).
 */
const RETIRED_INDEXES: { collection: string; name: string; why: string; replacedBy?: string }[] = [
    // Was a 90-day TTL that deleted activity history; reports now span the whole employment.
    { collection: 'monitoringactivities', name: 'createdAt_1', why: 'activity history is no longer auto-deleted after 90 days' },
    // Was unique: holidays can now share a date when they apply to different teams/shifts.
    { collection: 'holidays', name: 'companyId_1_date_1', why: 'several scoped holidays may share a date' },
    // Was unique + sparse. Sparse still indexes an explicit null, and every company is created with
    // customDomain: null, so only the first company could register ("Custom domain already exists").
    // Replaced by the partial unique index `customDomain_unique_when_set` (only real domains are unique).
    {
        collection: 'whitelabelsettings',
        name: 'customDomain_1',
        why: 'null custom domains blocked every registration after the first',
        replacedBy: 'WhiteLabelSettings',
    },
    // Same bug in payments: unique + sparse on ids that default to null. Once one attempt was unpaid,
    // every new payment attempt failed with a 409. Replaced by partial unique indexes (`*_unique_when_set`).
    {
        collection: 'paymentattempts',
        name: 'providerPaymentId_1',
        why: 'null payment ids blocked every new payment attempt after the first unpaid one',
        replacedBy: 'PaymentAttempt',
    },
    {
        collection: 'paymentattempts',
        name: 'providerOrderId_1',
        why: 'null order ids blocked new payment attempts',
        replacedBy: 'PaymentAttempt',
    },
    // A plain (non-unique) index held this name, so the "one active timer per user" unique index
    // was never built and users could run several timers at once.
    // Replaced by `uniq_active_timer_per_user`. Clean duplicates first: scripts/repair-index-conflicts.ts
    {
        collection: 'timetrackings',
        name: 'userId_1',
        why: 'blocked the one-active-timer-per-user unique index',
        replacedBy: 'TimeTracking',
    },
];

export async function dropRetiredIndexes(log: (msg: string) => void = console.log): Promise<void> {
    const db = mongoose.connection.db;
    if (!db) return;
    for (const { collection, name, why, replacedBy } of RETIRED_INDEXES) {
        try {
            const exists = (await db.collection(collection).indexes()).some((ix) => ix.name === name);
            if (!exists) continue;
            await db.collection(collection).dropIndex(name);
            log(`[Indexes] dropped ${collection}.${name} (${why})`);
            // Put the replacement in place now rather than waiting for the background index sync
            if (replacedBy && mongoose.modelNames().includes(replacedBy)) {
                await mongoose.model(replacedBy).createIndexes();
                log(`[Indexes] created the replacement indexes for ${replacedBy}`);
            }
        } catch (err: any) {
            // NamespaceNotFound: the collection does not exist yet — nothing to drop.
            if (err?.codeName !== 'NamespaceNotFound' && err?.code !== 26) {
                log(`[Indexes] could not drop ${collection}.${name}: ${err?.message}`);
            }
        }
    }
}

/**
 * Schedule ensureIndexes() in the background when autoIndex is off.
 * Runs only on PM2 instance 0 (or when not under PM2).
 * Disable with MONGO_ENSURE_INDEXES=false.
 */
export function scheduleBackgroundIndexSync(delayMs = 60_000): void {
    if (process.env.MONGO_ENSURE_INDEXES === 'false') return;
    if (mongoose.get('autoIndex') !== false && (mongoose.connection as any).config?.autoIndex !== false) return;
    const instance = process.env.NODE_APP_INSTANCE;
    if (instance !== undefined && instance !== '0') return;

    const timer = setTimeout(() => {
        ensureIndexes().catch((err) => console.error('[Indexes] background sync failed:', err?.message));
    }, delayMs);
    timer.unref?.();
}
