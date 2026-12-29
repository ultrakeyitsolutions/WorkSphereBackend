/**
 * Member permission migration (PR 9F): moves account-level permission overrides to the company
 * membership they belong to. See docs/ACCESS_CONTROL_BASELINE.md ("PR 9") before any use.
 *
 * Dry run by default: plans and counts, writes nothing.
 *
 *   npm run member-permissions:migrate                                   dry run, every company
 *   npm run member-permissions:migrate -- --company=<id>                 one company
 *   npm run member-permissions:migrate -- --batch-size=500 --samples=0   counts only
 *   npm run member-permissions:migrate -- --apply --confirm-database=<name>
 *   npm run member-permissions:migrate -- --resume=<runId> --apply --confirm-database=<name>
 *   npm run member-permissions:migrate -- --rollback=<runId>             rollback dry run
 *   npm run member-permissions:migrate -- --rollback=<runId> --apply --confirm-database=<name>
 *
 * --apply needs --confirm-database with the exact name of the database MONGODB_URI points at,
 * so it cannot run against another database by mistake. Uses its own MongoDB client.
 */
import mongoose from 'mongoose';

function arg(args: string[], name: string): string | undefined {
    return args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const companyId = arg(args, 'company');
    const resume = arg(args, 'resume');
    const rollback = arg(args, 'rollback');
    const confirm = arg(args, 'confirm-database');
    const batchSize = Number(arg(args, 'batch-size') ?? 500);
    const samples = Number(arg(args, 'samples') ?? 10);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) throw new Error('--batch-size must be between 1 and 5000');
    if (!Number.isInteger(samples) || samples < 0) throw new Error('--samples must be 0 or a positive whole number');
    if (companyId && !mongoose.Types.ObjectId.isValid(companyId)) throw new Error('--company must be a company id');
    if (resume && rollback) throw new Error('Use --resume or --rollback, not both');
    if (resume && !apply) throw new Error('--resume continues an applied run: add --apply');

    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup for Atlas lookups on Windows; does not connect
    const migration = await import('../modules/access-control/member-permission-migration.js');

    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 15000, maxPoolSize: 5 });
    try {
        await client.connect();
        const db = client.db();
        if (apply && confirm !== db.databaseName) {
            throw new Error('--apply writes: add --confirm-database=<name of the database MONGODB_URI points at>');
        }
        const report = rollback
            ? await migration.rollbackMemberPermissionMigration(db, client, { runId: rollback, apply, sampleSize: samples })
            : await migration.runMemberPermissionMigration(db, client, {
                mode: apply ? 'apply' : 'dry-run', companyId, batchSize, sampleSize: samples, resumeRunId: resume,
                onProgress: (p) => process.stderr.write(`  batch ${p.batches}: ${p.scanned} scanned, ${p.written} written\n`),
            });
        console.log(migration.formatMigrationReport(report));
    } finally {
        await client.close();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Member permission migration failed: ${safe}`);
        process.exit(1);
    });
