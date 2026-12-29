/**
 * ORG 8B–8F: temporary delegation through the real Express app against an isolated in-memory MongoDB
 * replica set (synthetic data only): rollout gates (off / shadow / enforce), validation (self,
 * cross-company, chains, circular, conflicts, protected authority, escalation), lifecycle with
 * optimistic concurrency, the idempotent scheduler, history and the member views.
 *
 * Written in ORG 8 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { companyBMember } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 8 temporary delegation', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let OrgDelegation: typeof import('../src/modules/organization/delegations/delegation.model').OrgDelegation;
    let OrgDelegationEvent: typeof import('../src/modules/organization/delegations/delegation.model').OrgDelegationEvent;
    let DelegationScheduler: typeof import('../src/modules/organization/delegations/delegation.scheduler').DelegationScheduler;
    let DELEGABLE: string[] = [];
    let PROTECTED: readonly string[] = [];
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const api = (path = '') => `/organization-delegations${path}`;
    const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
    type Actor = 'admin' | 'member' | 'teamLead' | 'outsider';

    const dept = async () => (await f.as('admin', 'post', '/departments', { name: unique('Dept') })).body.data.department as { id: string };
    const seat = (departmentId: string, cm: string, position = 'MEMBER', isPrimary = true) =>
        DepartmentMembership.create({ companyId: f.companyA._id, departmentId: oid(departmentId), companyMemberId: oid(cm), organizationalPosition: position, isPrimary, assignedBy: oid(f.actors.admin.userId) } as any);
    const body = (over: Record<string, unknown> = {}) => ({
        type: 'ACTING_DEPARTMENT_HEAD', sourceCompanyMemberId: ids.member, delegateCompanyMemberId: ids.teamLead,
        permissions: DELEGABLE.slice(0, 3), startAt: inMinutes(5), endAt: inMinutes(3 * 24 * 60), reason: 'Annual leave cover', ...over,
    });
    const preview = (delegation: object, actor: Actor = 'admin') => f.as(actor, 'post', api('/preview'), { delegation });
    const create = (delegation: object, actor: Actor = 'admin', draft = false) => f.as(actor, 'post', api(), { delegation, ...(draft ? { draft: true } : {}) });
    const codes = (res: any) => [res.body?.code, ...((res.body?.data?.issues ?? res.body?.errors?.issues ?? res.body?.issues ?? []) as any[]).map((i: any) => i.code)].filter(Boolean);
    const view = (res: any) => (res.body?.data?.delegation ?? res.body?.data) as { id: string; status: string; version: number };

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ OrgDelegation, OrgDelegationEvent } = await import('../src/modules/organization/delegations/delegation.model'));
        ({ DelegationScheduler } = await import('../src/modules/organization/delegations/delegation.scheduler'));
        ({ DELEGABLE_PERMISSIONS: DELEGABLE } = await import('../src/modules/organization/permissions/org-permission-catalogue'));
        ({ PROTECTED_AUTHORITY: PROTECTED } = await import('../src/modules/organization/delegations/delegation.types'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(),
            OrgDelegation.createIndexes(), OrgDelegationEvent.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider', 'client'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
        const other: any = await companyBMember(f);
        ids.otherCompany = String(other._id);
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests('organization-delegation', a, 'enforce');
        rules.setCompanyRuleModeForTests('organization-approvals', a, null);
        // ORG 12: delegated access is resolved by the organization permission engine, so rule
        // organization-delegation is off whenever organization-permissions is off
        // (OrgPermissionEngine.delegationMode). With no published policy, enforce changes nothing else.
        rules.setCompanyRuleModeForTests('organization-permissions', a, 'enforce');
        await Promise.all([DepartmentMembership.deleteMany({ companyId: f.companyA._id }), OrgDelegation.deleteMany({}), OrgDelegationEvent.deleteMany({})]);
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    describe('rollout', () => {
        it('is 404 while delegation is off (the default), and access says disabled', async () => {
            rules.setCompanyRuleModeForTests('organization-delegation', a, null);
            expect((await f.as('admin', 'get', api())).status).toBe(404);
            expect((await f.as('member', 'get', api('/access'))).body.data).toMatchObject({ enabled: false, canManage: false });
        });

        it('is 404 while organization permissions are off, even with the delegation rule enforced (no rule enables another)', async () => {
            rules.setCompanyRuleModeForTests('organization-permissions', a, null);
            expect((await f.as('admin', 'get', api())).status).toBe(404);
            expect((await f.as('admin', 'get', api('/access'))).body.data).toMatchObject({ enabled: false });
            // and enabling delegation never turned organization policies or approvals on
            expect(rules.getRuleMode('organization-permissions', a)).toBe('off');
            expect(rules.getRuleMode('organization-approvals', a)).toBe('off');
        });

        it('is 404 while the organization foundation is off, whatever the rule says', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await f.as('admin', 'get', api('/dashboard'))).status).toBe(404);
        });

        it('shadow schedules delegations but reports access as observed only (never applied)', async () => {
            rules.setCompanyRuleModeForTests('organization-delegation', a, 'shadow');
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const res = await create(body({ departmentId: d.id }));
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect((await f.as('admin', 'get', api('/access'))).body.data).toMatchObject({ enabled: true, enforced: false });
            const p = await preview(body({ departmentId: d.id, startAt: inMinutes(10 * 24 * 60), endAt: inMinutes(11 * 24 * 60) }));
            expect(p.body.data.impact.basis).not.toBe('ENFORCED');
        });
    });

    describe('validation', () => {
        it('refuses self-delegation', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            const res = await create(body({ departmentId: d.id, delegateCompanyMemberId: ids.member }));
            expect(res.status).toBe(400);
            expect(codes(res)).toContain('SELF_DELEGATION');
        });

        it('refuses a delegate from another company (never reveals it)', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            const res = await create(body({ departmentId: d.id, delegateCompanyMemberId: ids.otherCompany }));
            expect([400, 404]).toContain(res.status);
            expect(codes(res)).toContain('DELEGATE_NOT_FOUND');
        });

        it('never delegates protected administrative authority', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const res = await create(body({ type: 'SELECTED_PERMISSIONS', departmentId: d.id, permissions: [PROTECTED[0]] }));
            expect(res.status).toBe(400);
            expect(codes(res).some((c) => c === 'PROTECTED_AUTHORITY' || c === 'NOT_DELEGABLE')).toBe(true);
        });

        it('refuses to delegate a position the source does not hold (no escalation, no chains)', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            await seat(d.id, ids.outsider);
            expect((await create(body({ departmentId: d.id }))).status).toBe(201);
            // The delegate is only acting head: they cannot lend the headship on.
            const chain = await create(body({ departmentId: d.id, sourceCompanyMemberId: ids.teamLead, delegateCompanyMemberId: ids.outsider }));
            expect(chain.status).toBeGreaterThanOrEqual(400);
            expect(await OrgDelegation.countDocuments({ sourceCompanyMemberId: oid(ids.teamLead) })).toBe(0);
        });

        it('refuses overlapping acting delegations for the same position, and circular ones', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead, 'ASSISTANT_HEAD');
            await seat(d.id, ids.outsider);
            expect((await create(body({ departmentId: d.id }))).status).toBe(201);
            const conflict = await create(body({ departmentId: d.id, delegateCompanyMemberId: ids.outsider }));
            expect(conflict.status).toBe(409);
            expect(codes(conflict)).toContain('DELEGATION_CONFLICT');
            const circular = await create(body({ type: 'ACTING_ASSISTANT_HEAD', departmentId: d.id, sourceCompanyMemberId: ids.teamLead, delegateCompanyMemberId: ids.member }));
            expect(circular.status).toBe(409);
            expect(codes(circular)).toContain('CIRCULAR_DELEGATION');
        });

        it('refuses an end before the start', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            const res = await create(body({ departmentId: d.id, startAt: inMinutes(60), endAt: inMinutes(30) }));
            expect(res.status).toBe(400);
            expect(codes(res).some((c) => c === 'END_BEFORE_START' || c === 'INVALID_DATES')).toBe(true);
        });

        it('refuses unknown fields and company ids in the body (strict validation)', async () => {
            const res = await f.as('admin', 'post', api(), { delegation: { ...body(), companyId: a } });
            expect(res.status).toBe(400);
        });
    });

    describe('authorization', () => {
        it('only company admins list or manage all delegations', async () => {
            expect((await f.as('member', 'get', api())).status).toBe(403);
            expect((await f.as('member', 'get', api('/dashboard'))).status).toBe(403);
        });

        it('an employee may only propose cover for their own responsibilities', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const forOther = await create(body({ departmentId: d.id, sourceCompanyMemberId: ids.member, delegateCompanyMemberId: ids.teamLead }), 'outsider');
            expect(forOther.status).toBe(403);
            const own = await create(body({ departmentId: d.id }), 'member');
            expect(own.status, JSON.stringify(own.body)).toBe(201);
        });
    });

    describe('lifecycle', () => {
        it('schedules, activates once, expires once (idempotent scheduler)', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const created = view(await create(body({ departmentId: d.id, startAt: inMinutes(2), endAt: inMinutes(60) })));
            expect(created.status).toBe('SCHEDULED');

            const at = new Date(Date.now() + 5 * 60_000);
            const [first, second] = await Promise.all([DelegationScheduler.sweep(at), DelegationScheduler.sweep(at)]);
            expect(first.activated + second.activated).toBe(1);
            expect((await DelegationScheduler.sweep(at)).activated).toBe(0);
            expect(((await OrgDelegation.findById(created.id).lean()) as any).status).toBe('ACTIVE');

            const later = new Date(Date.now() + 2 * 60 * 60_000);
            expect((await DelegationScheduler.sweep(later)).expired).toBe(1);
            expect((await DelegationScheduler.sweep(later)).expired).toBe(0);
            expect(((await OrgDelegation.findById(created.id).lean()) as any).status).toBe('EXPIRED');
        });

        it('ORG 12.1: effective access lists the delegated path, so delegated grants never point at a missing path (-1)', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const created = view(await create(body({ departmentId: d.id, startAt: inMinutes(2), endAt: inMinutes(60) })));
            await OrgDelegation.updateOne({ _id: oid(created.id) }, { $set: { startAt: new Date(Date.now() - 60_000) } });
            expect((await DelegationScheduler.sweep(new Date())).activated).toBe(1);

            const res = await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.teamLead.userId}`);
            expect(res.status).toBe(200);
            const paths: any[] = res.body.data.paths;
            const delegatedIndex = paths.findIndex((p) => p.delegation?.id === created.id);
            expect(delegatedIndex).toBeGreaterThanOrEqual(0);
            expect(paths[delegatedIndex]).toMatchObject({ kind: 'DEPARTMENT', position: 'HEAD', department: { id: d.id } });
            expect(paths.filter((p) => !p.delegation).every((p) => p.position !== 'HEAD')).toBe(true); // the delegate holds no head seat of their own
            const indexes = (res.body.data.permissions as any[]).flatMap((row) => [...row.scopes, ...row.trail].map((x: any) => x.pathIndex));
            expect(indexes).toContain(delegatedIndex);
            expect(indexes.filter((i) => i !== null && (i < 0 || i >= paths.length))).toEqual([]);

            // Revoked: the delegated path disappears at once.
            const current: any = await OrgDelegation.findById(created.id).lean();
            expect((await f.as('admin', 'post', api(`/${created.id}/revoke`), { version: current.version, reason: 'Back early' })).status).toBe(200);
            const after = await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.teamLead.userId}`);
            expect((after.body.data.paths as any[]).some((p) => p.delegation)).toBe(false);
        });

        it('ORG 12B: an employee\'s request is approved by an admin, then extended; times keep the company timezone', async () => {
            await mongoose.connection.db!.collection('companies').updateOne({ _id: f.companyA._id as any }, { $set: { timezone: 'America/New_York' } });
            try {
                const access = await f.as('admin', 'get', api('/access'));
                expect(access.body.data.timezone).toBe('America/New_York');
                const d = await dept();
                await seat(d.id, ids.member, 'HEAD');
                await seat(d.id, ids.teamLead);
                const own = await create(body({ departmentId: d.id }), 'member');
                expect(own.status, JSON.stringify(own.body)).toBe(201);
                const requested = view(own);
                expect(requested.status).toBe('PENDING_APPROVAL');
                expect(((await OrgDelegation.findById(requested.id).lean()) as any).timezone).toBe('America/New_York');
                // The employee cannot approve; a Company Admin can.
                expect((await f.as('member', 'post', api(`/${requested.id}/approve`), { version: requested.version })).status).toBe(403);
                const approved = await f.as('admin', 'post', api(`/${requested.id}/approve`), { version: requested.version });
                expect(approved.status, JSON.stringify(approved.body)).toBe(200);
                const after: any = await OrgDelegation.findById(requested.id).lean();
                expect(['SCHEDULED', 'ACTIVE']).toContain(after.status);

                const endAt = new Date(new Date(after.endAt).getTime() + 24 * 60 * 60_000).toISOString();
                const ext = await f.as('admin', 'post', api(`/${requested.id}/extend`), { version: after.version ?? after.__v ?? 0, endAt, reason: 'Leave extended' });
                expect(ext.status, JSON.stringify(ext.body)).toBe(200);
                const extended: any = await OrgDelegation.findById(requested.id).lean();
                expect(new Date(extended.endAt).toISOString()).toBe(endAt);
                expect(extended.timezone).toBe('America/New_York');
                expect(await OrgDelegationEvent.countDocuments({ delegationId: oid(requested.id), action: 'EXTENDED' })).toBe(1);
            } finally {
                await mongoose.connection.db!.collection('companies').updateOne({ _id: f.companyA._id as any }, { $unset: { timezone: 1 } });
            }
        });

        it('ORG 12.1D (D2): a Company Admin in the delegation cannot put it into effect or extend it alone', async () => {
            // A second Company Admin who is also a department head (the fixture admin holds no membership).
            const role: any = await f.models.Role.findOne({ name: 'COMPANY_ADMIN' }).lean();
            const user: any = await f.models.User.create({ name: 'Head Admin', email: `head-admin-${++seq}@access.example`, password: 'Synthetic-Passw0rd!', role: role._id, companyId: f.companyA._id } as any);
            const cm: any = await f.models.CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
            const token = f.tokenFor(user, 'COMPANY_ADMIN', f.companyA);
            const asHeadAdmin = (method: 'post' | 'get', path: string, payload?: object) => f.send(token, method, path, payload);
            try {
                const d = await dept();
                await seat(d.id, String(cm._id), 'HEAD');
                await seat(d.id, ids.teamLead);
                const res = await asHeadAdmin('post', api(), { delegation: body({ departmentId: d.id, sourceCompanyMemberId: String(cm._id) }) });
                expect(res.status, JSON.stringify(res.body)).toBe(201);
                const mine = view(res);
                // No workflow applies, but the admin is the source: it waits for another Company Admin.
                expect(mine.status).toBe('PENDING_APPROVAL');
                const self = await asHeadAdmin('post', api(`/${mine.id}/approve`), { version: mine.version });
                expect(self.status).toBe(403);
                expect(self.body.code).toBe('SELF_APPROVAL');
                const approved = await f.as('admin', 'post', api(`/${mine.id}/approve`), { version: mine.version });
                expect(approved.status, JSON.stringify(approved.body)).toBe(200);
                const after: any = await OrgDelegation.findById(mine.id).lean();
                expect(String(after.approvedBy)).toBe(f.actors.admin.userId);

                const endAt = new Date(new Date(after.endAt).getTime() + 24 * 60 * 60_000).toISOString();
                const selfExtend = await asHeadAdmin('post', api(`/${mine.id}/extend`), { version: after.version, endAt, reason: 'Longer' });
                expect(selfExtend.status).toBe(403);
                expect(selfExtend.body.code).toBe('SELF_APPROVAL');
                expect(new Date(((await OrgDelegation.findById(mine.id).lean()) as any).endAt).toISOString()).toBe(new Date(after.endAt).toISOString());
                const extend = await f.as('admin', 'post', api(`/${mine.id}/extend`), { version: after.version, endAt, reason: 'Longer' });
                expect(extend.status, JSON.stringify(extend.body)).toBe(200);

                // An admin who is not involved still activates directly when no workflow applies.
                await seat(d.id, ids.outsider);
                const other = await create(body({ departmentId: d.id, sourceCompanyMemberId: String(cm._id), startAt: inMinutes(10 * 24 * 60), endAt: inMinutes(11 * 24 * 60), delegateCompanyMemberId: ids.outsider }));
                expect(other.status, JSON.stringify(other.body)).toBe(201);
                expect(view(other).status).toBe('SCHEDULED');
            } finally {
                await f.models.CompanyMember.deleteOne({ _id: cm._id });
                await f.models.User.deleteOne({ _id: user._id });
            }
        });

        it('revokes with a reason and refuses a stale version', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const created = view(await create(body({ departmentId: d.id })));
            const stale = await f.as('admin', 'post', api(`/${created.id}/revoke`), { version: created.version + 5, reason: 'No longer needed' });
            expect(stale.status).toBe(409);
            expect(stale.body.code).toBe('VERSION_CONFLICT');
            const ok = await f.as('admin', 'post', api(`/${created.id}/revoke`), { version: created.version, reason: 'No longer needed' });
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            expect(((await OrgDelegation.findById(created.id).lean()) as any).status).toBe('REVOKED');
            const history = await f.as('admin', 'get', api(`/${created.id}/history`));
            expect(history.body.data.items.length).toBeGreaterThanOrEqual(2);
        });

        it('suspends and resumes (reason required to suspend)', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const created = view(await create(body({ departmentId: d.id })));
            expect((await f.as('admin', 'post', api(`/${created.id}/suspend`), { version: created.version })).status).toBe(400);
            const s = await f.as('admin', 'post', api(`/${created.id}/suspend`), { version: created.version, reason: 'Under review' });
            expect(s.status, JSON.stringify(s.body)).toBe(200);
            const now: any = await OrgDelegation.findById(created.id).lean();
            expect(now.status).toBe('SUSPENDED');
            const r = await f.as('admin', 'post', api(`/${created.id}/resume`), { version: now.version });
            expect(r.status, JSON.stringify(r.body)).toBe(200);
        });

        it('drafts are not scheduled until submitted', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const draft = view(await create(body({ departmentId: d.id }), 'admin', true));
            expect(draft.status).toBe('DRAFT');
            const submitted = await f.as('admin', 'post', api(`/${draft.id}/submit`), { version: draft.version });
            expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
            expect(['SCHEDULED', 'PENDING_APPROVAL']).toContain(((await OrgDelegation.findById(draft.id).lean()) as any).status);
        });
    });

    describe('member views', () => {
        it('My delegations lists both directions for the people involved only', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            await create(body({ departmentId: d.id }));
            const toMe = await f.as('teamLead', 'get', api('/mine?direction=TO_ME'));
            expect(toMe.body.data.items).toHaveLength(1);
            const byMe = await f.as('member', 'get', api('/mine?direction=BY_ME'));
            expect(byMe.body.data.items).toHaveLength(1);
            const outsider = await f.as('outsider', 'get', api('/mine'));
            expect(outsider.body.data.items).toHaveLength(0);
        });

        it('another member cannot open a delegation that does not involve them', async () => {
            const d = await dept();
            await seat(d.id, ids.member, 'HEAD');
            await seat(d.id, ids.teamLead);
            const created = view(await create(body({ departmentId: d.id })));
            expect([403, 404]).toContain((await f.as('outsider', 'get', api(`/${created.id}`))).status);
        });

        it('the delegable catalogue never lists protected authority', async () => {
            const res = await f.as('admin', 'get', api('/delegable-permissions'));
            const keys = (res.body.data.items as any[]).map((x) => x.key);
            for (const p of PROTECTED) expect(keys).not.toContain(p);
        });
    });
});
