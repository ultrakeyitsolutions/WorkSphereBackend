/**
 * ORG 12.1I: one real delegation-scheduler sweep against the isolated database, at the real clock.
 * The isolated backend runs with RUN_JOBS=false (no reminders, billing or purge jobs), so the
 * end-to-end workflows drive DelegationScheduler.sweep() — the same code the job runs every minute —
 * from here instead of waiting for a timer that is deliberately off.
 *
 *   npm run isolated:exec -- scripts/isolated/sweep-delegations.ts
 */
import mongoose from 'mongoose';

async function main() {
    if (!/^mongodb:\/\/127\.0\.0\.1:/.test(process.env.MONGODB_URI ?? '')) throw new Error('refusing: database is not local');
    await mongoose.connect(process.env.MONGODB_URI!, { autoIndex: false });
    const { DelegationScheduler } = await import('../../src/modules/organization/delegations/delegation.scheduler');
    const result = await DelegationScheduler.sweep(new Date());
    console.log(`SWEEP ${JSON.stringify(result)}`);
    await mongoose.disconnect();
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
