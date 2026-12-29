/**
 * Read-only access preflight: counts the existing data that the permission
 * corrections would affect. Writes nothing. See docs/ACCESS_CONTROL_BASELINE.md.
 *
 * Usage (reads MONGODB_URI like the other scripts):
 *   npm run access:preflight
 *   npm run access:preflight -- --json
 *   npm run access:preflight -- --samples=0     counts only, no record ids
 *
 * Uses its own MongoDB client, not connectDatabase(): that one can create
 * collections and indexes, and stores a notification when a connection fails.
 */
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const samplesArg = args.find((arg) => arg.startsWith('--samples='))?.split('=')[1];
    const sampleSize = samplesArg === undefined ? 10 : Number(samplesArg);
    if (!Number.isInteger(sampleSize) || sampleSize < 0) throw new Error('--samples must be 0 or a positive whole number');

    // Loaded here so dotenv's banner is off first and --json prints only JSON.
    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup for Atlas lookups on Windows; does not connect
    const { formatPreflightReport, runAccessPreflight } = await import('../modules/access-control/access-preflight.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred',
        retryWrites: false,
        serverSelectionTimeoutMS: 15000,
        maxPoolSize: 5,
    });
    try {
        await client.connect();
        const report = await runAccessPreflight(client.db(), { sampleSize });
        console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatPreflightReport(report));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        // The driver's message can contain the host or user name, so only its type is shown.
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Access preflight failed: ${safe}`);
        process.exit(1);
    });
