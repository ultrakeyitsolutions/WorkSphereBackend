/**
 * Read-only preflight for the member permission migration (PR 9E). Counts and record ids
 * only; writes nothing (no run record either). Uses its own MongoDB client.
 *
 *   npm run member-permissions:preflight
 *   npm run member-permissions:preflight -- --company=<id>
 *   npm run member-permissions:preflight -- --samples=0      counts only, no record ids
 */
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    if (args.some((a) => /^--(apply|fix|write|repair|rollback|resume)/.test(a))) {
        throw new Error('This script only reads. Use member-permissions:migrate for the migration.');
    }
    const companyId = args.find((a) => a.startsWith('--company='))?.split('=')[1];
    const samples = Number(args.find((a) => a.startsWith('--samples='))?.split('=')[1] ?? 10);
    if (!Number.isInteger(samples) || samples < 0) throw new Error('--samples must be 0 or a positive whole number');
    if (companyId && !mongoose.Types.ObjectId.isValid(companyId)) throw new Error('--company must be a company id');

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js');
    const { runMemberPermissionPreflight, formatMigrationReport } = await import('../modules/access-control/member-permission-migration.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred',
        retryWrites: false,
        serverSelectionTimeoutMS: 15000,
        maxPoolSize: 5,
    });
    try {
        await client.connect();
        console.log(formatMigrationReport(await runMemberPermissionPreflight(client.db(), client, { companyId, sampleSize: samples })));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Member permission preflight failed: ${safe}`);
        process.exit(1);
    });
