/**
 * Team code uniqueness (ORG 5A): preflight and safe enforcement.
 *
 * Team codes are checked per company by the organization screens (TeamOrganizationService
 * assertCodeFree) but the database does not enforce them yet, so legacy writes or concurrent
 * requests may have produced duplicates. This script:
 *
 *   default   read-only: lists companies with duplicate codes (counts and team ids, never names)
 *   --apply   creates the partial unique index { companyId, code } on teams, ONLY when no
 *             duplicate exists; otherwise refuses and prints the report. Never changes a team.
 *
 * Usage (reads MONGODB_URI like the other scripts):
 *   npx tsx src/scripts/team-code-uniqueness.ts [--json] [--apply]
 *
 * Duplicates must be resolved by a Company Admin (rename a code in Teams) before --apply.
 * The index is not declared in team.model.ts: building it at startup on a database that still has
 * duplicates would fail. Add it to the schema only after every environment ran --apply.
 */
import mongoose from 'mongoose';

export const TEAM_CODE_INDEX = 'company_team_code_unique';

export async function findDuplicateTeamCodes(db: mongoose.mongo.Db, sampleSize = 10) {
    const rows = await db.collection('teams').aggregate([
        { $match: { code: { $type: 'string', $gt: '' } } },
        { $group: { _id: { companyId: '$companyId', code: { $toUpper: '$code' } }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
        { $match: { count: { $gt: 1 } } },
        { $sort: { count: -1 } },
    ]).toArray();
    return {
        duplicateGroups: rows.length,
        teamsInvolved: rows.reduce((n, r: any) => n + r.count, 0),
        companies: [...new Set(rows.map((r: any) => String(r._id.companyId)))].length,
        samples: rows.slice(0, sampleSize).map((r: any) => ({ companyId: String(r._id.companyId), count: r.count, teamIds: r.ids.slice(0, 10).map(String) })),
    };
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    process.env.DOTENV_CONFIG_QUIET = 'true';
    const { env } = await import('../config/env.js');
    await import('../config/database.js'); // DNS setup only; does not connect
    const client = new mongoose.mongo.MongoClient(env.MONGODB_URI, { retryWrites: false, serverSelectionTimeoutMS: 15000, maxPoolSize: 2 });
    try {
        await client.connect();
        const db = client.db();
        const report = await findDuplicateTeamCodes(db);
        if (!args.includes('--apply')) {
            console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : `Duplicate team codes: ${report.duplicateGroups} group(s), ${report.teamsInvolved} team(s) in ${report.companies} company(ies).`);
            return;
        }
        if (report.duplicateGroups > 0) {
            console.error('Refused: duplicate team codes exist. Resolve them first.');
            console.error(JSON.stringify(report, null, 2));
            process.exitCode = 2;
            return;
        }
        await db.collection('teams').createIndex(
            { companyId: 1, code: 1 },
            { unique: true, name: TEAM_CODE_INDEX, partialFilterExpression: { code: { $type: 'string', $gt: '' } } },
        );
        console.log(`Index ${TEAM_CODE_INDEX} created.`);
    } finally {
        await client.close();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
