/**
 * Create every missing schema index (never drops any).
 * Usage: npm run db:indexes
 */
import mongoose from 'mongoose';
import { env } from '../config/env';
import '../app'; // registers every model
import { ensureIndexes } from '../database/ensure-indexes';

(async () => {
    await mongoose.connect(env.MONGODB_URI, { autoIndex: false });
    const { failed } = await ensureIndexes();
    await mongoose.disconnect();
    process.exit(failed > 0 ? 1 : 0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
