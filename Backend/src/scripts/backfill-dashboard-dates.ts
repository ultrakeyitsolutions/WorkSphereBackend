/**
 * One-time backfill so dashboard analytics can date completions correctly.
 *
 *  1. Tasks in a "completed" status (Completed / Done / Closed / Resolved …) with no
 *     completedDate  → completedDate = updatedAt (best available approximation).
 *  2. Tasks with a completedDate whose status is NOT completed (reopened through the
 *     generic edit endpoint before the sync hook existed) → completedDate removed.
 *  3. Projects with status Completed and no actualEndDate → actualEndDate = updatedAt.
 *
 * Usage:
 *   npx tsx src/scripts/backfill-dashboard-dates.ts            # dry run (counts only)
 *   npx tsx src/scripts/backfill-dashboard-dates.ts --apply    # write changes
 *
 * Uses raw collection updates so `updatedAt` is not bumped and save hooks don't run.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { connectDatabase } from '../config/database';
import { Task } from '../modules/tasks/task.model';
import { Status } from '../modules/tasks/status.model';
import { Project } from '../modules/companyadmin/projects/project.model';
import { classifyStatusName } from '../modules/dashboard/utils/dashboard-metrics';

async function run() {
    const apply = process.argv.includes('--apply');
    await connectDatabase();

    const statuses = await Status.find({}).select('_id name').lean();
    const completedIds = statuses.filter((s) => classifyStatusName(s.name).isCompleted).map((s) => s._id);
    const nonCompletedIds = statuses.filter((s) => !classifyStatusName(s.name).isCompleted).map((s) => s._id);

    console.log(`Statuses: ${statuses.length} (${completedIds.length} count as completed)`);

    const missingCompletedDate = { statusId: { $in: completedIds }, completedDate: null };
    const staleCompletedDate = { statusId: { $in: nonCompletedIds }, completedDate: { $ne: null } };
    const projectsMissingEnd = { status: 'Completed', actualEndDate: null };

    const [a, b, c] = await Promise.all([
        Task.countDocuments(missingCompletedDate),
        Task.countDocuments(staleCompletedDate),
        Project.countDocuments(projectsMissingEnd),
    ]);
    console.log(`Tasks completed without completedDate : ${a}`);
    console.log(`Tasks NOT completed but with completedDate : ${b}`);
    console.log(`Completed projects without actualEndDate : ${c}`);

    if (!apply) {
        console.log('\nDry run only. Re-run with --apply to write these fixes.');
        return;
    }

    const r1 = await Task.collection.updateMany(missingCompletedDate, [{ $set: { completedDate: '$updatedAt' } }]);
    const r2 = await Task.collection.updateMany(staleCompletedDate, { $unset: { completedDate: '' } });
    const r3 = await Project.collection.updateMany(projectsMissingEnd, [{ $set: { actualEndDate: '$updatedAt' } }]);
    console.log(`\nUpdated: ${r1.modifiedCount} tasks dated, ${r2.modifiedCount} stale dates cleared, ${r3.modifiedCount} projects dated.`);
}

run()
    .then(() => mongoose.disconnect())
    .catch((err) => {
        console.error(err);
        mongoose.disconnect().then(() => process.exit(1));
    });
