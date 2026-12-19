/**
 * One-off, idempotent: turn the default-on member permissions
 * (PROJECT_CREATE, PROJECT_UPDATE, QUICK_MEETING_CREATE) on for every existing
 * non-admin system role, so all members have them unless a Company Admin turns
 * them off for a specific person (user.revokedPermissions).
 *
 *   npm run permissions:default-on            # apply
 *   npm run permissions:default-on -- --dry-run
 *
 * Admin roles are skipped: they already bypass permission checks.
 * Per-user revokes are never touched, so anyone already switched off stays off.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDatabase } from '../config/database';
import { Role } from '../modules/roles/role.model';
import { Permission } from '../modules/permissions/permission.model';
import { DEFAULT_ON_MEMBER_PERMISSION_NAMES } from '../database/seeds/seed-roles';

dotenv.config();

const ADMIN_ROLE_NAMES = new Set(['SUPER_ADMIN', 'COMPANY_ADMIN', 'ADMIN', 'Admin']);

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    console.log(`Default-on member permissions (${dryRun ? 'DRY-RUN' : 'APPLY'})`);
    console.log(`Permissions: ${DEFAULT_ON_MEMBER_PERMISSION_NAMES.join(', ')}\n`);

    await connectDatabase();

    const perms = await Permission.find({ name: { $in: DEFAULT_ON_MEMBER_PERMISSION_NAMES } }).lean();
    const missing = DEFAULT_ON_MEMBER_PERMISSION_NAMES.filter((n) => !perms.some((p) => p.name === n));
    if (missing.length) {
        throw new Error(`Permissions not found in the database: ${missing.join(', ')}. Run "npm run db:seed" first.`);
    }

    const roles = await Role.find({});
    let updated = 0;
    for (const role of roles) {
        if (ADMIN_ROLE_NAMES.has(role.name)) continue;
        const current = (role.permissions || []).map(String);
        const toAdd = perms.filter((p) => !current.includes(String(p._id)));
        if (toAdd.length === 0) {
            console.log(`  = ${role.name}: already has them`);
            continue;
        }
        console.log(`  + ${role.name}: adding ${toAdd.map((p) => p.name).join(', ')}`);
        if (!dryRun) {
            role.permissions.push(...(toAdd.map((p) => p._id) as any));
            await role.save();
        }
        updated++;
    }

    console.log(`\n${dryRun ? 'Would update' : 'Updated'} ${updated} role(s).`);
    console.log('Members pick this up on their next sign-in or session refresh.');
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Failed:', err?.message || err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
