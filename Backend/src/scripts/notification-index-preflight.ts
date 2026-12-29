/**
 * Read-only preflight for the notification idempotency index (ORG 12.1B). Writes nothing.
 *
 * Usage (reads MONGODB_URI like the other scripts):
 *   npm run notifications:index-preflight
 *   npm run notifications:index-preflight -- --json
 *   npm run notifications:index-preflight -- --samples=0
 *
 * Uses its own MongoDB client with a secondary-preferred read preference, not connectDatabase()
 * (which can create collections and indexes). Exit code 2 when the index cannot be installed yet.
 */
import mongoose from 'mongoose';

async function main(): Promise<number> {
    const args = process.argv.slice(2);
    const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1];
    const sampleSize = value('samples') === undefined ? 20 : Number(value('samples'));
    if (!Number.isInteger(sampleSize) || sampleSize < 0) throw new Error('--samples must be 0 or a positive whole number');

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup only; does not connect
    const { runNotificationIndexPreflight, formatNotificationIndexPreflight } = await import('../modules/notifications/notification-index-preflight.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, {
        readPreference: 'secondaryPreferred', retryWrites: false, serverSelectionTimeoutMS: 15000, maxPoolSize: 5,
    });
    try {
        await client.connect();
        const report = await runNotificationIndexPreflight(client.db() as any, { sampleSize });
        console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatNotificationIndexPreflight(report));
        return report.safeToInstall ? 0 : 2;
    } finally {
        await client.close();
    }
}

main()
    .then((code) => process.exit(code))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Notification index preflight failed: ${safe}`);
        process.exit(1);
    });
