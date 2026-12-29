/**
 * Department migration planning (ORG 1I). DRY RUN by default: prints what would happen to every
 * team of one company under an explicit legacy-to-department mapping. Writes nothing.
 *
 *   npm run organization:migration-plan -- --mapping=./mapping.json [--json]
 *
 * mapping.json: { "companyId": "...", "mappings": [ { "legacyDesignationId": "...", "departmentId": "..." } ] }
 *
 * Applying is deliberately not offered against shared databases in ORG 1: --apply is refused
 * unless MONGODB_URI points at this machine (127.0.0.1 / localhost) AND --i-understand-this-writes
 * is given. Use it only with isolated synthetic databases. --resume=<runId> continues a run;
 * --rollback-plan=<runId> lists what a run changed (executes nothing).
 */
import { readFileSync } from 'fs';
import mongoose from 'mongoose';

const LOOPBACK = /^mongodb:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//;

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    const migration = await import('../modules/organization/department-migration.js');

    const apply = args.includes('--apply');
    if (apply && (!LOOPBACK.test(env.MONGODB_URI) || !args.includes('--i-understand-this-writes'))) {
        throw new Error('--apply is only allowed on a local isolated database with --i-understand-this-writes');
    }

    await mongoose.connect(env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15000 });
    try {
        const rollbackRun = value('rollback-plan');
        if (rollbackRun) {
            console.log(JSON.stringify(await migration.prepareRollback(rollbackRun), null, 2));
            return;
        }
        const mappingPath = value('mapping');
        if (!mappingPath) throw new Error('--mapping=<file> is required');
        const file = JSON.parse(readFileSync(mappingPath, 'utf8'));
        if (!file || typeof file.companyId !== 'string' || !Array.isArray(file.mappings)) throw new Error('The mapping file is not valid');

        if (!apply) {
            const plan = await migration.planTeamDepartmentMigration(file);
            if (args.includes('--json')) console.log(JSON.stringify(plan, null, 2));
            else {
                console.log(`Dry run for company ${plan.companyId} (mapping ${plan.mappingHash})`);
                console.log(`  LINK ${plan.counts.LINK}  SKIP ${plan.counts.SKIP}  REVIEW ${plan.counts.REVIEW}  CONFLICT ${plan.counts.CONFLICT}`);
                console.log(`  mapping issues: ${plan.mappingIssues.length}; manager assignments for review: ${plan.managerAssignmentsForReview}`);
            }
            return;
        }
        const result = await migration.applyTeamDepartmentMigration(file, { actor: 'cli', runId: value('resume'), batchSize: Number(value('batch') || 200) });
        console.log(JSON.stringify(result, null, 2));
    } finally {
        await mongoose.disconnect();
    }
}

main()
    .then(() => process.exit(0))
    .catch((error: any) => {
        const safe = error?.constructor === Error ? error.message : error?.codeName || error?.name || 'unknown error';
        console.error(`Department migration planning failed: ${safe}`);
        process.exit(1);
    });
