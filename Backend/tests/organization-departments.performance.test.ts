/**
 * ORG 1N: database operations, response size and time of the Department endpoints for synthetic
 * companies of 10, 100, 1,000 and 5,000 employees (isolated in-memory MongoDB, local machine).
 * Counted with mongoose debug, authentication included. These are measurements of this test
 * setup, not production figures. ORG_PERF_REPORT=<file> writes the table.
 *
 * The bound that matters: the number of queries does not grow with the number of employees or
 * departments (no query per department, no recursive queries).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Row = Record<string, string | number>;
const SIZES = [
    { employees: 10, departments: 4, teams: 2 },
    { employees: 100, departments: 12, teams: 8 },
    { employees: 1000, departments: 40, teams: 40 },
    { employees: 5000, departments: 150, teams: 200 },
];

describe('ORG 1 department endpoints: queries and payload by company size', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    const table: Row[] = [];
    const companies: Array<{ size: typeof SIZES[number]; adminToken: string; employeeToken: string; leadToken: string }> = [];

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentMembership } = await import('../src/modules/organization/department-membership.model');
        const { Team } = await import('../src/modules/teams/team.model');
        const { Company } = await import('../src/modules/super-admin/companies/company.model');
        const { CompanyMember, User, Role } = f.models as any;
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), Team.createIndexes(), CompanyMember.createIndexes()]);
        const roleIds = new Map((await Role.find({})).map((r: any) => [r.name, r._id]));
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);

        for (const size of SIZES) {
            const slug = `perf-${size.employees}`;
            const company: any = await Company.create({ name: `Perf ${size.employees}`, slug, tenantId: `tenant-${slug}`, companyEmail: `office@${slug}.example` });
            const cid = company._id as Types.ObjectId;
            const admin: any = await User.create({ name: `Admin ${slug}`, email: `admin@${slug}.example`, password: 'x'.repeat(60), role: roleIds.get('COMPANY_ADMIN'), companyId: cid });
            const employee: any = await User.create({ name: `Emp ${slug}`, email: `emp@${slug}.example`, password: 'x'.repeat(60), role: roleIds.get('User'), companyId: cid });
            const lead: any = await User.create({ name: `Lead ${slug}`, email: `lead@${slug}.example`, password: 'x'.repeat(60), role: roleIds.get('User'), companyId: cid });
            await Company.updateOne({ _id: cid }, { $set: { adminId: admin._id } });

            // Departments: a third at the top, the rest one or two levels below.
            const deps = Array.from({ length: size.departments }, (_, i) => ({ _id: new Types.ObjectId(), i }));
            await Department.insertMany(deps.map(({ _id, i }) => {
                const parent = i < Math.ceil(size.departments / 3) ? null : deps[Math.floor(i / 3)]._id;
                return { _id, companyId: cid, name: `Department ${i}`, normalizedName: `department ${i}`, code: `D${i}`, normalizedCode: `D${i}`, parentDepartmentId: parent, status: 'ACTIVE', sortOrder: i, createdBy: admin._id };
            }));
            // Members: the two real accounts plus synthetic ones, each in one primary department.
            const memberDocs = [
                { _id: new Types.ObjectId(), userId: employee._id },
                { _id: new Types.ObjectId(), userId: lead._id },
                ...Array.from({ length: size.employees - 2 }, () => ({ _id: new Types.ObjectId(), userId: new Types.ObjectId() })),
            ];
            await CompanyMember.insertMany(memberDocs.map((m) => ({ ...m, companyId: cid, roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), memberType: 'EMPLOYEE', status: 'ACTIVE' })));
            await DepartmentMembership.insertMany(memberDocs.map((m, i) => ({
                companyId: cid, departmentId: deps[i % deps.length]._id, companyMemberId: m._id, organizationalPosition: i < deps.length ? 'HEAD' : 'MEMBER', // ORG 3: at most one active head per department
                isPrimary: true, status: 'ACTIVE', assignmentKind: 'PERMANENT', startDate: new Date(), assignedBy: admin._id,
            })));
            await Team.insertMany(Array.from({ length: size.teams }, (_, i) => ({
                companyId: cid, name: `Team ${i}`, organizationDepartmentId: deps[i % deps.length]._id, leadId: i === 0 ? lead._id : null,
                memberIds: [], projectIds: [], createdBy: admin._id,
            })));
            const token = (user: any, role: string) => f.tokenFor(user, role, company);
            companies.push({ size, adminToken: token(admin, 'COMPANY_ADMIN'), employeeToken: token(employee, 'User'), leadToken: token(lead, 'User') });
        }
        rollout.setOrganizationFoundationForTests('on');
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        rollout?.setOrganizationFoundationForTests('off');
        console.log('\n[ORG 1] department endpoint cost\n' + JSON.stringify(table, null, 1));
        if (process.env.ORG_PERF_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ORG_PERF_REPORT, JSON.stringify(table, null, 1));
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
        expect(res.status, path).toBe(200);
        return { queries, bytes: Buffer.byteLength(JSON.stringify(res.body)), ms: Math.round(performance.now() - started), body: res.body };
    };

    it('keeps query counts flat as companies grow, and responses small', async () => {
        const perEndpoint = new Map<string, number[]>();
        for (const c of companies) {
            const cases: Array<[string, string, string]> = [
                ['access (baseline: auth + scope)', c.adminToken, '/departments/access'],
                ['list, admin, page of 20 + counts', c.adminToken, '/departments?limit=20&includeCounts=true'],
                ['list, admin, search', c.adminToken, '/departments?search=department%201&limit=20'],
                ['options, admin, page of 50', c.adminToken, '/departments/options?limit=50'],
                ['hierarchy, admin, all + counts', c.adminToken, '/departments/hierarchy?includeCounts=true'],
                ['hierarchy, admin, no counts', c.adminToken, '/departments/hierarchy'],
                ['detail, admin, with path + counts', c.adminToken, `/departments/${''}`],
                ['me, employee', c.employeeToken, '/departments/me'],
                ['list, team lead (scoped)', c.leadToken, '/departments?limit=20'],
            ];
            for (const [label, token, rawPath] of cases) {
                let path = rawPath;
                if (rawPath === '/departments/') {
                    const deepest = (await f.send(c.adminToken, 'get', '/departments?sort=sortOrder&order=desc&limit=1')).body.data.items[0].id;
                    path = `/departments/${deepest}?includeCounts=true`;
                }
                await measure(token, path); // warm-up (first-use costs such as model compilation)
                const m = await measure(token, path);
                table.push({ employees: c.size.employees, departments: c.size.departments, teams: c.size.teams, endpoint: label, queries: m.queries, bytes: m.bytes, ms: m.ms });
                perEndpoint.set(label, [...(perEndpoint.get(label) ?? []), m.queries]);
                if (label.startsWith('hierarchy')) expect(m.body.data.total).toBe(c.size.departments);
                if (label === 'me, employee') expect(m.body.data.primary).not.toBeNull();
            }
        }
        // Same number of database operations at 10 and 5,000 employees.
        for (const [label, counts] of perEndpoint) {
            expect(new Set(counts).size, `${label}: ${counts.join(', ')}`).toBe(1);
        }
        // A page of 20 with counts stays a few kilobytes even at 5,000 employees.
        const biggestPage = table.filter((r) => r.endpoint === 'list, admin, page of 20 + counts').map((r) => Number(r.bytes));
        expect(Math.max(...biggestPage)).toBeLessThan(12_000);
    }, 300_000);

    /** ORG 2: one call with any method, counted like `measure`. */
    const measureCall = async (token: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object, status = 200) => {
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        const started = performance.now();
        let res: any;
        try {
            res = await f.send(token, method, path, body);
        } finally {
            mongoose.set('debug', false);
        }
        expect(res.status, `${method} ${path}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(status);
        return { queries, bytes: Buffer.byteLength(JSON.stringify(res.body)), ms: Math.round(performance.now() - started), body: res.body };
    };

    it('ORG 2: management reads and writes stay flat as companies grow', async () => {
        const perEndpoint = new Map<string, number[]>();
        const push = (c: typeof companies[number], label: string, m: { queries: number; bytes: number; ms: number }) => {
            table.push({ phase: 'ORG 2', employees: c.size.employees, departments: c.size.departments, teams: c.size.teams, endpoint: label, queries: m.queries, bytes: m.bytes, ms: m.ms });
            perEndpoint.set(label, [...(perEndpoint.get(label) ?? []), m.queries]);
        };
        for (const c of companies) {
            const busy = (await f.send(c.adminToken, 'get', '/departments?limit=1&sort=sortOrder')).body.data.items[0].id;
            for (const [label, path] of [
                ['stats', '/departments/stats'],
                ['dependencies (impact preview)', `/departments/${busy}/dependencies`],
                ['history, page of 20', `/departments/${busy}/history`],
                ['teams, page of 20', `/departments/${busy}/teams`],
                ['members, page of 20', `/departments/${busy}/members`],
            ] as const) {
                await measureCall(c.adminToken, 'get', path);
                push(c, label, await measureCall(c.adminToken, 'get', path));
            }
            // Writes on a fresh leaf department (no dependencies), each once.
            const created = await measureCall(c.adminToken, 'post', '/departments', { name: `Perf leaf ${c.size.employees}` }, 201);
            push(c, 'create (generated code)', created);
            const id = created.body.data.department.id;
            push(c, 'edit', await measureCall(c.adminToken, 'patch', `/departments/${id}`, { description: 'measured', version: 0 }));
            push(c, 'deactivate', await measureCall(c.adminToken, 'patch', `/departments/${id}/deactivate`, { version: 1 }));
            push(c, 'activate', await measureCall(c.adminToken, 'patch', `/departments/${id}/activate`, { version: 2 }));
            push(c, 'archive', await measureCall(c.adminToken, 'delete', `/departments/${id}`, { version: 3 }));
            push(c, 'restore', await measureCall(c.adminToken, 'post', `/departments/${id}/restore`, { version: 4 }));
        }
        for (const [label, counts] of perEndpoint) {
            expect(new Set(counts).size, `${label}: ${counts.join(', ')}`).toBe(1);
        }
    }, 300_000);

    it('ORG 3: leadership reads stay flat as companies grow (no per-row queries)', async () => {
        const perEndpoint = new Map<string, number[]>();
        for (const c of companies) {
            const busy = (await f.send(c.adminToken, 'get', '/departments?limit=1&sort=sortOrder')).body.data.items[0].id;
            for (const [label, path] of [
                ['list, admin, page of 20 + leadership', '/departments?includeCounts=true&includeLeadership=true'],
                ['list, vacant departments', '/departments?leadership=VACANT'],
                ['hierarchy + leadership', '/departments/hierarchy?includeCounts=true&includeLeadership=true'],
                ['leadership', `/departments/${busy}/leadership`],
                ['eligible members, page of 20', `/departments/${busy}/leadership/eligible-members`],
                ['eligible members, search', `/departments/${busy}/leadership/eligible-members?search=user`],
                ['leadership history', `/departments/${busy}/leadership/history`],
                ['stats with leadership', '/departments/stats'],
            ] as const) {
                await measureCall(c.adminToken, 'get', path);
                const m = await measureCall(c.adminToken, 'get', path);
                table.push({ phase: 'ORG 3', employees: c.size.employees, departments: c.size.departments, teams: c.size.teams, endpoint: label, queries: m.queries, bytes: m.bytes, ms: m.ms });
                perEndpoint.set(label, [...(perEndpoint.get(label) ?? []), m.queries]);
            }
        }
        for (const [label, counts] of perEndpoint) {
            expect(new Set(counts).size, `${label}: ${counts.join(', ')}`).toBe(1);
        }
    }, 300_000);
});
