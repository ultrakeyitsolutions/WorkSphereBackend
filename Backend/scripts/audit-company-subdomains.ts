/**
 * audit-company-subdomains.ts
 *
 * Read-only check of existing companies before turning on per-company subdomains.
 * Nothing is renamed automatically (company identifiers are never overwritten);
 * the report lists companies that need a subdomain assigned by a Super Admin via
 *   PATCH /api/super-admin/companies/:companyId/subdomain   { "subdomain": "acme" }
 *
 * Checks:
 *   - every non-deleted company has a slug (= subdomain)
 *   - the slug is a valid DNS label and not reserved
 *   - the unique index on companies.slug exists (--ensure-indexes creates missing ones)
 *
 * Usage:
 *   npx tsx scripts/audit-company-subdomains.ts
 *   npx tsx scripts/audit-company-subdomains.ts --ensure-indexes
 */

import mongoose from 'mongoose';
import { Company } from '../src/modules/super-admin/companies/company.model';
import { validateSubdomain, suggestSubdomain } from '../src/utils/tenant-url.util';

async function main() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);

    const companies = await Company.find({ status: { $ne: 'DELETED' } })
        .select('_id name slug status')
        .lean();

    const problems: Array<{ id: string; name: string; slug: string; status: string; issue: string; suggestion: string }> = [];
    for (const c of companies as any[]) {
        const issue = c.slug ? validateSubdomain(c.slug) : 'missing subdomain';
        if (issue) {
            problems.push({
                id: String(c._id),
                name: c.name,
                slug: c.slug || '',
                status: c.status,
                issue,
                suggestion: suggestSubdomain(c.name),
            });
        }
    }

    console.log(`Companies checked: ${companies.length}`);
    console.log(`Ready (valid subdomain): ${companies.length - problems.length}`);
    console.log(`Need a subdomain assigned: ${problems.length}`);
    if (problems.length) console.table(problems);

    const indexes = await Company.collection.indexes();
    const slugUnique = indexes.some((ix: any) => ix.unique && ix.key && Object.keys(ix.key).length === 1 && ix.key.slug === 1);
    console.log(`Unique index on slug: ${slugUnique ? 'present' : 'MISSING'}`);

    if (process.argv.includes('--ensure-indexes')) {
        await Company.createIndexes(); // creates missing indexes only, never drops
        console.log('Company indexes ensured.');
    }

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
