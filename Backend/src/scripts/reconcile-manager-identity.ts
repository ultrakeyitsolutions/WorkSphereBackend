/**
 * Read-only manager identity reconciliation (PR 6I). Dry run only: it lists what to review
 * and writes nothing. See docs/ACCESS_CONTROL_BASELINE.md.
 *
 * Usage (reads MONGODB_URI like the other scripts):
 *   npm run manager:reconcile
 *   npm run manager:reconcile -- --json
 *   npm run manager:reconcile -- --samples=0     counts only, no record ids
 *
 * There is no --apply: any correction (promotion, grant, restored suspension, cleanup) needs
 * its own reviewed change. Uses its own MongoDB client, as the access preflight does.
 */
import mongoose from 'mongoose';

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    if (args.some((arg) => /^--(apply|fix|write|repair)/.test(arg))) {
        throw new Error('This script only reads. Corrections need a separate, approved migration.');
    }
    const samplesArg = args.find((arg) => arg.startsWith('--samples='))?.split('=')[1];
    const sampleSize = samplesArg === undefined ? 10 : Number(samplesArg);
    if (!Number.isInteger(sampleSize) || sampleSize < 0) throw new Error('--samples must be 0 or a positive whole number');

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup for Atlas lookups on Windows; does not connect
    const { formatReconciliationReport, runManagerReconciliation } = await import('../modules/access-control/manager-reconciliation.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred',
        retryWrites: false,
        serverSelectionTimeoutMS: 15000,
        maxPoolSize: 5,
    });
    try {
        await client.connect();
        const report = await runManagerReconciliation(client.db(), { sampleSize });
        console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatReconciliationReport(report));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Manager reconciliation failed: ${safe}`);
        process.exit(1);
    });
