/**
 * ORG 7A–7J: multiple department memberships, membership management, transfer basis versioning
 * and effective access by context, through the real Express app against an isolated in-memory
 * MongoDB replica set (synthetic data only).
 *
 * Written in ORG 7 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 7 multiple department memberships', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let Department: typeof import('../src/modules/organization/department.model').Department;
    let MembershipEvent: typeof import('../src/modules/organization/memberships/membership-event.model').MembershipEvent;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const api = (path: string) => `/organization-memberships${path}`;
    type Actor = 'admin' | 'member' | 'teamLead';

    const dept = async (body: Record<string, unknown> = {}) => (await f.as('admin', 'post', '/departments', { name: unique('Dept'), ...body })).body.data.department as { id: string; version: number };
    const team = async (departmentId: string, people: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', '/teams/org', { name: unique('Team'), departmentId, ...people });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.team as { id: string; version: number };
    };
    const seed = async (departmentId: string, cm: string, over: Record<string, unknown> = {}) =>
        DepartmentMembership.create({ companyId: f.companyA._id, departmentId: oid(departmentId), companyMemberId: oid(cm), organizationalPosition: 'MEMBER', isPrimary: false, assignedBy: oid(f.actors.admin.userId), ...over } as any);
    const preview = (change: object, actor: Actor = 'admin') => f.as(actor, 'post', api('/changes/preview'), { change });
    const change = async (body: object, actor: Actor = 'admin') => {
        const p = await preview(body, actor);
        if (p.status !== 200) return p;
        return f.as(actor, 'post', api('/changes'), { change: body, basis: p.body.data.basis, confirm: true, reason: 'test' });
    };
    const rowsOf = async (cm: string) => (await DepartmentMembership.find({ companyMemberId: oid(cm) }).lean()) as any[];
    const active = async (cm: string) => (await rowsOf(cm)).filter((m) => m.status === 'ACTIVE');
    const codes = (body: any) => (body.data?.issues ?? []).map((i: any) => i.code);

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ Department } = await import('../src/modules/organization/department.model'));
        ({ MembershipEvent } = await import('../src/modules/organization/memberships/membership-event.model'));
        const { Team } = await import('../src/modules/teams/team.model');
        const { TeamMembership } = await import('../src/modules/teams/organization/team-membership.model');
        const { TeamHistory } = await import('../src/modules/teams/organization/team-history.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        const { OrgTransfer } = await import('../src/modules/organization/transfers/org-transfer.model');
        const models = await import('../src/modules/organization/permissions/org-permission.models');
        await Promise.all([Team.createIndexes(), TeamMembership.createIndexes(), TeamHistory.createIndexes(), Department.createIndexes(), DepartmentMembership.createIndexes(),
            DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(), OrgTransfer.createIndexes(), MembershipEvent.createIndexes(),
            models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider', 'client', 'invitedManager', 'workspaceManager'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests('organization-permissions', a, null);
        await DepartmentMembership.deleteMany({ companyId: f.companyA._id });
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    describe('gates', () => {
        it('is 404 while the organization foundation is off, and access says disabled', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await preview({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: new Types.ObjectId().toHexString() }] })).status).toBe(404);
            const access = await f.as('member', 'get', api('/access'));
            expect(access.body.data).toMatchObject({ enabled: false, canManage: false });
        });

        it('only company admins manage memberships (403 for members and team leads)', async () => {
            const d = await dept();
            for (const actor of ['member', 'teamLead'] as const) {
                expect((await preview({ kind: 'ADD', companyMemberId: ids.outsider, departments: [{ departmentId: d.id }] }, actor)).status).toBe(403);
                expect((await f.as(actor, 'get', api(`/members/${ids.outsider}`))).status).toBe(403);
                expect((await f.as(actor, 'get', api(`/departments/${d.id}/members`))).status).toBe(403);
            }
            expect((await f.as('admin', 'get', api('/access'))).body.data).toMatchObject({ enabled: true, canManage: true });
            expect((await f.as('member', 'get', api('/access'))).body.data.canManage).toBe(false);
        });

        it('refuses unknown fields and a missing confirmation', async () => {
            const d = await dept();
            const body = { kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] };
            expect((await f.as('admin', 'post', api('/changes/preview'), { change: { ...body, companyId: a } })).status).toBe(400);
            const p = await preview(body);
            expect((await f.as('admin', 'post', api('/changes'), { change: body, basis: p.body.data.basis })).status).toBe(400);
        });

        it('never lets a client be added', async () => {
            const d = await dept();
            const p = await preview({ kind: 'ADD', companyMemberId: ids.client, departments: [{ departmentId: d.id }] });
            expect(p.body.data.canExecute).toBe(false);
            expect(codes(p.body)).toContain('MEMBER_NOT_ELIGIBLE');
        });
    });

    describe('adding departments (7C/7D)', () => {
        it('adds a primary and secondaries; one person has at most one primary', async () => {
            const [d1, d2, d3] = [await dept(), await dept(), await dept()];
            const res = await change({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d1.id, primary: true }, { departmentId: d2.id }] });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const rows = await active(ids.member);
            expect(rows).toHaveLength(2);
            expect(rows.filter((r) => r.isPrimary).map((r) => String(r.departmentId))).toEqual([d1.id]);
            const again = await preview({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d3.id, primary: true }] });
            expect(codes(again.body)).toContain('HAS_PRIMARY');
            const two = await preview({ kind: 'ADD', companyMemberId: ids.outsider, departments: [{ departmentId: d1.id, primary: true }, { departmentId: d2.id, primary: true }] });
            expect(codes(two.body)).toContain('ONE_PRIMARY');
        });

        it('refuses a duplicate membership and a department that is not active', async () => {
            const d = await dept();
            await seed(d.id, ids.member);
            const p = await preview({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] });
            expect(codes(p.body)).toContain('DUPLICATE_MEMBERSHIP');
            const inactive = await dept();
            await Department.updateOne({ _id: oid(inactive.id) }, { $set: { status: 'INACTIVE' } });
            expect(codes((await preview({ kind: 'ADD', companyMemberId: ids.outsider, departments: [{ departmentId: inactive.id }] })).body)).toContain('DEPARTMENT_NOT_ACTIVE');
        });

        it('says when the person ends up with no primary department', async () => {
            const d = await dept();
            expect(codes((await preview({ kind: 'ADD', companyMemberId: ids.outsider, departments: [{ departmentId: d.id }] })).body)).toContain('NO_PRIMARY');
        });

        it('applies a stale preview as 409 STALE_PREVIEW (membershipVersion moved)', async () => {
            const d = await dept();
            const body = { kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] };
            const p = await preview(body);
            expect(p.body.data.basis.departments[d.id]).toBeTypeOf('number');
            expect((await change({ kind: 'ADD', companyMemberId: ids.outsider, departments: [{ departmentId: d.id }] })).status).toBe(201);
            const stale = await f.as('admin', 'post', api('/changes'), { change: body, basis: p.body.data.basis, confirm: true });
            expect(stale.status).toBe(409);
            expect(stale.body.code ?? stale.body.errors?.code).toBe('STALE_PREVIEW');
        });
    });

    describe('primary department changes (7D)', () => {
        it('changes the primary, keeping the previous one as secondary', async () => {
            const [d1, d2] = [await dept(), await dept()];
            await seed(d1.id, ids.member, { isPrimary: true });
            const res = await change({ kind: 'CHANGE_PRIMARY', companyMemberId: ids.member, departmentId: d2.id, previousPrimary: 'KEEP_AS_SECONDARY' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const rows = await active(ids.member);
            expect(rows.find((r) => r.isPrimary)?.departmentId.toString()).toBe(d2.id);
            expect(rows.map((r) => String(r.departmentId)).sort()).toEqual([d1.id, d2.id].sort());
        });

        it('changes the primary and ends the previous one', async () => {
            const [d1, d2] = [await dept(), await dept()];
            await seed(d1.id, ids.member, { isPrimary: true });
            const res = await change({ kind: 'CHANGE_PRIMARY', companyMemberId: ids.member, departmentId: d2.id, previousPrimary: 'END', resolution: { teams: 'KEEP' } });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect((await active(ids.member)).map((r) => String(r.departmentId))).toEqual([d2.id]);
        });

        it('converts a primary to secondary only with an explicit replacement decision', async () => {
            const [d1, d2] = [await dept(), await dept()];
            const primary = await seed(d1.id, ids.member, { isPrimary: true });
            const other = await seed(d2.id, ids.member);
            const res = await change({ kind: 'CONVERT_TO_SECONDARY', companyMemberId: ids.member, membershipId: String(primary._id), replacementPrimaryMembershipId: String(other._id) });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect((await active(ids.member)).find((r) => r.isPrimary)?._id.toString()).toBe(String(other._id));
            // The replacement is required by the schema (null = no primary).
            expect((await preview({ kind: 'CONVERT_TO_SECONDARY', companyMemberId: ids.member, membershipId: String(other._id) })).status).toBe(400);
        });
    });

    describe('suspend, reactivate and end (7C)', () => {
        it('requires a team decision and a leadership decision before suspending', async () => {
            const d = await dept();
            const m = await seed(d.id, ids.teamLead, { organizationalPosition: 'ASSISTANT_HEAD' });
            await team(d.id, { memberCompanyMemberIds: [ids.teamLead] });
            const p = await preview({ kind: 'SUSPEND', companyMemberId: ids.teamLead, membershipId: String(m._id) });
            expect(p.body.data.requiredResolutions).toEqual(expect.arrayContaining(['teams', 'leadership']));
            expect(codes(p.body)).toEqual(expect.arrayContaining(['LEADERSHIP_RESOLUTION_REQUIRED', 'TEAMS_RESOLUTION_REQUIRED']));
            const refused = await f.as('admin', 'post', api('/changes'), { change: { kind: 'SUSPEND', companyMemberId: ids.teamLead, membershipId: String(m._id) }, basis: p.body.data.basis, confirm: true });
            expect(refused.status).toBe(400);
            const ok = await change({ kind: 'SUSPEND', companyMemberId: ids.teamLead, membershipId: String(m._id), resolution: { teams: 'KEEP', leadership: 'END' } });
            expect(ok.status, JSON.stringify(ok.body)).toBe(201);
            const row: any = await DepartmentMembership.findById(m._id).lean();
            expect(row.status).toBe('SUSPENDED');
            expect(row.suspendedAt).toBeTruthy();
        });

        it('reactivates as a member: leadership is never restored', async () => {
            const d = await dept();
            const m = await seed(d.id, ids.member, { organizationalPosition: 'ASSISTANT_HEAD', status: 'SUSPENDED', suspendedAt: new Date() });
            const p = await preview({ kind: 'REACTIVATE', companyMemberId: ids.member, membershipId: String(m._id) });
            expect(codes(p.body)).toContain('LEADERSHIP_NOT_RESTORED');
            const res = await change({ kind: 'REACTIVATE', companyMemberId: ids.member, membershipId: String(m._id) });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const row: any = await DepartmentMembership.findById(m._id).lean();
            expect(row.status).toBe('ACTIVE');
            expect(row.organizationalPosition).toBe('MEMBER');
        });

        it('a suspended membership blocks re-adding the same department', async () => {
            const d = await dept();
            await seed(d.id, ids.member, { status: 'SUSPENDED', suspendedAt: new Date() });
            expect(codes((await preview({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] })).body)).toContain('SUSPENDED_EXISTS');
        });

        it('ending the primary needs a replacement decision', async () => {
            const [d1, d2] = [await dept(), await dept()];
            const primary = await seed(d1.id, ids.member, { isPrimary: true });
            await seed(d2.id, ids.member);
            const p = await preview({ kind: 'END', companyMemberId: ids.member, membershipId: String(primary._id) });
            expect(p.body.data.requiredResolutions).toContain('replacementPrimaryMembershipId');
            const res = await change({ kind: 'END', companyMemberId: ids.member, membershipId: String(primary._id), resolution: { replacementPrimaryMembershipId: null } });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect((await active(ids.member)).some((r) => r.isPrimary)).toBe(false);
        });

        it('records history events and an audit entry for each change', async () => {
            const d = await dept();
            await change({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] });
            // ORG 12: events of this test's department (events of earlier tests are kept, as history is).
            expect(await MembershipEvent.countDocuments({ companyMemberId: oid(ids.member), departmentId: oid(d.id), action: 'SECONDARY_ADDED' })).toBe(1);
            const history = await f.as('admin', 'get', api(`/members/${ids.member}/history`));
            expect(history.status).toBe(200);
            expect(history.body.data.items[0]).toMatchObject({ action: 'SECONDARY_ADDED', departmentId: d.id, reason: 'test' });
            expect(history.body.data.pagination.total).toBeGreaterThan(0);
            const { AuditLog } = await import('../src/modules/audit-logs/audit-log.model');
            expect(await AuditLog.countDocuments({ action: 'ORG_SECONDARY_DEPARTMENT_ADDED' } as any)).toBeGreaterThan(0);
        });

        it('bumps Department.membershipVersion on each change', async () => {
            const d = await dept();
            const before: any = await Department.findById(d.id).lean();
            await change({ kind: 'ADD', companyMemberId: ids.member, departments: [{ departmentId: d.id }] });
            const after: any = await Department.findById(d.id).lean();
            expect((after.membershipVersion ?? 0)).toBeGreaterThan(before.membershipVersion ?? 0);
        });
    });

    describe('bulk assignment (7C)', () => {
        it('previews per person and department with codes, then adds only the eligible pairs', async () => {
            const [d1, d2] = [await dept(), await dept()];
            await seed(d1.id, ids.member);
            const bulk = { companyMemberIds: [ids.member, ids.outsider, ids.client], departmentIds: [d1.id, d2.id], membershipType: 'SECONDARY' };
            const p = await f.as('admin', 'post', api('/bulk/preview'), { bulk });
            expect(p.status, JSON.stringify(p.body)).toBe(200);
            expect(p.body.data.totals).toMatchObject({ pairs: 6, duplicates: 1, eligible: 3 });
            expect(p.body.data.totals.ineligible).toBe(2);
            expect(p.body.data.pagination.total).toBe(6);
            const res = await f.as('admin', 'post', api('/bulk'), { bulk, basis: p.body.data.basis, confirm: true, reason: 'bulk' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(res.body.data).toMatchObject({ added: 3 });
            expect(await DepartmentMembership.countDocuments({ departmentId: oid(d1.id), companyMemberId: oid(ids.member), status: 'ACTIVE' })).toBe(1);
        });

        it('a primary bulk assignment names one department', async () => {
            const [d1, d2] = [await dept(), await dept()];
            const p = await f.as('admin', 'post', api('/bulk/preview'), { bulk: { companyMemberIds: [ids.member], departmentIds: [d1.id, d2.id], membershipType: 'PRIMARY' } });
            expect(p.status).toBe(400);
        });
    });

    describe('reads (7F/7H)', () => {
        it('lists department members with filters, counts and search', async () => {
            const d = await dept();
            await seed(d.id, ids.member, { isPrimary: true });
            await seed(d.id, ids.outsider);
            await seed(d.id, ids.teamLead, { status: 'SUSPENDED', suspendedAt: new Date() });
            const all = await f.as('admin', 'get', api(`/departments/${d.id}/members`));
            expect(all.status, JSON.stringify(all.body)).toBe(200);
            expect(all.body.data.counts).toMatchObject({ PRIMARY: 1, SECONDARY: 1, SUSPENDED: 1 });
            const secondary = await f.as('admin', 'get', api(`/departments/${d.id}/members?filter=SECONDARY`));
            expect(secondary.body.data.items.map((r: any) => r.person.companyMemberId)).toEqual([ids.outsider]);
            const suspended = await f.as('admin', 'get', api(`/departments/${d.id}/members?filter=SUSPENDED`));
            expect(suspended.body.data.items.map((r: any) => r.status)).toEqual(['SUSPENDED']);
            expect((await f.as('admin', 'get', api(`/departments/${new Types.ObjectId().toHexString()}/members`))).status).toBe(404);
        });

        it('searches people company-wide, never clients, marking membership in a department', async () => {
            const d = await dept();
            await seed(d.id, ids.member);
            const res = await f.as('admin', 'get', api(`/people?departmentId=${d.id}&limit=50`));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const people = res.body.data.items as any[];
            expect(people.some((p) => p.companyMemberId === ids.client)).toBe(false);
            expect(people.find((p) => p.companyMemberId === ids.member)?.inDepartment).toBeTruthy();
            expect(people.find((p) => p.companyMemberId === ids.outsider)?.inDepartment).toBeFalsy();
        });

        it('shows one employee\'s organization by member id and by user id', async () => {
            const [d1, d2] = [await dept(), await dept()];
            await seed(d1.id, ids.member, { isPrimary: true });
            await seed(d2.id, ids.member);
            const byMember = await f.as('admin', 'get', api(`/members/${ids.member}`));
            expect(byMember.status, JSON.stringify(byMember.body)).toBe(200);
            expect(byMember.body.data.primary.departmentId).toBe(d1.id);
            expect(byMember.body.data.secondary.map((m: any) => m.departmentId)).toEqual([d2.id]);
            const byUser = await f.as('admin', 'get', api(`/users/${f.actors.member.userId}`));
            expect(byUser.status).toBe(200);
            expect(byUser.body.data.person.companyMemberId).toBe(ids.member);
            expect((await f.as('admin', 'get', api(`/users/${new Types.ObjectId().toHexString()}`))).status).toBe(404);
        });

        it('/me shows the employee their own organization without who assigned it', async () => {
            const d = await dept();
            await seed(d.id, ids.member, { isPrimary: true, changeReason: 'internal note' });
            const res = await f.as('member', 'get', api('/me'));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.primary.departmentId).toBe(d.id);
            expect(res.body.data.canManage).toBe(false);
            expect(res.body.data.primary.assignedBy?.id ?? null).toBeNull();
            expect(res.body.data.primary.changeReason ?? null).toBeNull();
        });
    });

    describe('ORG 6 stabilization (7A)', () => {
        it('the transfer basis carries membershipVersion, and subject details page with totals', async () => {
            const [from, to] = [await dept(), await dept()];
            await seed(from.id, ids.member, { isPrimary: true });
            const p = await f.as('admin', 'post', '/organization-transfers/transfers/preview', { transfer: { kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { departmentId: from.id }, destination: { departmentId: to.id }, departmentMembership: 'MOVE' } });
            expect(p.status, JSON.stringify(p.body)).toBe(200);
            expect(p.body.data.basis.departments.find?.((d: any) => d.id === from.id)?.membershipVersion ?? p.body.data.basis.departments[from.id]?.membershipVersion).toBeTypeOf('number');
            expect(p.body.data.subjectTotals).toMatchObject({ total: 1 });
        });

        it('adding outside people to a team can add them as secondary department members', async () => {
            const d = await dept();
            const t = await team(d.id);
            const prev = await f.as('admin', 'post', `/teams/org/${t.id}/members/preview`, { companyMemberIds: [ids.outsider], position: 'TEAM_MEMBER' });
            if (prev.status === 200) expect(prev.body.data.outsideDepartment).toContain(ids.outsider);
            const res = await f.as('admin', 'post', `/teams/org/${t.id}/members`, { companyMemberIds: [ids.outsider], position: 'TEAM_MEMBER', departmentMembership: 'ADD_SECONDARY', reason: 'test' });
            expect([200, 201]).toContain(res.status);
            expect(await DepartmentMembership.countDocuments({ departmentId: oid(d.id), companyMemberId: oid(ids.outsider), status: 'ACTIVE', isPrimary: false })).toBe(1);
        });

        it('legacy /teams does not disclose member emails to non-admins', async () => {
            const res = await f.as('member', 'get', '/teams');
            expect(res.status).toBe(200);
            expect(JSON.stringify(res.body)).not.toMatch(/@[a-z0-9-]+\.[a-z]+/i);
        });
    });

    describe('effective access by context (7G)', () => {
        it('returns a per-department comparison and refuses non-admins', async () => {
            const [d1, d2] = [await dept(), await dept()];
            await seed(d1.id, ids.member, { isPrimary: true });
            await seed(d2.id, ids.member);
            const res = await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.member.userId}/contexts`);
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.comparison.map((c: any) => c.departmentId).sort()).toEqual([d1.id, d2.id].sort());
            expect(res.body.data.comparison.find((c: any) => c.departmentId === d1.id).membership).toBe('PRIMARY');
            const scoped = await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.member.userId}/contexts?departmentId=${d2.id}`);
            expect(scoped.status).toBe(200);
            expect(scoped.body.data.decisionBasis).toBeTruthy();
            expect((await f.as('member', 'get', `/organization-permissions/effective/${f.actors.member.userId}/contexts`)).status).toBe(403);
        });
    });
});
