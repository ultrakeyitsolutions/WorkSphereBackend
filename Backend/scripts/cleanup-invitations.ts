/**
 * cleanup-invitations.ts
 *
 * One-off cleanup to run ONCE before/after deploying the strict-invitation changes.
 *
 *  1. Duplicate PENDING invitations (same company + email/phone): keeps the newest,
 *     marks the rest CANCELLED. Required, otherwise the new unique index
 *     `uniq_pending_invite_email` / `uniq_pending_invite_phone` cannot be built.
 *  2. PENDING / ACCEPTED invitations that belong to members who were already
 *     deleted (no membership row any more) → REVOKED, so they disappear from the
 *     invitation list.
 *  3. Builds the new indexes.
 *
 * Usage:
 *   npx tsx scripts/cleanup-invitations.ts --dry-run
 *   npx tsx scripts/cleanup-invitations.ts --execute
 */

import mongoose from 'mongoose';
import { Invitation } from '../src/modules/companyadmin/invitations/invitation.model';
import CompanyMember from '../src/modules/companyadmin/invitations/company-member.model';

const EXECUTE = process.argv.includes('--execute');

async function dedupePending(field: 'email' | 'phoneNumber') {
    const groups = await Invitation.aggregate([
        { $match: { status: 'PENDING', [field]: { $type: 'string' } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: { companyId: '$companyId', value: `$${field}` }, ids: { $push: '$_id' }, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
    ]);
    const toCancel = groups.flatMap((g: any) => g.ids.slice(1));
    console.log(`[${field}] duplicate pending groups: ${groups.length}, invitations to cancel: ${toCancel.length}`);
    if (EXECUTE && toCancel.length) {
        await Invitation.updateMany(
            { _id: { $in: toCancel } },
            { $set: { status: 'CANCELLED', cancelledAt: new Date() } }
        );
    }
}

async function revokeOrphanedAccepted() {
    const accepted = await Invitation.find({ status: 'ACCEPTED', acceptedUserId: { $ne: null } })
        .select('_id companyId acceptedUserId')
        .lean();
    const orphaned: any[] = [];
    for (const inv of accepted) {
        const exists = await CompanyMember.exists({ companyId: inv.companyId, userId: inv.acceptedUserId });
        if (!exists) orphaned.push(inv._id);
    }
    console.log(`accepted invitations of deleted members: ${orphaned.length}`);
    if (EXECUTE && orphaned.length) {
        await Invitation.updateMany(
            { _id: { $in: orphaned } },
            { $set: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'MEMBER_DELETED_LEGACY' } }
        );
    }
}

async function main() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);
    console.log(EXECUTE ? 'EXECUTE mode — changes will be written' : 'DRY RUN — no changes written');

    await dedupePending('email');
    await dedupePending('phoneNumber');
    await revokeOrphanedAccepted();

    if (EXECUTE) {
        await Invitation.createIndexes(); // only creates missing indexes, never drops
        console.log('Invitation indexes created.');
    }
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
