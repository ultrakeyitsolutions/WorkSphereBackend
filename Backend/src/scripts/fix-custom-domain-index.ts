import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDatabase } from '../config/database';
import {
    WhiteLabelSettings,
    CUSTOM_DOMAIN_UNIQUE_INDEX,
} from '../modules/super-admin/white-label/white-label.model';

dotenv.config();

/**
 * One-off fix for registration failing with 409 (E11000 on whitelabelsettings.customDomain).
 *
 * The old `customDomain_1` index was `unique + sparse`. Sparse indexes still index an explicit
 * `null`, and every company is created with `customDomain: null`, so only the first company
 * could ever be registered. This drops that index and creates the partial unique index declared
 * on the model (unique only when customDomain is a string).
 *
 * Safe to run more than once. Usage: npm run fix:custom-domain-index
 */
async function main() {
    await connectDatabase();
    const collection = WhiteLabelSettings.collection;

    const indexes = await collection.indexes();
    const legacy = indexes.find((ix) => ix.name === 'customDomain_1');
    if (legacy) {
        await collection.dropIndex('customDomain_1');
        console.log('✅ Dropped legacy index customDomain_1 (unique + sparse).');
    } else {
        console.log('ℹ️  Legacy index customDomain_1 not present — nothing to drop.');
    }

    // Real domains must still be unique: fail loudly if duplicates exist instead of guessing.
    const dupes = await collection
        .aggregate([
            { $match: { customDomain: { $type: 'string' } } },
            { $group: { _id: '$customDomain', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
        ])
        .toArray();
    if (dupes.length > 0) {
        console.error('❌ Duplicate custom domains found; resolve these before re-running:', dupes);
        process.exitCode = 1;
        return;
    }

    await WhiteLabelSettings.createIndexes();
    const after = await collection.indexes();
    const ok = after.some((ix) => ix.name === CUSTOM_DOMAIN_UNIQUE_INDEX);
    console.log(ok ? `✅ Partial unique index ${CUSTOM_DOMAIN_UNIQUE_INDEX} is in place.` : '❌ Partial index was not created.');
    if (!ok) process.exitCode = 1;
}

main()
    .catch((err) => {
        console.error('❌ Failed to fix customDomain index:', err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
