/**
 * ORG 12.1C: the batched chart export (OrganizationChartService.allExportRows) returns exactly the rows
 * of the ORG 12B per-unit implementation (allExportRowsPaged, through children()), for every kind of
 * viewer, on a varied synthetic organization: sub-departments, secondary and suspended memberships, team
 * leads, operators, members without a position record, a team without a department, and people whose
 * names would be spreadsheet formulas. It also checks the query bound and CSV formula protection.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 12.1C chart export: batched equals per-unit', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let chart: typeof import('../src/modules/organization/chart/org-chart.service');
    let ctx: typeof import('../src/modules/access-control/access-context');
    let a = '';
    const people: Array<{ userId: string; cm: string }> = [];
    const userOf: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);

    const counted = async <T>(fn: () => Promise<T>) => {
        let queries = 0;
        const by: Record<string, number> = {};
        mongoose.set('debug', (coll: string, method: string) => { queries++; by[`${coll}.${method}`] = (by[`${coll}.${method}`] ?? 0) + 1; });
        try { return { result: await ctx.runWithAccessContext(fn), queries }; } finally {
            mongoose.set('debug', false);
            if (process.env.ORG_EXPORT_QUERY_DEBUG) console.log('[queries]', queries, JSON.stringify(by));
        }
    };
    const viewerFor = (userId: string) => ctx.runWithAccessContext(() => chart.resolveChartViewer(userId, a));

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        chart = await import('../src/modules/organization/chart/org-chart.service');
        ctx = await import('../src/modules/access-control/access-context');
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentMembership } = await import('../src/modules/organization/department-membership.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        const { Team } = await import('../src/modules/teams/team.model');
        const { TeamMembership } = await import('../src/modules/teams/organization/team-membership.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), OrganizationLock.createIndexes(), Team.createIndexes(), TeamMembership.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        rollout.setOrganizationFoundationForTests('pilot', [a]);

        // 40 synthetic employees (two with formula-like names).
        const { User, Role, CompanyMember } = f.models as any;
        const role: any = await Role.findOne({ name: 'User' }).lean();
        for (let i = 0; i < 40; i++) {
            const name = i === 3 ? '=HYPERLINK("x")' : i === 7 ? '+SUM(A1)' : `Person ${String(i).padStart(2, '0')}`;
            const user: any = await User.create({ name, email: `eq-${i}@access.example`, password: 'x'.repeat(60), role: role._id, companyId: f.companyA._id });
            const cm: any = await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), status: 'ACTIVE' });
            people.push({ userId: String(user._id), cm: String(cm._id) });
        }
        for (const name of ['member', 'teamLead', 'outsider'] as const) {
            const row: any = await CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            userOf[name] = String(row._id);
        }

        const post = async (path: string, body: object, expect = 201) => {
            const res = await f.as('admin', 'post', path, body);
            if (res.status !== expect && !(expect === 201 && res.status === 200)) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
            return res.body.data;
        };
        const change = async (c: object) => {
            const p = await post('/organization-memberships/changes/preview', { change: c }, 200);
            return post('/organization-memberships/changes', { change: c, basis: p.basis, confirm: true, reason: 'eq' });
        };
        const eng = (await post('/departments', { name: 'Eq Engineering' })).department.id;
        const platform = (await post('/departments', { name: 'Eq Platform', parentDepartmentId: eng })).department.id;
        const sales = (await post('/departments', { name: 'Eq Sales' })).department.id;
        for (let i = 0; i < 40; i++) await change({ kind: 'ADD', companyMemberId: people[i].cm, departments: [{ departmentId: i < 20 ? eng : i < 30 ? platform : sales, primary: true }] });
        await change({ kind: 'ADD', companyMemberId: userOf.member, departments: [{ departmentId: eng, primary: true }, { departmentId: sales }] }); // secondary
        await change({ kind: 'ADD', companyMemberId: userOf.teamLead, departments: [{ departmentId: eng, primary: true }] });
        await change({ kind: 'ADD', companyMemberId: userOf.outsider, departments: [{ departmentId: sales, primary: true }] });
        // A department head (scoped viewer).
        await post(`/departments/${eng}/leadership/head`, { companyMemberId: people[0].cm, leadershipVersion: 0, reason: 'eq' });
        // Teams with a lead, operators and members.
        await post('/teams/org', { name: 'Eq Web', departmentId: eng, leadCompanyMemberId: userOf.teamLead, operatorCompanyMemberIds: [people[1].cm], memberCompanyMemberIds: [people[2].cm, people[3].cm, people[4].cm, userOf.member] });
        await post('/teams/org', { name: 'Eq Infra', departmentId: eng, subDepartmentId: platform, leadCompanyMemberId: people[20].cm, memberCompanyMemberIds: [people[21].cm, people[22].cm, people[7].cm] });
        // A legacy member with no position record, and a team without a department.
        const web: any = await Team.findOne({ companyId: f.companyA._id, name: 'Eq Web' }).lean();
        await Team.updateOne({ _id: web._id }, { $addToSet: { memberIds: oid(people[5].userId) } });
        await Team.create({ companyId: f.companyA._id, name: 'Eq Unmapped', leadId: oid(people[35].userId), memberIds: [oid(people[36].userId), oid(people[37].userId)], projectIds: [], createdBy: oid(f.actors.admin.userId) } as any);
        // A suspended membership.
        const row: any = await DepartmentMembership.findOne({ companyMemberId: oid(people[10].cm), status: 'ACTIVE' }).lean();
        await change({ kind: 'SUSPEND', companyMemberId: people[10].cm, membershipId: String(row._id), resolution: { teams: 'KEEP', replacementPrimaryMembershipId: null } });
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    it.each([
        ['Company Admin', () => f.actors.admin.userId],
        ['department head (scoped)', () => people[0].userId],
        ['team lead (scoped)', () => f.actors.teamLead.userId],
    ])('same rows for %s, with and without members, and far fewer queries', async (_label, who) => {
        const v = await viewerFor(who());
        for (const includeMembers of [false, true]) {
            const before = await counted(() => chart.OrganizationChartService.allExportRowsPaged(v, { includeMembers }));
            const after = await counted(() => chart.OrganizationChartService.allExportRows(v, { includeMembers }));
            expect(after.result.rows).toEqual(before.result.rows);
            expect(after.result.truncated).toBe(before.result.truncated);
            console.log(`[ORG 12.1C] ${_label} includeMembers=${includeMembers}: ${before.queries} → ${after.queries} queries, ${after.result.rows.length} rows`);
            if (includeMembers) {
                expect(after.result.rows.length).toBeGreaterThan(0);
                expect(after.queries).toBeLessThan(before.queries);
                expect(after.queries).toBeLessThanOrEqual(30);
            }
        }
    });

    it('an employee without leadership still cannot export', async () => {
        const v = await viewerFor(f.actors.outsider.userId);
        await expect(ctx.runWithAccessContext(() => chart.OrganizationChartService.allExportRows(v, { includeMembers: true }))).rejects.toMatchObject({ statusCode: 403 });
    });

    it('the CSV contains every person once per placement, with formula-like names neutralised', async () => {
        const res = await f.as('admin', 'get', '/organization-chart/export?format=csv&includeMembers=true');
        expect(res.status).toBe(200);
        expect(res.text).toContain(`"'=HYPERLINK(""x"")"`);
        expect(res.text).toContain(`'+SUM(A1)`);
        expect(res.text).not.toMatch(/,=HYPERLINK/);
        // Every seated synthetic person appears (the suspended one is not an active member row).
        for (const [i, p] of people.entries()) {
            if (i === 10 || i === 3 || i === 7) continue;
            expect(res.text, `Person ${i}`).toContain(`Person ${String(i).padStart(2, '0')}`);
            void p;
        }
        // Company isolation: company B's admin is refused.
        const other = await f.as('otherAdmin', 'get', '/organization-chart/export?format=csv&includeMembers=true');
        expect(other.text ?? '').not.toContain('Eq Engineering');
    });
});
