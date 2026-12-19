/**
 * repair-index-conflicts.ts
 *
 * Cleans the data that stops unique indexes from being built at startup:
 *
 *  1. Attendance rows in the old format (userId/checkInTime, no employeeId/date).
 *     They collide on { companyId, employeeId: null, date: null }.
 *     → copied to `attendances_legacy_backup`, then deleted.
 *  2. Users with more than one active timer (TRACKING / PAUSED / ON_HOLD).
 *     → keeps the most recently updated one; the others become CANCELLED.
 *       Time already recorded (workedSeconds) is kept; an open interval is closed
 *       at the timer's last update, so no time is invented.
 *  3. Duplicate PENDING invitations (same company + email / phone).
 *     → keeps the newest, the rest become CANCELLED.
 *
 * Then run `npm run db:indexes` (or restart the server) to build the indexes.
 *
 * Usage:
 *   npx tsx scripts/repair-index-conflicts.ts            # dry run, writes nothing
 *   npx tsx scripts/repair-index-conflicts.ts --execute
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

const EXECUTE = process.argv.includes('--execute');
const ACTIVE = ['TRACKING', 'PAUSED', 'ON_HOLD'];

async function legacyAttendance(db: mongoose.mongo.Db) {
    const filter = { $or: [{ employeeId: null }, { date: null }] };
    const rows = await db.collection('attendances').find(filter).toArray();
    console.log(`[attendance] old-format rows without employeeId/date: ${rows.length}`);
    if (!EXECUTE || !rows.length) return;
    const backup = db.collection('attendances_legacy_backup');
    for (const row of rows) {
        await backup.replaceOne({ _id: row._id }, { ...row, backedUpAt: new Date() }, { upsert: true });
    }
    const { deletedCount } = await db.collection('attendances').deleteMany({ _id: { $in: rows.map((r) => r._id) } });
    console.log(`[attendance] backed up ${rows.length} to attendances_legacy_backup, deleted ${deletedCount}`);
}

async function duplicateActiveTimers(db: mongoose.mongo.Db) {
    const col = db.collection('timetrackings');
    const groups = await col
        .aggregate([
            { $match: { state: { $in: ACTIVE } } },
            { $sort: { updatedAt: -1, _id: -1 } },
            { $group: { _id: '$userId', ids: { $push: '$_id' }, n: { $sum: 1 } } },
            { $match: { n: { $gt: 1 } } },
        ])
        .toArray();
    const extra = groups.flatMap((g) => g.ids.slice(1));
    console.log(`[timers] users with several active timers: ${groups.length}, timers to cancel: ${extra.length}`);
    if (!EXECUTE || !extra.length) return;

    const now = new Date();
    let n = 0;
    for (const t of await col.find({ _id: { $in: extra } }).toArray()) {
        const closedAt: Date = t.updatedAt || now;
        const intervals = (t.intervals || []).map((iv: any) => (iv.endedAt ? iv : { ...iv, endedAt: closedAt }));
        const res = await col.updateOne(
            { _id: t._id, state: t.state }, // skip if it changed meanwhile
            { $set: { state: 'CANCELLED', endedAt: closedAt, intervals }, $inc: { __v: 1 } }
        );
        n += res.modifiedCount;
    }
    console.log(`[timers] cancelled ${n}`);
}

async function duplicatePendingInvites(db: mongoose.mongo.Db, field: 'email' | 'phoneNumber') {
    const col = db.collection('invitations');
    const groups = await col
        .aggregate([
            { $match: { status: 'PENDING', [field]: { $type: 'string' } } },
            { $sort: { createdAt: -1, _id: -1 } },
            { $group: { _id: { companyId: '$companyId', value: `$${field}` }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
            { $match: { n: { $gt: 1 } } },
        ])
        .toArray();
    const extra = groups.flatMap((g) => g.ids.slice(1));
    console.log(`[invitations:${field}] duplicate pending groups: ${groups.length}, invitations to cancel: ${extra.length}`);
    if (EXECUTE && extra.length) {
        const { modifiedCount } = await col.updateMany(
            { _id: { $in: extra }, status: 'PENDING' },
            { $set: { status: 'CANCELLED', cancelledAt: new Date() } }
        );
        console.log(`[invitations:${field}] cancelled ${modifiedCount}`);
    }
}

async function main() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri, { autoIndex: false });
    const db = mongoose.connection.db!;
    console.log(EXECUTE ? 'EXECUTE — changes will be written' : 'DRY RUN — nothing is written (add --execute)');

    await legacyAttendance(db);
    await duplicateActiveTimers(db);
    await duplicatePendingInvites(db, 'email');
    await duplicatePendingInvites(db, 'phoneNumber');

    if (EXECUTE) console.log('Done. Now run: npm run db:indexes');
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
