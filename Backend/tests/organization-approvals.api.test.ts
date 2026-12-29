/**
 * ORG 9A–9H: approval workflows and requests through the real Express app against an isolated
 * in-memory MongoDB replica set (synthetic data only): rollout gates (off / shadow / enforce, default
 * off), versioned workflows (create, edit, history, restore, duplicate, enable, no overlaps), request
 * lifecycle (submit, decide, reject with reason, withdraw), execution exactly once through the existing
 * services with revalidation, separation of duties, and the idempotent scheduler.
 *
 * Written in ORG 9 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 9 approval workflows and requests', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let models: typeof import('../src/modules/organization/approvals/approval.models');
    let ApprovalRequestService: typeof import('../src/modules/organization/approvals/approval-request.service').ApprovalRequestService;
    let ApprovalScheduler: typeof import('../src/modules/organization/approvals/approval.scheduler').ApprovalScheduler;
    let payloadHashOf: typeof import('../src/modules/organization/approvals/approval-request.service').payloadHashOf;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const api = (path: string) => `/organization-approvals${path}`;
    type Actor = 'admin' | 'member' | 'teamLead' | 'outsider';

    const dept = async () => (await f.as('admin', 'post', '/departments', { name: unique('Dept') })).body.data.department as { id: string };
    const workflow = (over: Record<string, unknown> = {}) => ({
        name: unique('Workflow'), requestType: 'SECONDARY_DEPARTMENT', enabled: true, requireForCompanyAdmins: true,
        stages: [{ key: 'review', name: 'Review', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: ids.teamLead }], strategy: 'ANY_ONE' }],
        ...over,
    });
    const createWorkflow = async (over: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', api('/workflows'), { workflow: workflow(over) });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data as { id: string; version: number; revision: number; enabled: boolean };
    };
    const addChange = (departmentId: string, cm = ids.outsider) => ({ kind: 'ADD', companyMemberId: cm, departments: [{ departmentId }] });
    const submit = async (change: object, actor: Actor = 'admin', reason = 'Needed for the project') => {
        const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change });
        expect(p.status, JSON.stringify(p.body)).toBe(200);
        return f.as(actor, 'post', api('/requests'), { operation: { membership: change }, basis: p.body.data.basis, reason });
    };
    const request = async (id: string, actor: Actor = 'admin') => (await f.as(actor, 'get', api(`/requests/${id}`))).body.data as any;
    const memberships = (departmentId: string, cm = ids.outsider) => DepartmentMembership.countDocuments({ departmentId: oid(departmentId), companyMemberId: oid(cm), status: 'ACTIVE' });

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        models = await import('../src/modules/organization/approvals/approval.models');
        ({ ApprovalRequestService, payloadHashOf } = await import('../src/modules/organization/approvals/approval-request.service'));
        ({ ApprovalScheduler } = await import('../src/modules/organization/approvals/approval.scheduler'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        const { MembershipEvent } = await import('../src/modules/organization/memberships/membership-event.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(), MembershipEvent.createIndexes(),
            models.OrgApprovalWorkflow.createIndexes(), models.OrgApprovalWorkflowRevision.createIndexes(), models.OrgApprovalRequest.createIndexes(),
            models.OrgApprovalEvent.createIndexes(), models.OrgApprovalCounter.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests('organization-approvals', a, 'enforce');
        rules.setCompanyRuleModeForTests('organization-delegation', a, null);
        rules.setCompanyRuleModeForTests('organization-permissions', a, null);
        await Promise.all([DepartmentMembership.deleteMany({ companyId: f.companyA._id }), models.OrgApprovalWorkflow.deleteMany({}), models.OrgApprovalWorkflowRevision.deleteMany({}),
            models.OrgApprovalRequest.deleteMany({}), models.OrgApprovalEvent.deleteMany({})]);
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    describe('rollout', () => {
        it('is off by default: 404, access disabled, direct changes unaffected', async () => {
            rules.setCompanyRuleModeForTests('organization-approvals', a, null);
            expect((await f.as('admin', 'get', api('/workflows'))).status).toBe(404);
            expect((await f.as('member', 'get', api('/access'))).body.data).toMatchObject({ enabled: false });
            const d = await dept();
            const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change: addChange(d.id) });
            const res = await f.as('admin', 'post', '/organization-memberships/changes', { change: addChange(d.id), basis: p.body.data.basis, confirm: true });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
        });

        it('shadow never requires approval, never creates requests, never notifies', async () => {
            rules.setCompanyRuleModeForTests('organization-approvals', a, 'enforce');
            await createWorkflow();
            rules.setCompanyRuleModeForTests('organization-approvals', a, 'shadow');
            const d = await dept();
            const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change: addChange(d.id) });
            const res = await f.as('admin', 'post', '/organization-memberships/changes', { change: addChange(d.id), basis: p.body.data.basis, confirm: true });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(await models.OrgApprovalRequest.countDocuments({})).toBe(0);
            // Writes to workflows and requests need enforce.
            expect((await f.as('admin', 'post', api('/workflows'), { workflow: workflow() })).status).toBeGreaterThanOrEqual(400);
        });

        it('enforce refuses a direct change a workflow covers, with APPROVAL_REQUIRED', async () => {
            await createWorkflow();
            const d = await dept();
            const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change: addChange(d.id) });
            const res = await f.as('admin', 'post', '/organization-memberships/changes', { change: addChange(d.id), basis: p.body.data.basis, confirm: true });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('APPROVAL_REQUIRED');
            expect(await memberships(d.id)).toBe(0);
        });

        it('admins act directly when the workflow does not apply to them', async () => {
            await createWorkflow({ requireForCompanyAdmins: false });
            const d = await dept();
            const p = await f.as('admin', 'post', '/organization-memberships/changes/preview', { change: addChange(d.id) });
            const res = await f.as('admin', 'post', '/organization-memberships/changes', { change: addChange(d.id), basis: p.body.data.basis, confirm: true });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
        });
    });

    describe('workflows', () => {
        it('only company admins manage workflows', async () => {
            expect((await f.as('member', 'post', api('/workflows'), { workflow: workflow() })).status).toBe(403);
            expect((await f.as('member', 'get', api('/workflows'))).status).toBe(403);
        });

        it('versions every change and restores an earlier revision disabled', async () => {
            const w = await createWorkflow();
            const edited = await f.as('admin', 'put', api(`/workflows/${w.id}`), { workflow: workflow({ name: 'Renamed' }), version: w.version });
            expect(edited.status, JSON.stringify(edited.body)).toBe(200);
            expect(edited.body.data.revision).toBe(w.revision + 1);
            const stale = await f.as('admin', 'put', api(`/workflows/${w.id}`), { workflow: workflow(), version: w.version });
            expect(stale.status).toBe(409);
            const revisions = await f.as('admin', 'get', api(`/workflows/${w.id}/revisions`));
            expect(revisions.body.data.items.length).toBeGreaterThanOrEqual(2);
            const restored = await f.as('admin', 'post', api(`/workflows/${w.id}/restore`), { revision: 1, version: edited.body.data.version });
            expect(restored.status, JSON.stringify(restored.body)).toBe(200);
            expect(restored.body.data.enabled).toBe(false);
        });

        it('refuses two enabled workflows for the same request type and scope', async () => {
            await createWorkflow();
            const res = await f.as('admin', 'post', api('/workflows'), { workflow: workflow() });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('OVERLAPPING_WORKFLOW');
            // A disabled duplicate is fine.
            const dup = await f.as('admin', 'post', api('/workflows'), { workflow: workflow({ enabled: false }) });
            expect(dup.status).toBe(201);
        });

        it('duplicates as a disabled copy and archives', async () => {
            const w = await createWorkflow();
            const copy = await f.as('admin', 'post', api(`/workflows/${w.id}/duplicate`), {});
            expect(copy.status).toBe(201);
            expect(copy.body.data.enabled).toBe(false);
            const archived = await f.as('admin', 'post', api(`/workflows/${copy.body.data.id}/archive`), { version: copy.body.data.version });
            expect(archived.status, JSON.stringify(archived.body)).toBe(200);
        });

        it('previews resolved approvers without saving anything', async () => {
            const d = await dept();
            const res = await f.as('admin', 'post', api('/workflows/preview'), { workflow: workflow(), units: { departmentIds: [d.id], teamIds: [] } });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.stages[0].approvers.map((x: any) => x.companyMemberId)).toContain(ids.teamLead);
            expect(await models.OrgApprovalWorkflow.countDocuments({})).toBe(0);
        });

        // ORG 10A: team creation is approval-gated now (the team exists only after approval).
        it('lists TEAM_CREATION as supported', async () => {
            const res = await f.as('admin', 'get', api('/request-types'));
            const tc = (res.body.data as any[]).find((x) => x.requestType === 'TEAM_CREATION');
            expect(tc?.supported).toBe(true);
        });
    });

    describe('requests', () => {
        it('submits, is approved by the named approver and is carried out exactly once', async () => {
            await createWorkflow();
            const d = await dept();
            const sub = await submit(addChange(d.id));
            expect(sub.status, JSON.stringify(sub.body)).toBe(201);
            const r = sub.body.data;
            expect(r.status).toBe('PENDING_APPROVAL');
            expect(r.number).toMatch(/^REQ-\d{6}$/);
            expect(await memberships(d.id)).toBe(0);

            // The requester cannot approve their own request.
            const self = await f.as('admin', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: r.version });
            expect(self.status).toBeGreaterThanOrEqual(400);
            // Someone who is not an approver cannot either.
            expect((await f.as('member', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: r.version })).status).toBeGreaterThanOrEqual(400);

            const ok = await f.as('teamLead', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: r.version });
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            const done = await request(r.id);
            expect(done.status).toBe('COMPLETED');
            expect(await memberships(d.id)).toBe(1);

            // Execution never runs twice (retry and recovery are no-ops).
            await ApprovalRequestService.execute(a, r.id).catch(() => undefined);
            await ApprovalScheduler.sweep();
            expect(await memberships(d.id)).toBe(1);
            expect((await f.as('admin', 'post', api(`/requests/${r.id}/retry`), { version: done.version })).status).toBeGreaterThanOrEqual(400);
        });

        it('ORG 12B: a swap covered by a workflow is submitted for approval and carried out on approval', async () => {
            const { TeamMembership } = await import('../src/modules/teams/organization/team-membership.model');
            await createWorkflow({ requestType: 'MEMBER_SWAP' });
            const d = await dept();
            const team = async (cm: string) => {
                const res = await f.as('admin', 'post', '/teams/org', { name: unique('Team'), departmentId: d.id, memberCompanyMemberIds: [cm] });
                expect(res.status, JSON.stringify(res.body)).toBe(201);
                return res.body.data.team as { id: string };
            };
            const t1 = await team(ids.member);
            const t2 = await team(ids.outsider);
            const swap = { kind: 'TEAM_MEMBER', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.member, unitId: t1.id }, b: { companyMemberId: ids.outsider, unitId: t2.id } };
            const p = await f.as('admin', 'post', '/organization-transfers/swaps/preview', { swap });
            expect(p.status, JSON.stringify(p.body)).toBe(200);
            const direct = await f.as('admin', 'post', '/organization-transfers/swaps', { swap, basis: p.body.data.basis, confirm: true, reason: 'test' });
            expect(direct.status).toBeGreaterThanOrEqual(400);
            expect(direct.body.code).toBe('APPROVAL_REQUIRED');
            const position = async (teamId: string, cm: string) => ((await TeamMembership.findOne({ teamId: oid(teamId), companyMemberId: oid(cm), status: 'ACTIVE' }).lean()) as any)?.position ?? null;
            expect(await position(t1.id, ids.member)).toBe('TEAM_MEMBER');

            const sub = await f.as('admin', 'post', api('/requests'), { operation: { swap }, basis: p.body.data.basis, reason: 'Balance the teams' });
            expect(sub.status, JSON.stringify(sub.body)).toBe(201);
            expect(sub.body.data.requestType).toBe('MEMBER_SWAP');
            expect(await position(t1.id, ids.outsider)).toBeNull(); // nothing happens before approval
            const ok = await f.as('teamLead', 'post', api(`/requests/${sub.body.data.id}/decide`), { decision: 'APPROVED', version: sub.body.data.version });
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            expect((await request(sub.body.data.id)).status).toBe('COMPLETED');
            expect(await position(t1.id, ids.outsider)).toBe('TEAM_MEMBER');
            expect(await position(t2.id, ids.member)).toBe('TEAM_MEMBER');
        });

        it('ORG 12B: ORG_REQUEST_SUBMITTED reaches the other Company Admins once (not the requester, not the approvers)', async () => {
            const { NotificationEventBus } = await import('../src/modules/notifications/notification.event-bus');
            const bus = NotificationEventBus.getInstance();
            const published: any[] = [];
            const spy = vi.spyOn(bus, 'publish').mockImplementation(((payload: any) => { published.push(payload); }) as any);
            const previous = process.env.ORG_NOTIFICATIONS_IN_TESTS;
            process.env.ORG_NOTIFICATIONS_IN_TESTS = 'true';
            const { User, Role, CompanyMember } = f.models as any;
            const adminRole: any = await Role.findOne({ name: 'COMPANY_ADMIN' }).lean();
            expect(adminRole).toBeTruthy();
            const second: any = await User.create({ name: 'Second Admin', email: `second-admin-${Date.now()}@access.example`, password: 'Baseline-Only-Passw0rd!', role: adminRole._id, companyId: f.companyA._id });
            const secondMember: any = await CompanyMember.create({ companyId: f.companyA._id, userId: second._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            try {
                await createWorkflow();
                const d = await dept();
                const sub = await submit(addChange(d.id));
                expect(sub.status, JSON.stringify(sub.body)).toBe(201);
                await new Promise((r) => setTimeout(r, 50));
                const submitted = published.filter((x) => x.type === 'ORG_REQUEST_SUBMITTED');
                expect(submitted).toHaveLength(1);
                // Company Admins of this company: the new admin and, while the company-role rule is OFF (legacy
                // default), company B's admin, who is an employee here but holds an admin account (documented
                // in ORG 12 known issues; with company-role enforced only real admins of this company count).
                expect([...submitted[0].recipientIds].sort()).toEqual([String(second._id), f.actors.otherAdmin.userId].sort());
                expect(submitted[0].recipientIds).not.toContain(f.actors.admin.userId); // the requester
                expect(submitted[0].recipientIds).not.toContain(f.actors.teamLead.userId); // the approver (told to decide instead)
                expect(published.some((x) => x.type === 'ORG_APPROVAL_REQUIRED' && x.recipientIds.includes(f.actors.teamLead.userId))).toBe(true);
                expect(submitted[0].eventId).toBe(`approval:${sub.body.data.id}:submitted`);
            } finally {
                spy.mockRestore();
                if (previous === undefined) delete process.env.ORG_NOTIFICATIONS_IN_TESTS; else process.env.ORG_NOTIFICATIONS_IN_TESTS = previous;
                await CompanyMember.deleteOne({ _id: secondMember._id });
                await User.deleteOne({ _id: second._id });
            }
        });

        it('refuses a duplicate open request for the same change', async () => {
            await createWorkflow();
            const d = await dept();
            expect((await submit(addChange(d.id))).status).toBe(201);
            const again = await submit(addChange(d.id));
            expect(again.status).toBe(409);
            expect(again.body.code).toBe('DUPLICATE_REQUEST');
        });

        it('requires a reason to reject; a rejection changes nothing', async () => {
            await createWorkflow();
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            expect((await f.as('teamLead', 'post', api(`/requests/${r.id}/decide`), { decision: 'REJECTED', version: r.version })).status).toBe(400);
            const no = await f.as('teamLead', 'post', api(`/requests/${r.id}/decide`), { decision: 'REJECTED', version: r.version, reason: 'Not this quarter' });
            expect(no.status, JSON.stringify(no.body)).toBe(200);
            expect((await request(r.id)).status).toBe('REJECTED');
            expect(await memberships(d.id)).toBe(0);
        });

        it('revalidates at execution: a change made meanwhile goes to review, nothing is applied twice', async () => {
            await createWorkflow();
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            // The same membership is created directly in the meantime (synthetic: straight to the model).
            await DepartmentMembership.create({ companyId: f.companyA._id, departmentId: oid(d.id), companyMemberId: oid(ids.outsider), organizationalPosition: 'MEMBER', isPrimary: false, assignedBy: oid(f.actors.admin.userId) } as any);
            await f.as('teamLead', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: r.version });
            const after = await request(r.id);
            expect(['NEEDS_REVIEW', 'EXECUTION_FAILED']).toContain(after.status);
            expect(await memberships(d.id)).toBe(1);
        });

        it('requires every approver of an ALL stage, and keeps sequential stages in order', async () => {
            await createWorkflow({
                stages: [
                    { key: 'one', name: 'One', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: ids.teamLead }, { type: 'EXPLICIT_EMPLOYEE', companyMemberId: ids.member }], strategy: 'ALL' },
                    { key: 'two', name: 'Two', approvers: [{ type: 'COMPANY_ADMIN' }], strategy: 'ANY_ONE' },
                ],
                separateApprovers: false,
            });
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            const first = await f.as('teamLead', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: r.version });
            expect(first.status, JSON.stringify(first.body)).toBe(200);
            // ORG 12: PARTIALLY_APPROVED means a whole stage is approved and more remain (state machine in
            // approval-request.service.ts). One of two ALL approvers completes no stage yet.
            const half = await request(r.id);
            expect(half.status).toBe('PENDING_APPROVAL');
            expect(half.stages[0].status).not.toBe('APPROVED');
            const v = half.version;
            await f.as('member', 'post', api(`/requests/${r.id}/decide`), { decision: 'APPROVED', version: v });
            const mid = await request(r.id);
            expect(mid.status).toBe('PARTIALLY_APPROVED');
            expect(mid.stages[0].status).toBe('APPROVED');
            expect(mid.stages[1].status).toBe('PENDING');
            expect(await memberships(d.id)).toBe(0);
        });

        it('the requester withdraws; a stale version is refused', async () => {
            await createWorkflow();
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            expect((await f.as('admin', 'post', api(`/requests/${r.id}/withdraw`), { version: r.version + 3 })).status).toBe(409);
            const w = await f.as('admin', 'post', api(`/requests/${r.id}/withdraw`), { version: r.version, reason: 'Changed plans' });
            expect(w.status, JSON.stringify(w.body)).toBe(200);
            expect((await request(r.id)).status).toBe('CANCELLED');
        });

        it('tabs and counts: the approver sees it in Pending, the requester in My Requests, others nowhere', async () => {
            await createWorkflow();
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            const pending = await f.as('teamLead', 'get', api('/requests?tab=PENDING'));
            expect(pending.body.data.items.map((x: any) => x.id)).toContain(r.id);
            const mine = await f.as('admin', 'get', api('/requests?tab=MINE'));
            expect(mine.body.data.items.map((x: any) => x.id)).toContain(r.id);
            const other = await f.as('outsider', 'get', api('/requests?tab=HISTORY'));
            expect(other.body.data.items.map((x: any) => x.id)).not.toContain(r.id);
            expect([403, 404]).toContain((await f.as('outsider', 'get', api(`/requests/${r.id}`))).status);
            const counts = await f.as('teamLead', 'get', api('/requests/counts'));
            expect(counts.body.data.PENDING).toBe(1);
        });

        it('keeps a timeline of every step', async () => {
            await createWorkflow();
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            await f.as('teamLead', 'post', api(`/requests/${r.id}/comment`), { comment: 'Looks fine' });
            const t = await f.as('admin', 'get', api(`/requests/${r.id}/timeline`));
            const types = (t.body.data as any[]).map((e) => e.type);
            expect(types).toEqual(expect.arrayContaining(['SUBMITTED', 'COMMENTED']));
        });
    });

    describe('scheduler', () => {
        it('a sweep is safe to run concurrently and repeatedly, and never auto-approves', async () => {
            await createWorkflow({ stages: [{ key: 'r', name: 'R', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: ids.teamLead }], strategy: 'ANY_ONE', deadlineHours: 1 }] });
            const d = await dept();
            const r = (await submit(addChange(d.id))).body.data;
            await models.OrgApprovalRequest.updateOne({ _id: oid(r.id) }, { $set: { 'stages.0.dueAt': new Date(Date.now() - 60_000), 'stages.0.startedAt': new Date(Date.now() - 2 * 60 * 60_000) } });
            await Promise.all([ApprovalScheduler.sweep(), ApprovalScheduler.sweep()]);
            await ApprovalScheduler.sweep();
            const after = await request(r.id);
            expect(['PENDING_APPROVAL', 'ESCALATED']).toContain(after.status);
            expect(await memberships(d.id)).toBe(0);
        });
    });

    describe('units', () => {
        it('the duplicate key of a request ignores the preview basis', () => {
            const payload = { kind: 'MEMBERSHIP', change: { kind: 'ADD', companyMemberId: 'x', departments: [{ departmentId: 'y' }] }, basis: { a: 1 } } as any;
            expect(payloadHashOf(a, 'DEPARTMENT_MEMBERSHIP' as any, payload)).toBe(payloadHashOf(a, 'DEPARTMENT_MEMBERSHIP' as any, { ...payload, basis: { a: 2 } }));
            expect(payloadHashOf(a, 'DEPARTMENT_MEMBERSHIP' as any, payload)).not.toBe(payloadHashOf(new Types.ObjectId().toHexString(), 'DEPARTMENT_MEMBERSHIP' as any, payload));
        });
    });
});
