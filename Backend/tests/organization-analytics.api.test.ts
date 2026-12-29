/**
 * ORG 12C/12D: organization analytics, health and recent activity through the real Express app,
 * against an isolated in-memory MongoDB replica set (synthetic data only).
 *
 * Covers: rollout gate (404), Company Admin only (403), strict query validation, distinct employee
 * counts with multiple memberships, filters (department with or without sub-departments, foreign
 * ids refused), trends labelled with when their history starts, health classification with exact
 * counts and resolution links, reading never changes data, cache invalidation on organization
 * changes, cross-company isolation, no emails in responses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { asCompanyBAdmin } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 12 organization analytics and health', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let cache: typeof import('../src/modules/organization/analytics/org-analytics.cache');
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let Department: typeof import('../src/modules/organization/department.model').Department;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const an = (path: string) => `/organization-analytics${path}`;

    const dept = async (name = unique('Dept'), parentDepartmentId?: string) => {
        const res = await f.as('admin', 'post', '/departments', { name, ...(parentDepartmentId ? { parentDepartmentId } : {}) });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department as { id: string; name: string };
    };
    const join = async (departmentId: string, cm: string, primary = true) => {
        const change = { kind: 'ADD', companyMemberId: cm, departments: [{ departmentId, primary }] };
        const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change });
        expect(p.status, JSON.stringify(p.body)).toBe(200);
        const res = await f.as('admin', 'post', '/organization-memberships/changes', { change, basis: p.body.data.basis, confirm: true });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
    };
    const snapshot = async () => {
        const names = (await mongoose.connection.db!.listCollections().toArray()).map((c) => c.name).filter((n) => !/audit/i.test(n)).sort();
        const out: Record<string, number> = {};
        for (const n of names) out[n] = await mongoose.connection.db!.collection(n).countDocuments({});
        return out;
    };
    const overview = async (query = '') => {
        const res = await f.as('admin', 'get', an(`/overview?fresh=1${query}`));
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const health = async (query = '') => {
        const res = await f.as('admin', 'get', an(`/health?fresh=1${query.includes('limit=') ? '' : '&limit=100'}${query}`));
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const typeOf = (report: any, type: string) => report.types.find((t: any) => t.type === type);

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        cache = await import('../src/modules/organization/analytics/org-analytics.cache');
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ Department } = await import('../src/modules/organization/department.model'));
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a, String(f.companyB._id)]);
        cache.clearOrganizationAnalyticsCache();
        await DepartmentMembership.deleteMany({ companyId: f.companyA._id });
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    describe('access', () => {
        it('is off by default (404 on every endpoint; access says disabled)', async () => {
            rollout.setOrganizationFoundationForTests('off');
            for (const p of ['/overview', '/health', '/activity']) expect((await f.as('admin', 'get', an(p))).status).toBe(404);
            expect((await f.as('admin', 'get', an('/access'))).body.data).toEqual({ enabled: false, canView: false });
        });

        it('is for Company Admins only (403 for employees, managers and team leads)', async () => {
            for (const who of ['member', 'teamLead', 'roleManager', 'outsider'] as const) {
                for (const p of ['/overview', '/health', '/activity']) expect((await f.as(who, 'get', an(p))).status, `${who} ${p}`).toBe(403);
                expect((await f.as(who, 'get', an('/access'))).body.data).toEqual({ enabled: true, canView: false });
            }
            expect((await f.as('admin', 'get', an('/access'))).body.data).toEqual({ enabled: true, canView: true });
        });

        it('refuses unknown or invalid query parameters (400)', async () => {
            expect((await f.as('admin', 'get', an('/overview?bogus=1'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/overview?departmentId=nope'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/overview?from=2026-02-01&to=2026-01-01'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/overview?from=2020-01-01&to=2026-01-01'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/health?severity=MILD'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/activity?kinds=STRUCTURE,NOPE'))).status).toBe(400);
            expect((await f.as('admin', 'get', an('/activity?limit=500'))).status).toBe(400);
        });
    });

    describe('overview', () => {
        it('ORG 12.1D (D1): reports whether delegated access is applied, naming the dependency', async () => {
            const rules = await import('../src/modules/access-control/access-rules');
            const set = (perm: 'off' | 'shadow' | 'enforce' | null, del: 'off' | 'shadow' | 'enforce' | null) => {
                rules.setCompanyRuleModeForTests('organization-permissions', a, perm);
                rules.setCompanyRuleModeForTests('organization-delegation', a, del);
            };
            try {
                set('off', 'enforce');
                expect((await overview()).rollout).toEqual({ organizationPermissions: 'off', delegation: 'off', delegationApplied: false });
                set('shadow', 'enforce');
                expect((await overview()).rollout).toEqual({ organizationPermissions: 'shadow', delegation: 'enforce', delegationApplied: false });
                set('enforce', 'shadow');
                expect((await overview()).rollout).toEqual({ organizationPermissions: 'enforce', delegation: 'shadow', delegationApplied: false });
                set('enforce', 'enforce');
                // Served from the cache for the figures, but the rollout state is always current.
                const cached = await f.as('admin', 'get', an('/overview'));
                expect(cached.body.data.rollout).toEqual({ organizationPermissions: 'enforce', delegation: 'enforce', delegationApplied: true });
            } finally { set(null, null); }
        });

        it('counts each employee once however many memberships they hold', async () => {
            const parent = await dept();
            const child = await dept(unique('Child'), parent.id);
            await join(parent.id, ids.member, true);
            await join(child.id, ids.member, false);
            await join(child.id, ids.outsider, true);

            const data = await overview();
            expect(data.summary.memberships.department.active).toBe(3);
            expect(data.summary.memberships.department.primary).toBe(2);
            expect(data.summary.memberships.department.secondary).toBe(1);
            expect(data.summary.employees.inDepartments).toBe(2);
            const perEmployee = Object.fromEntries(data.distributions.membershipsPerEmployee.map((b: any) => [b.departments, b.employees]));
            expect(perEmployee['1']).toBe(1);
            expect(perEmployee['2']).toBe(1);
            expect(perEmployee['0']).toBe(data.summary.employees.active - 2);
            const parentRow = data.distributions.departments.find((d: any) => d.id === parent.id);
            const childRow = data.distributions.departments.find((d: any) => d.id === child.id);
            expect(parentRow.employees).toBe(1);
            expect(childRow.employees).toBe(2);
            // The rollup counts the member once although they belong to both departments.
            expect(parentRow.employeesIncludingSubdepartments).toBe(2);
            expect(childRow.employeesIncludingSubdepartments).toBeNull();
            expect(data.definitions).toBeTruthy();
        });

        it('filters by department, with or without sub-departments', async () => {
            const parent = await dept();
            const child = await dept(unique('Child'), parent.id);
            await join(parent.id, ids.member, true);
            await join(child.id, ids.outsider, true);

            const withSubs = await overview(`&departmentId=${parent.id}`);
            expect(withSubs.summary.employees.inScope).toBe(2);
            expect(withSubs.distributions.departments.map((d: any) => d.id).sort()).toEqual([parent.id, child.id].sort());
            const only = await overview(`&departmentId=${parent.id}&includeSubdepartments=false`);
            expect(only.summary.employees.inScope).toBe(1);
            expect(only.distributions.departments.map((d: any) => d.id)).toEqual([parent.id]);
        });

        it('refuses a department or team of another company (404, nothing revealed)', async () => {
            const foreign = await Department.create({ companyId: f.companyB._id, name: unique('B dept'), normalizedName: unique('b dept'), status: 'ACTIVE', createdBy: oid(f.actors.otherAdmin.userId) } as any);
            const res = await f.as('admin', 'get', an(`/overview?departmentId=${foreign._id}`));
            expect(res.status).toBe(404);
            expect(JSON.stringify(res.body)).not.toContain('B dept');
            expect((await f.as('admin', 'get', an(`/overview?teamId=${new Types.ObjectId()}`))).status).toBe(404);
        });

        it('labels trends with when their history starts and never invents earlier data', async () => {
            const d = await dept();
            await join(d.id, ids.member, true);
            const data = await overview();
            expect(data.trends.membership.availableSince).toBeTruthy();
            const joined = data.trends.membership.points.reduce((s: number, p: any) => s + p.joined, 0);
            expect(joined).toBeGreaterThanOrEqual(1);
            for (const p of data.trends.membership.points) expect(p.bucket >= data.trends.membership.availableSince.slice(0, 10) || p.joined + p.left + p.changed > 0).toBe(true);
            // No transfer has ever happened in this company: no history, no points.
            expect(data.trends.transfers.availableSince).toBeNull();
            expect(data.trends.transfers.points.every((p: any) => p.transfers === 0 && p.swaps === 0)).toBe(true);
        });

        it('is company-scoped: company B sees none of company A', async () => {
            const d = await dept(unique('A only'));
            await join(d.id, ids.member, true);
            const res = await asCompanyBAdmin(f, 'get', an('/overview?fresh=1'));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.distributions.departments.find((x: any) => x.id === d.id)).toBeUndefined();
            expect(JSON.stringify(res.body)).not.toContain('A only');
            const h = await asCompanyBAdmin(f, 'get', an('/health?fresh=1'));
            expect(h.status).toBe(200);
            expect(JSON.stringify(h.body)).not.toContain(d.id);
        });
    });

    describe('health', () => {
        it('classifies issues with exact counts, explanations and management links', async () => {
            const d = await dept(unique('Headless'));
            const report = await health();
            expect(report.readOnly).toBe(true);
            const headless = typeOf(report, 'DEPARTMENT_WITHOUT_HEAD');
            expect(headless.severity).toBe('WARNING');
            const item = report.items.find((i: any) => i.type === 'DEPARTMENT_WITHOUT_HEAD' && i.unit.id === d.id);
            expect(item).toMatchObject({ severity: 'WARNING', link: { screen: 'DEPARTMENT', id: d.id, focus: `dept:${d.id}` } });
            expect(item.resolution).toMatch(/Leadership/);
            const expected = await Department.countDocuments({ companyId: f.companyA._id, status: 'ACTIVE' });
            expect(headless.count).toBe(expected); // no department of this company has a head yet
            expect(headless.sampleLimited).toBe(false);
            const totals = report.types.reduce((s: number, t: any) => s + t.count, 0);
            expect(report.totals.all).toBe(totals);
        });

        it('does not report several memberships of one person as a conflict, but reports a missing primary', async () => {
            const d1 = await dept();
            const d2 = await dept();
            await join(d1.id, ids.member, true);
            await join(d2.id, ids.member, false);
            let report = await health();
            expect(report.items.some((i: any) => i.type === 'EMPLOYEE_WITHOUT_PRIMARY' && i.unit.id === ids.member)).toBe(false);
            expect(report.items.some((i: any) => i.type === 'DUPLICATE_ACTIVE_PRIMARY')).toBe(false);

            await DepartmentMembership.updateMany({ companyId: f.companyA._id, companyMemberId: oid(ids.member) }, { $set: { isPrimary: false } });
            report = await health();
            const issue = report.items.find((i: any) => i.type === 'EMPLOYEE_WITHOUT_PRIMARY' && i.unit.id === ids.member);
            expect(issue).toMatchObject({ severity: 'WARNING', link: { screen: 'MEMBER_ORGANIZATION', id: ids.member } });
        });

        it('finds a parent loop (CRITICAL) without changing it', async () => {
            const x = await dept(unique('Loop X'));
            const y = await dept(unique('Loop Y'), x.id);
            await Department.updateOne({ _id: oid(x.id) }, { $set: { parentDepartmentId: oid(y.id) } });
            try {
                const report = await health();
                const loop = typeOf(report, 'CIRCULAR_HIERARCHY');
                expect(loop).toMatchObject({ severity: 'CRITICAL', count: 1 });
                const item = report.items.find((i: any) => i.type === 'CIRCULAR_HIERARCHY');
                expect([x.id, y.id]).toContain(item.unit.id);
                expect((await Department.findById(x.id).lean() as any).parentDepartmentId.toString()).toBe(y.id);
            } finally {
                await Department.updateOne({ _id: oid(x.id) }, { $set: { parentDepartmentId: null } });
            }
        });

        it('filters by severity and type, and pages', async () => {
            await dept();
            await dept();
            const only = await health('&severity=WARNING&type=DEPARTMENT_WITHOUT_HEAD&limit=1');
            const res = await f.as('admin', 'get', an('/health?fresh=1&type=DEPARTMENT_WITHOUT_HEAD&limit=1&page=2'));
            expect(res.status).toBe(200);
            expect(only.items).toHaveLength(1);
            expect(only.items.every((i: any) => i.type === 'DEPARTMENT_WITHOUT_HEAD')).toBe(true);
            expect(res.body.data.items[0].unit.id).not.toBe(only.items[0].unit.id);
        });
    });

    describe('activity', () => {
        it('lists recent organization changes from the existing histories, without emails', async () => {
            const d = await dept(unique('Recent'));
            await join(d.id, ids.member, true);
            const res = await f.as('admin', 'get', an('/activity?limit=10'));
            expect(res.status).toBe(200);
            const items = res.body.data.items;
            expect(items.some((i: any) => i.kind === 'STRUCTURE' && i.action === 'CREATED' && i.unit.id === d.id)).toBe(true);
            expect(items.some((i: any) => i.kind === 'MEMBERSHIP' && i.unit.id === d.id)).toBe(true);
            for (let i = 1; i < items.length; i++) expect(items[i - 1].at >= items[i].at).toBe(true);
            expect(JSON.stringify(res.body)).not.toMatch(/@/);

            const only = await f.as('admin', 'get', an('/activity?limit=10&kinds=membership'));
            expect(only.body.data.items.every((i: any) => i.kind === 'MEMBERSHIP')).toBe(true);
        });
    });

    describe('read only and caching', () => {
        it('reading overview, health and activity changes no data', async () => {
            const d = await dept();
            await join(d.id, ids.member, true);
            const before = await snapshot();
            await overview();
            await health();
            await f.as('admin', 'get', an('/activity'));
            await f.as('admin', 'get', an('/overview?departmentId=' + d.id));
            expect(await snapshot()).toEqual(before);
        });

        it('serves from the cache until an organization change, then recomputes', async () => {
            const first = await f.as('admin', 'get', an('/overview'));
            const hitsBefore = cache.analyticsCacheStats.hits;
            const second = await f.as('admin', 'get', an('/overview'));
            expect(cache.analyticsCacheStats.hits).toBe(hitsBefore + 1);
            expect(second.body.data.generatedAt).toBe(first.body.data.generatedAt);

            await dept(); // emits the department notice, which drops the company's cached figures
            const third = await f.as('admin', 'get', an('/overview'));
            expect(third.body.data.summary.departments.total).toBe(first.body.data.summary.departments.total + 1);
        });
    });
});
