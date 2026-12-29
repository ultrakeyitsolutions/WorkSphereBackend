/**
 * ORG 10 (organization chart) and ORG 11 (permission simulator) through the real Express app against
 * an isolated in-memory MongoDB replica set (synthetic data only).
 *
 * Chart: rollout gate, hierarchy generation from real records, multiple memberships, visibility
 * (Company Admin: company; employee: own units only), search privacy (no email or phone), export
 * privacy and permission, cross-company isolation, reading never changes data.
 * Simulator: rollout gate, Company Admin only, simulation isolation (nothing written, cached state
 * unchanged), consistency with the effective-access engine, hypothetical labels, future evaluation
 * labelled as a projection, record-specific checks, comparison, bulk impact with exact totals,
 * cross-company isolation.
 *
 * Written in ORG 11 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { companyBMember } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 10 organization chart and ORG 11 permission simulator', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const chart = (path: string) => `/organization-chart${path}`;
    const sim = (path: string) => `/organization-simulator${path}`;

    const dept = async (name = unique('Dept'), parentDepartmentId?: string) =>
        (await f.as('admin', 'post', '/departments', { name, ...(parentDepartmentId ? { parentDepartmentId } : {}) })).body.data.department as { id: string; name: string };
    const join = async (departmentId: string, cm: string, primary = true) => {
        const change = { kind: 'ADD', companyMemberId: cm, departments: [{ departmentId, primary }] };
        const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change });
        expect(p.status, JSON.stringify(p.body)).toBe(200);
        const res = await f.as('admin', 'post', '/organization-memberships/changes', { change, basis: p.body.data.basis, confirm: true });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
    };
    /** Every collection's document count: a simulation must leave them all unchanged. */
    const snapshot = async () => {
        const names = (await mongoose.connection.db!.listCollections().toArray()).map((c) => c.name).filter((n) => !/audit/i.test(n)).sort();
        const out: Record<string, number> = {};
        for (const n of names) out[n] = await mongoose.connection.db!.collection(n).countDocuments({});
        return out;
    };

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        const { Department } = await import('../src/modules/organization/department.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests('organization-approvals', a, null);
        rules.setCompanyRuleModeForTests('organization-delegation', a, null);
        rules.setCompanyRuleModeForTests('organization-permissions', a, null);
        await DepartmentMembership.deleteMany({ companyId: f.companyA._id });
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    // ── ORG 10 ───────────────────────────────────────────────────────────────

    describe('organization chart', () => {
        it('is off by default (404, access disabled)', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await f.as('admin', 'get', chart('/hierarchy'))).status).toBe(404);
            expect((await f.as('member', 'get', chart('/access'))).body.data).toMatchObject({ enabled: false });
        });

        it('builds the hierarchy from real records, with multiple memberships', async () => {
            const root = await dept();
            const child = await dept(unique('Child'), root.id);
            const other = await dept();
            await join(child.id, ids.member, true);
            await join(other.id, ids.member, false);
            const res = await f.as('admin', 'get', chart('/hierarchy?view=PEOPLE&depth=6'));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const nodes = res.body.data.nodes as any[];
            const childNode = nodes.find((n) => n.unit?.id === child.id);
            expect(childNode?.parentId).toBe(nodes.find((n) => n.unit?.id === root.id)?.id);
            const memberships = await f.as('admin', 'get', chart(`/people/${ids.member}/memberships`));
            expect(memberships.status, JSON.stringify(memberships.body)).toBe(200);
            expect((memberships.body.data.placements as any[]).map((p) => p.unit.id).sort()).toEqual([child.id, other.id].sort());
        });

        it('an employee sees only their own units, never the whole directory', async () => {
            const mine = await dept();
            const hidden = await dept(unique('Hidden'));
            await join(mine.id, ids.member);
            const access = await f.as('member', 'get', chart('/access'));
            expect(access.body.data.scope).toBe('SELF');
            expect(access.body.data.canExport).toBe(false);
            const res = await f.as('member', 'get', chart('/hierarchy?depth=6'));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const unitIds = (res.body.data.nodes as any[]).map((n) => n.unit?.id);
            expect(unitIds).toContain(mine.id);
            expect(unitIds).not.toContain(hidden.id);
            const search = await f.as('member', 'get', chart(`/search?q=${encodeURIComponent(hidden.name)}`));
            expect(JSON.stringify(search.body.data)).not.toContain(hidden.id);
        });

        it('never returns email addresses or phone numbers', async () => {
            const d = await dept();
            await join(d.id, ids.member);
            const bodies = [
                await f.as('admin', 'get', chart('/hierarchy?view=PEOPLE&depth=6')),
                await f.as('admin', 'get', chart('/search?q=a')),
                await f.as('admin', 'get', chart('/export?format=json&includeMembers=true')),
                await f.as('admin', 'get', chart('/export?format=csv&includeMembers=true')),
            ];
            for (const r of bodies) {
                const text = typeof r.text === 'string' ? r.text : JSON.stringify(r.body);
                expect(text).not.toContain(f.actors.member.email);
                expect(text).not.toMatch(/"(email|phone|phoneNumber|password|token)"/);
            }
        });

        it('exports only for admins and leaders; CSV cells cannot start a formula', async () => {
            expect((await f.as('member', 'get', chart('/export?format=csv'))).status).toBe(403);
            const d = await dept(unique("=SUM"));
            await join(d.id, ids.member);
            const res = await f.as('admin', 'get', chart('/export?format=csv&includeMembers=true'));
            expect(res.status).toBe(200);
            expect(res.headers['cache-control'] ?? '').toMatch(/no-store/);
            expect(res.text).not.toMatch(/(^|,)=SUM/m);
        });

        it('ORG 12B: exports every row in chunks (no row limit) and the CSV holds them all', async () => {
            const parent = await dept();
            for (let i = 0; i < 4; i++) await dept(unique('Chunk'), parent.id);
            await join(parent.id, ids.member);
            const whole = await f.as('admin', 'get', chart('/export?format=json&includeMembers=true'));
            expect(whole.status).toBe(200);
            const total = whole.body.data.total as number;
            expect(total).toBe(whole.body.data.rows.length);
            expect(whole.body.data.nextOffset).toBeNull();
            expect(whole.body.data.truncated).toBe(false);
            // Fetch the same export two rows at a time: identical rows, nothing lost or repeated.
            const chunked: unknown[] = [];
            let offset: number | null = 0;
            for (let guard = 0; offset !== null && guard < 1000; guard++) {
                const r = await f.as('admin', 'get', chart(`/export?format=json&includeMembers=true&limit=2&offset=${offset}`));
                expect(r.status).toBe(200);
                expect(r.body.data.total).toBe(total);
                chunked.push(...r.body.data.rows);
                offset = r.body.data.nextOffset;
            }
            expect(chunked).toEqual(whole.body.data.rows);
            const csv = await f.as('admin', 'get', chart('/export?format=csv&includeMembers=true'));
            expect(csv.status).toBe(200);
            expect(csv.text.trim().split(/\r?\n/).length).toBe(total + 2); // title line, column header, rows
            expect(csv.text).toContain(`${total} rows`);
            expect((await f.as('admin', 'get', chart('/export?format=json&limit=0'))).status).toBe(400);
        });

        it('isolates companies: another company\'s admin sees nothing of this company', async () => {
            const d = await dept();
            await join(d.id, ids.member);
            const res = await f.as('otherAdmin', 'get', chart(`/people/${ids.member}/memberships`));
            expect([403, 404]).toContain(res.status);
            const nodes = await f.as('otherAdmin', 'get', chart(`/nodes/dept:${d.id}/children`));
            expect([403, 404]).toContain(nodes.status);
        });

        it('reading the chart never writes anything', async () => {
            const d = await dept();
            await join(d.id, ids.member);
            const before = await snapshot();
            await f.as('admin', 'get', chart('/hierarchy?view=PEOPLE'));
            await f.as('admin', 'get', chart('/statistics'));
            await f.as('admin', 'get', chart('/vacancies'));
            await f.as('member', 'get', chart('/me/reporting-chain'));
            expect(await snapshot()).toEqual(before);
        });
    });

    // ── ORG 11 ───────────────────────────────────────────────────────────────

    describe('permission simulator', () => {
        const simulate = (body: object, actor: 'admin' | 'member' | 'otherAdmin' = 'admin') => f.as(actor, 'post', sim('/simulate'), body);

        it('is off with the foundation (404) and restricted to Company Admins (403)', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await simulate({ companyMemberId: ids.member, mode: 'ENFORCED' })).status).toBe(404);
            rollout.setOrganizationFoundationForTests('pilot', [a]);
            expect((await simulate({ companyMemberId: ids.member, mode: 'ENFORCED' }, 'member')).status).toBe(403);
            expect((await f.as('member', 'get', sim('/access'))).body.data).toMatchObject({ canSimulate: false });
            expect((await f.as('admin', 'get', sim('/access'))).body.data).toMatchObject({ enabled: true, canSimulate: true });
        });

        it('lists the scenario catalogue', async () => {
            const res = await f.as('admin', 'get', sim('/scenarios'));
            expect(res.status).toBe(200);
            expect(res.body.data.items).toHaveLength(23);
        });

        it('current effective access matches the effective-access engine (simulation and engine consistency)', async () => {
            rules.setCompanyRuleModeForTests('organization-permissions', a, 'enforce');
            const d = await dept();
            await join(d.id, ids.member);
            const res = await simulate({ companyMemberId: ids.member, mode: 'ENFORCED' });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data).toMatchObject({ simulationOnly: true, hypothetical: false, notice: 'Simulation only. No permissions have been changed.' });
            const rows = res.body.data.rows as any[];
            for (const r of rows) {
                expect(r.difference).toBe('UNCHANGED');
                expect(r.simulated).toEqual(r.current);
            }
            const effective = await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.member.userId}`);
            expect(effective.status, JSON.stringify(effective.body)).toBe(200);
            const byKey = new Map((effective.body.data.permissions as any[]).map((p) => [p.permission, p]));
            let compared = 0;
            for (const r of rows) {
                const e = byKey.get(r.permission);
                if (!e) continue;
                compared++;
                // Module Access gates the simulator's answer as it gates every request; effective() is the policy answer.
                if (!(r.conflicts as string[]).some((c) => /Module Access/.test(c))) expect(r.current.allowed, r.permission).toBe(e.final);
                expect(r.current.organization, r.permission).toBe(e.organization);
                expect(r.appliedNow, r.permission).toBe(e.appliedNow);
            }
            expect(compared).toBeGreaterThan(0);
        });

        it('a hypothetical scenario changes nothing (simulation isolation)', async () => {
            const d = await dept();
            const target = await dept();
            await join(d.id, ids.member);
            const before = await snapshot();
            const res = await simulate({
                companyMemberId: ids.member, mode: 'HYPOTHETICAL',
                changes: [
                    { kind: 'CHANGE_POSITION', unit: { kind: 'DEPARTMENT', id: d.id }, position: 'HEAD' },
                    { kind: 'DEPARTMENT_TRANSFER', fromDepartmentId: d.id, toDepartmentId: target.id, position: 'HEAD' },
                    { kind: 'INDIVIDUAL', grant: [], revoke: [], clear: [] },
                ],
            });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.hypothetical).toBe(true);
            expect(await snapshot()).toEqual(before);
            expect(await DepartmentMembership.countDocuments({ companyMemberId: oid(ids.member), departmentId: oid(target.id) })).toBe(0);
        });

        it('a future evaluation date is labelled as a projection', async () => {
            const res = await simulate({ companyMemberId: ids.member, mode: 'ENFORCED', at: new Date(Date.now() + 7 * 86_400_000).toISOString() });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.projection?.note).toMatch(/known today/);
        });

        it('record-specific permissions need a record, and a record is decided by the record engines', async () => {
            const general = await simulate({ companyMemberId: ids.member, mode: 'ENFORCED' });
            expect((general.body.data.rows as any[]).some((r) => r.needsRecord)).toBe(true);
            const projectId = await f.createProject();
            const res = await simulate({ companyMemberId: ids.member, mode: 'ENFORCED', resource: { projectId } });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.record?.kind).toBe('PROJECT');
            expect((res.body.data.record.actions as any[]).map((x) => x.action)).toEqual(['PROJECT_EDIT', 'PROJECT_MANAGE', 'PROJECT_DELETE', 'TASK_CREATE']);
        });

        it('a confidential project is not disclosed through the simulator to another company', async () => {
            const other = await f.createProject({ confidential: true, company: f.companyB });
            const res = await simulate({ companyMemberId: ids.member, mode: 'ENFORCED', resource: { projectId: other } });
            expect([400, 404]).toContain(res.status);
            expect(JSON.stringify(res.body)).not.toMatch(/confidential/i);
        });

        it('validates every referenced id against this company (cross-company isolation)', async () => {
            const foreign: any = await companyBMember(f);
            expect((await simulate({ companyMemberId: String(foreign._id), mode: 'ENFORCED' })).status).toBe(404);
            expect((await simulate({ companyMemberId: ids.member, mode: 'HYPOTHETICAL', changes: [{ kind: 'ADD_MEMBERSHIP', departmentId: new Types.ObjectId().toString(), primary: false }] })).status).toBe(404);
            expect((await simulate({ companyMemberId: ids.member, mode: 'ENFORCED' }, 'otherAdmin')).status).not.toBe(200);
        });

        it('proposed policy mode accepts policy changes only, and refuses non-integrated individual permissions', async () => {
            const d = await dept();
            const res = await simulate({ companyMemberId: ids.member, mode: 'PROPOSED_POLICY', changes: [{ kind: 'JOIN_TEAM', teamId: f.teamId, position: 'MEMBER' }, { kind: 'POLICY', target: { targetType: 'DEPARTMENT', targetId: d.id }, useDraft: true }] });
            expect(res.status).toBe(400);
            expect(res.body.code ?? res.body.errors?.code).toBe('MODE_CHANGE_NOT_ALLOWED');
            const bad = await simulate({ companyMemberId: ids.member, mode: 'HYPOTHETICAL', changes: [{ kind: 'INDIVIDUAL', grant: ['MANAGE_BILLING'], revoke: [], clear: [] }] });
            expect(bad.status).toBe(400);
        });

        it('compares two employees with current access only', async () => {
            const res = await f.as('admin', 'post', sim('/compare'), { companyMemberIds: [ids.member, ids.outsider] });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.simulationOnly).toBe(true);
            expect(res.body.data.differences).toBe((res.body.data.rows as any[]).filter((r) => r.difference !== 'UNCHANGED').length);
        });

        it('bulk impact reports exact totals across all pages and writes nothing', async () => {
            const d = await dept();
            for (const name of ['member', 'teamLead', 'outsider'] as const) await join(d.id, ids[name]);
            const before = await snapshot();
            const body = { population: { departmentId: d.id }, change: { kind: 'POLICY', target: { targetType: 'DEPARTMENT', targetId: d.id }, rules: [{ permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'DEPARTMENT' }] }, limit: 1 };
            const first = await f.as('admin', 'post', sim('/impact'), body);
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            const r = first.body.data;
            expect(r.items.length).toBeLessThanOrEqual(1);
            expect(r.pagination.total).toBe(r.totals.reached);
            expect(r.totals.reached).toBe(3);
            const pages = await Promise.all(Array.from({ length: r.pagination.totalPages }, (_, i) => f.as('admin', 'post', sim('/impact'), { ...body, page: i + 1 })));
            const everyone = pages.flatMap((p) => p.body.data.items as any[]);
            expect(new Set(everyone.map((x) => x.companyMemberId)).size).toBe(3);
            expect(JSON.stringify(everyone)).not.toMatch(/"(email|phone|userId)"/);
            expect(await snapshot()).toEqual(before);
        });

        it('bulk impact refuses a population from another company', async () => {
            const res = await f.as('otherAdmin', 'post', sim('/impact'), { population: { departmentId: new Types.ObjectId().toString() }, change: { kind: 'REMOVE_MEMBERSHIP', departmentId: new Types.ObjectId().toString() } });
            expect(res.status).not.toBe(200);
        });
    });
});
