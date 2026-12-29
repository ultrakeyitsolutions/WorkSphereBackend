/**
 * Read-only organization preflight (ORG 1I). Counts and ids only; writes nothing.
 *
 * Usage (reads MONGODB_URI like the other scripts):
 *   npm run organization:preflight
 *   npm run organization:preflight -- --json
 *   npm run organization:preflight -- --company=<companyId>
 *   npm run organization:preflight -- --samples=0     counts only, no record ids
 *
 * Uses its own MongoDB client with a secondary-preferred read preference, not
 * connectDatabase() (which can create collections and indexes).
 */
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1];
    const sampleSize = value('samples') === undefined ? 10 : Number(value('samples'));
    if (!Number.isInteger(sampleSize) || sampleSize < 0) throw new Error('--samples must be 0 or a positive whole number');
    const companyId = value('company');

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup only; does not connect
    const { formatOrganizationPreflight, runOrganizationPreflight } = await import('../modules/organization/organization-preflight.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred', retryWrites: false, serverSelectionTimeoutMS: 15000, maxPoolSize: 5,
    });
    try {
        await client.connect();
        const report = await runOrganizationPreflight(client.db() as any, { companyId, sampleSize });
        console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatOrganizationPreflight(report));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Organization preflight failed: ${safe}`);
        process.exit(1);
    });
