/**
 * Read-only entitlement preflight (PR 10M): counts what rule entitlement-resolution would change
 * and the entitlement configuration problems that exist today. Writes nothing.
 * See docs/ACCESS_CONTROL_BASELINE.md (PR 10).
 *
 * Usage (reads MONGODB_URI like the other scripts; point it at a copy or a fixture):
 *   npm run entitlement:preflight
 *   npm run entitlement:preflight -- --json
 *   npm run entitlement:preflight -- --samples=0     counts only, no record ids
 *   npm run entitlement:preflight -- --preserved=none  as if no legacy key were preserved
 *
 * Uses its own MongoDB client, not connectDatabase(): that one can create collections and indexes.
 */
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const samplesArg = args.find((arg) => arg.startsWith('--samples='))?.split('=')[1];
    const sampleSize = samplesArg === undefined ? 10 : Number(samplesArg);
    if (!Number.isInteger(sampleSize) || sampleSize < 0) throw new Error('--samples must be 0 or a positive whole number');
    const preservedArg = args.find((arg) => arg.startsWith('--preserved='))?.split('=')[1];

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup for Atlas lookups on Windows; does not connect
    const { runEntitlementPreflight, formatEntitlementPreflight } = await import('../modules/entitlements/entitlement-preflight.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred',
        retryWrites: false,
        serverSelectionTimeoutMS: 15000,
        maxPoolSize: 5,
    });
    try {
        await client.connect();
        const report = await runEntitlementPreflight(client.db() as any, { sampleSize, preservedKeys: preservedArg ?? env.ENTITLEMENT_PRESERVED_LEGACY_KEYS });
        console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatEntitlementPreflight(report));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Entitlement preflight failed: ${safe}`);
        process.exit(1);
    });
