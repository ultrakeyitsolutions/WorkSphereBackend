/**
 * ORG 12L: database operations, response size and time of the ORG 12 read endpoints
 * (analytics overview, health, activity, chart, full export) for synthetic companies of 100,
 * 1,000 and 5,000 employees, on an isolated in-memory MongoDB replica set on the local machine.
 * Counted with mongoose debug, authentication included. These are measurements of this test
 * setup, not production figures. ORG_PERF_REPORT=<file> writes the table as JSON.
 *
 * Bounds asserted: the analytics, health and activity endpoints run the same number of queries at
 * every size (no per-row queries), a cached overview runs fewer queries than an uncached one, and
 * the CSV export contains every person.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Row = Record<string, string | number>;
const SIZES = [
    { employees: 100, departments: 12, teams: 8 },
    { employees: 1000, departments: 40, teams: 40 },
    { employees: 5000, departments: 150, teams: 200 },
    // ORG 12.1C: a larger company, measured for the export comparison only.
    { employees: 10000, departments: 300, teams: 400, exportOnly: true },
] as Array<{ employees: number; departments: number; teams: number; exportOnly?: boolean }>;

describe('ORG 12L organization analytics, health and export by company size', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let cache: typeof import('../src/modules/organization/analytics/org-analytics.cache');
    const table: Row[] = [];
    const companies: Array<{ size: typeof SIZES[number]; adminToken: string; adminId: string; companyId: string }> = [];
    const exportTable: Row[] = [];

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        cache = await import('../src/modules/organization/analytics/org-analytics.cache');
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentMembership } = await import('../src/modules/organization/department-membership.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { Team } = await import('../src/modules/teams/team.model');
        const { Company } = await import('../src/modules/super-admin/companies/company.model');
        const { CompanyMember, User, Role } = f.models as any;
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), Team.createIndexes(), CompanyMember.createIndexes()]);
        const roleIds = new Map((await Role.find({})).map((r: any) => [r.name, r._id]));
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);

        for (const size of SIZES) {
            const slug = `perf12-${size.employees}`;
            const company: any = await Company.create({ name: `Perf ${size.employees}`, slug, tenantId: `tenant-${slug}`, companyEmail: `office@${slug}.example` });
            const cid = company._id as Types.ObjectId;
            const admin: any = await User.create({ name: `Admin ${slug}`, email: `admin@${slug}.example`, password: 'x'.repeat(60), role: roleIds.get('COMPANY_ADMIN'), companyId: cid });
            await Company.updateOne({ _id: cid }, { $set: { adminId: admin._id } });

            const deps = Array.from({ length: size.departments }, (_, i) => ({ _id: new Types.ObjectId(), i }));
            await Department.insertMany(deps.map(({ _id, i }) => {
                const parent = i < Math.ceil(size.departments / 3) ? null : deps[Math.floor(i / 3)]._id;
                return { _id, companyId: cid, name: `Department ${i}`, normalizedName: `department ${i}`, code: `D${i}`, normalizedCode: `D${i}`, parentDepartmentId: parent, status: 'ACTIVE', sortOrder: i, createdBy: admin._id };
            }));
            const users = await User.insertMany(Array.from({ length: size.employees }, (_, i) => ({
                name: `Person ${i}`, email: `p${i}@${slug}.example`, password: 'x'.repeat(60), role: roleIds.get('User'), companyId: cid,
            })));
            const members = users.map((u: any) => ({ _id: new Types.ObjectId(), userId: u._id }));
            await CompanyMember.insertMany(members.map((m) => ({ ...m, companyId: cid, roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), memberType: 'EMPLOYEE', status: 'ACTIVE' })));
            // Every 10th person has no department (a health finding); the rest one primary seat.
            await DepartmentMembership.insertMany(members.filter((_, i) => i % 10 !== 9).map((m, i) => ({
                companyId: cid, departmentId: deps[i % deps.length]._id, companyMemberId: m._id, organizationalPosition: i < deps.length - 2 ? 'HEAD' : 'MEMBER',
                isPrimary: true, status: 'ACTIVE', assignmentKind: 'PERMANENT', startDate: new Date(Date.now() - (i % 60) * 86_400_000), assignedBy: admin._id,
            })));
            await Team.insertMany(Array.from({ length: size.teams }, (_, i) => ({
                companyId: cid, name: `Team ${i}`, organizationDepartmentId: deps[i % deps.length]._id, leadId: i % 4 === 0 ? null : users[i]._id,
                memberIds: users.slice(i * 5, i * 5 + 5).map((u: any) => u._id), projectIds: [], createdBy: admin._id,
            })));
            await DepartmentHistory.insertMany(Array.from({ length: Math.min(size.employees, 2000) }, (_, i) => ({
                companyId: cid, departmentId: deps[i % deps.length]._id, action: 'UPDATED', actorId: admin._id, version: 1, createdAt: new Date(Date.now() - i * 3_600_000),
            })), { timestamps: false } as any);
            companies.push({ size, adminToken: f.tokenFor(admin, 'COMPANY_ADMIN', company), adminId: String(admin._id), companyId: String(cid) });
        }
        rollout.setOrganizationFoundationForTests('on');
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        rollout?.setOrganizationFoundationForTests('off');
        console.log('\n[ORG 12L] analytics cost\n' + JSON.stringify(table, null, 1));
        if (process.env.ORG_PERF_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ORG_PERF_REPORT, JSON.stringify(table, null, 1));
            writeFileSync(process.env.ORG_PERF_REPORT.replace(/\.json$/, '') + '-export.json', JSON.stringify(exportTable, null, 1));
        }
        vi.restoreAllMocks();
        await f?.stop();
    }, 120_000);

    const measure = async (token: string, path: string) => {
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        const started = performance.now();
        let res: any;
        try {
            res = await f.send(token, 'get', path);
        } finally {
            mongoose.set('debug', false);
        }
        expect(res.status, `${path}: ${String(res.text ?? JSON.stringify(res.body)).slice(0, 200)}`).toBe(200);
        const text = typeof res.text === 'string' && res.text.length ? res.text : JSON.stringify(res.body);
        return { queries, bytes: Buffer.byteLength(text), ms: Math.round(performance.now() - started), body: res.body, text };
    };

    it('analytics, health and activity stay flat as companies grow; the export contains everyone', async () => {
        const perEndpoint = new Map<string, number[]>();
        for (const c of companies.filter((x) => !x.size.exportOnly)) {
            const cases: Array<[string, string, boolean]> = [
                ['analytics access', '/organization-analytics/access', true],
                ['overview, uncached (fresh=1)', '/organization-analytics/overview?fresh=1', true],
                ['overview, cached', '/organization-analytics/overview', true],
                ['health scan, uncached (fresh=1), page of 100', '/organization-analytics/health?limit=100&fresh=1', true],
                ['health, cached', '/organization-analytics/health?limit=100', true],
                ['activity, page of 20', '/organization-analytics/activity?limit=20', true],
                ['chart hierarchy', '/organization-chart/hierarchy', false],
                ['chart statistics', '/organization-chart/statistics', false],
                ['export CSV, all people', '/organization-chart/export?format=csv&includeMembers=true', false],
            ];
            for (const [label, path, flat] of cases) {
                if (label === 'overview, cached') {
                    cache.clearOrganizationAnalyticsCache();
                    await measure(c.adminToken, path); // fills the cache
                } else {
                    await measure(c.adminToken, path); // warm-up
                }
                const m = await measure(c.adminToken, path);
                table.push({ employees: c.size.employees, departments: c.size.departments, teams: c.size.teams, endpoint: label, queries: m.queries, bytes: m.bytes, ms: m.ms });
                if (flat) perEndpoint.set(label, [...(perEndpoint.get(label) ?? []), m.queries]);
                if (label.startsWith('overview, uncached')) expect(m.body.data.summary).toBeTruthy();
                if (label.startsWith('export CSV')) {
                    // every person with a seat appears at least once
                    const seated = c.size.employees - Math.floor(c.size.employees / 10);
                    const personRows = m.text.split('\n').filter((l) => /Person \d+/.test(l)).length;
                    expect(personRows, 'CSV rows').toBeGreaterThanOrEqual(seated);
                }
            }
            const uncached = table.find((r) => r.employees === c.size.employees && r.endpoint === 'overview, uncached (fresh=1)')!;
            const cached = table.find((r) => r.employees === c.size.employees && r.endpoint === 'overview, cached')!;
            expect(Number(cached.queries)).toBeLessThan(Number(uncached.queries));
        }
        for (const [label, counts] of perEndpoint) {
            expect(new Set(counts).size, `${label}: ${counts.join(', ')}`).toBe(1);
        }
    }, 600_000);
    it('ORG 12.1C: the chart export before (per unit) and after (batched): same rows, bounded queries', async () => {
        const chart = await import('../src/modules/organization/chart/org-chart.service');
        const ctx = await import('../src/modules/access-control/access-context');
        const { toCsv } = chart;
        const RUNS = 5;
        const stats = (xs: number[]) => {
            const sorted = [...xs].sort((x, y) => x - y);
            const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
            return { median: pct(50), p95: pct(95) };
        };
        for (const c of companies) {
            const v = await ctx.runWithAccessContext(() => chart.resolveChartViewer(c.adminId, c.companyId));
            const results: Record<string, any> = {};
            for (const [label, fn] of [
                ['before (ORG 12B, per unit)', () => chart.OrganizationChartService.allExportRowsPaged(v, { includeMembers: true })],
                ['after (ORG 12.1C, batched)', () => chart.OrganizationChartService.allExportRows(v, { includeMembers: true })],
            ] as const) {
                const times: number[] = [];
                let queries = 0;
                let heap = 0;
                let rows: any[] = [];
                for (let run = 0; run < RUNS; run++) {
                    let q = 0;
                    (global as any).gc?.();
                    const heapBefore = process.memoryUsage().heapUsed;
                    mongoose.set('debug', () => { q++; });
                    const started = performance.now();
                    try {
                        rows = (await ctx.runWithAccessContext(() => fn())).rows;
                    } finally {
                        mongoose.set('debug', false);
                    }
                    times.push(performance.now() - started);
                    heap = Math.max(heap, process.memoryUsage().heapUsed - heapBefore);
                    queries = q;
                }
                const csv = toCsv(rows, 'measure');
                const { median, p95 } = stats(times);
                results[label] = rows;
                exportTable.push({
                    employees: c.size.employees, departments: c.size.departments, teams: c.size.teams, implementation: label, queries, runs: RUNS,
                    medianMs: Math.round(median), p95Ms: Math.round(p95), heapDeltaMB: Math.round((heap / 1048576) * 10) / 10,
                    csvBytes: Buffer.byteLength(csv), records: rows.length,
                });
            }
            const [beforeRows, afterRows] = Object.values(results);
            expect(afterRows).toEqual(beforeRows);
            const after = exportTable[exportTable.length - 1];
            expect(Number(after.queries), `${c.size.employees}`).toBeLessThanOrEqual(30);
        }
        console.log('\n[ORG 12.1C] export before/after\n' + JSON.stringify(exportTable, null, 1));
        // Bounded: the batched export runs the same number of queries at every size.
        const afterQueries = exportTable.filter((r) => String(r.implementation).startsWith('after')).map((r) => r.queries);
        expect(new Set(afterQueries).size, afterQueries.join(', ')).toBe(1);
    }, 1_800_000);
});
