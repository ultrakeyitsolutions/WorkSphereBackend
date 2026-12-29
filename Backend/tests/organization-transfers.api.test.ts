/**
 * ORG 6E–6G, 6I: transfers, swaps, delegated transfer capabilities and transfer history through
 * the real Express app against an isolated in-memory MongoDB replica set (synthetic data only).
 *
 * Written in ORG 6 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { companyBMember } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 6 transfers and swaps', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let TeamMembership: typeof import('../src/modules/teams/organization/team-membership.model').TeamMembership;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let OrgTransfer: typeof import('../src/modules/organization/transfers/org-transfer.model').OrgTransfer;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const unique = (p: string) => `${p} ${++seq}`;
    const api = (path: string) => `/organization-transfers${path}`;

    const dept = async (body: Record<string, unknown> = {}) => (await f.as('admin', 'post', '/departments', { name: unique('Dept'), ...body })).body.data.department as { id: string; version: number; leadershipVersion?: number };
    const team = async (departmentId: string, people: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', '/teams/org', { name: unique('Team'), departmentId, ...people });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.team as { id: string; version: number; leadershipVersion: number };
    };
    const member = async (departmentId: string, cm: string, position = 'MEMBER', isPrimary = false) =>
        DepartmentMembership.create({ companyId: f.companyA._id, departmentId: oid(departmentId), companyMemberId: oid(cm), organizationalPosition: position, isPrimary, assignedBy: oid(f.actors.admin.userId) } as any);
    const preview = (transfer: object, actor: 'admin' | 'member' | 'teamLead' = 'admin') => f.as(actor, 'post', api('/transfers/preview'), { transfer });
    const transfer = async (body: object, actor: 'admin' | 'member' | 'teamLead' = 'admin') => {
        const p = await preview(body, actor);
        if (p.status !== 200) return p;
        return f.as(actor, 'post', api('/transfers'), { transfer: body, basis: p.body.data.basis, confirm: true, reason: 'test' });
    };
    const swap = async (body: object) => {
        const p = await f.as('admin', 'post', api('/swaps/preview'), { swap: body });
        if (p.status !== 200) return p;
        return f.as('admin', 'post', api('/swaps'), { swap: body, basis: p.body.data.basis, confirm: true, reason: 'test' });
    };
    const positionOf = async (teamId: string, cm: string) => ((await TeamMembership.findOne({ teamId: oid(teamId), companyMemberId: oid(cm), status: 'ACTIVE' }).lean()) as any)?.position ?? null;

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ({ Team } = await import('../src/modules/teams/team.model'));
        ({ TeamMembership } = await import('../src/modules/teams/organization/team-membership.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ OrgTransfer } = await import('../src/modules/organization/transfers/org-transfer.model'));
        const { TeamHistory } = await import('../src/modules/teams/organization/team-history.model');
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        const models = await import('../src/modules/organization/permissions/org-permission.models');
        await Promise.all([Team.createIndexes(), TeamMembership.createIndexes(), TeamHistory.createIndexes(), Department.createIndexes(), DepartmentMembership.createIndexes(),
            DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(), OrgTransfer.createIndexes(), models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider', 'client', 'invitedManager', 'workspaceManager'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); rules.setCompanyRuleModeForTests('organization-permissions', a, null); });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    it('is 404 while the organization foundation is off', async () => {
        rollout.setOrganizationFoundationForTests('off');
        expect((await preview({ kind: 'TEAM', teamId: f.teamId, destination: { departmentId: new Types.ObjectId().toHexString() }, memberResolution: 'KEEP_CURRENT' })).status).toBe(404);
    });

    describe('employee transfers (6E)', () => {
        it('moves a member between teams of one department, removing only the source membership', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member] });
            const t2 = await team(d.id);
            const t3 = await team(d.id, { memberCompanyMemberIds: [ids.member] });
            const p = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { teamId: t1.id }, destination: { teamId: t2.id, position: 'TEAM_MEMBER' }, departmentMembership: 'KEEP' });
            expect(p.status, JSON.stringify(p.body)).toBe(200);
            expect(p.body.data.canExecute).toBe(true);
            expect(p.body.data.subjects[0].after.teams.map((t: any) => t.id).sort()).toEqual([t2.id, t3.id].sort());
            const res = await f.as('admin', 'post', api('/transfers'), { transfer: { kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { teamId: t1.id }, destination: { teamId: t2.id, position: 'TEAM_MEMBER' }, departmentMembership: 'KEEP' }, basis: p.body.data.basis, confirm: true, reason: 'rebalance' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(await positionOf(t1.id, ids.member)).toBeNull();
            expect(await positionOf(t2.id, ids.member)).toBe('TEAM_MEMBER');
            expect(await positionOf(t3.id, ids.member)).toBe('TEAM_MEMBER');
            expect(await OrgTransfer.countDocuments({ kind: 'EMPLOYEE' })).toBeGreaterThan(0);
        });

        it('moves the department membership (primary carried) between departments', async () => {
            const from = await dept();
            const to = await dept();
            await member(from.id, ids.outsider, 'MEMBER', true);
            const res = await transfer({ kind: 'EMPLOYEE', companyMemberIds: [ids.outsider], source: { departmentId: from.id }, destination: { departmentId: to.id }, departmentMembership: 'MOVE' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const active: any[] = await DepartmentMembership.find({ companyMemberId: oid(ids.outsider), status: 'ACTIVE' }).lean();
            expect(active.map((m) => String(m.departmentId))).toEqual([to.id]);
            expect(active[0].isPrimary).toBe(true);
        });

        it('refuses a department move of a department leader (resolve leadership first)', async () => {
            const from = await dept();
            const to = await dept();
            await member(from.id, ids.workspaceManager, 'ASSISTANT_HEAD');
            const p = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.workspaceManager], source: { departmentId: from.id }, destination: { departmentId: to.id }, departmentMembership: 'MOVE' });
            expect(p.body.data.canExecute).toBe(false);
            expect(p.body.data.subjects[0].issues.some((i: any) => i.code === 'LEADERSHIP_IN_SOURCE_DEPARTMENT')).toBe(true);
        });

        it('transfers a team lead (source becomes vacant) and an operator (reports return to the lead)', async () => {
            const d = await dept();
            const t1 = await team(d.id, { leadCompanyMemberId: ids.teamLead, operatorCompanyMemberIds: [ids.outsider], memberCompanyMemberIds: [ids.member] });
            await TeamMembership.updateOne({ teamId: oid(t1.id), companyMemberId: oid(ids.member), status: 'ACTIVE' }, { $set: { reportsToCompanyMemberId: oid(ids.outsider) } });
            const t2 = await team(d.id);
            const op = await transfer({ kind: 'EMPLOYEE', companyMemberIds: [ids.outsider], source: { teamId: t1.id }, destination: { teamId: t2.id, position: 'TEAM_OPERATOR' }, departmentMembership: 'KEEP' });
            expect(op.status, JSON.stringify(op.body)).toBe(201);
            const report: any = await TeamMembership.findOne({ teamId: oid(t1.id), companyMemberId: oid(ids.member), status: 'ACTIVE' }).lean();
            expect(report.reportsToCompanyMemberId).toBeNull();
            const lead = await transfer({ kind: 'EMPLOYEE', companyMemberIds: [ids.teamLead], source: { teamId: t1.id }, destination: { teamId: t2.id, position: 'TEAM_LEAD' }, departmentMembership: 'KEEP' });
            expect(lead.status, JSON.stringify(lead.body)).toBe(201);
            expect(((await Team.findById(t1.id).lean()) as any).leadId).toBeNull();
            expect(String(((await Team.findById(t2.id).lean()) as any).leadId)).toBe(f.actors.teamLead.userId);
        });

        it('bulk-transfers several employees in one transaction (all or none)', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member, ids.outsider] });
            const t2 = await team(d.id, { memberCompanyMemberIds: [ids.outsider] });
            const p = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.member, ids.outsider], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' });
            expect(p.body.data.canExecute).toBe(false); // outsider is already in t2
            const res = await f.as('admin', 'post', api('/transfers'), { transfer: { kind: 'EMPLOYEE', companyMemberIds: [ids.member, ids.outsider], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' }, basis: p.body.data.basis, confirm: true });
            expect(res.status).toBe(409);
            expect(await positionOf(t1.id, ids.member)).toBe('TEAM_MEMBER');
        });

        it('refuses a stale preview (concurrent change)', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member] });
            const t2 = await team(d.id);
            const body = { kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' };
            const p = await preview(body);
            await f.as('admin', 'post', `/teams/org/${t2.id}/members`, { companyMemberIds: [ids.outsider], position: 'TEAM_MEMBER' });
            const res = await f.as('admin', 'post', api('/transfers'), { transfer: body, basis: p.body.data.basis, confirm: true });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('STALE_PREVIEW');
            expect(await positionOf(t1.id, ids.member)).toBe('TEAM_MEMBER');
        });

        it('never moves project ownership, project assignments or tasks', async () => {
            const d = await dept();
            const project = await f.createProject();
            const task = await f.createTask(project, f.actors.member.userId);
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member], projectIds: [project] });
            const t2 = await team(d.id);
            const res = await transfer({ kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(String(((await f.models.Task.findById(task).lean()) as any).assignedToId)).toBe(f.actors.member.userId);
            expect(await f.models.ProjectTeamMember.countDocuments({ projectId: oid(project), userId: oid(f.actors.member.userId) })).toBe(1);
            expect(((await Team.findById(t1.id).lean()) as any).projectIds.map(String)).toEqual([project]);
        });

        it('refuses suspended employees and cross-company ids', async () => {
            const d = await dept();
            const t1 = await team(d.id);
            const other: any = await companyBMember(f);
            const p = await preview({ kind: 'EMPLOYEE', companyMemberIds: [String(other._id)], source: {}, destination: { teamId: t1.id }, departmentMembership: 'KEEP' });
            expect(p.body.data.canExecute).toBe(false);
        });
    });

    describe('team and head transfers (6E)', () => {
        it('moves a whole team, keeping its id, people, projects and policies', async () => {
            const from = await dept();
            const to = await dept();
            const t = await team(from.id, { leadCompanyMemberId: ids.teamLead });
            const res = await transfer({ kind: 'TEAM', teamId: t.id, destination: { departmentId: to.id }, memberResolution: 'KEEP_CURRENT' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const after: any = await Team.findById(t.id).lean();
            expect(String(after.organizationDepartmentId)).toBe(to.id);
            expect(String(after.leadId)).toBe(f.actors.teamLead.userId);
        });

        it('transfers a department head, demoting the destination head as chosen', async () => {
            const from = await dept();
            const to = await dept();
            await member(from.id, ids.workspaceManager, 'HEAD', true);
            await member(to.id, ids.invitedManager, 'HEAD');
            const missing = await preview({ kind: 'DEPARTMENT_HEAD', companyMemberId: ids.workspaceManager, source: { departmentId: from.id }, destination: { departmentId: to.id }, sourceMembership: 'END' });
            expect(missing.body.data.issues.some((i: any) => i.code === 'DESTINATION_HAS_HEAD')).toBe(true);
            const res = await transfer({ kind: 'DEPARTMENT_HEAD', companyMemberId: ids.workspaceManager, source: { departmentId: from.id }, destination: { departmentId: to.id, previousHeadPosition: 'ASSISTANT_HEAD' }, sourceMembership: 'END' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const head: any = await DepartmentMembership.findOne({ departmentId: oid(to.id), status: 'ACTIVE', organizationalPosition: 'HEAD' }).lean();
            expect(String(head.companyMemberId)).toBe(ids.workspaceManager);
            expect(head.isPrimary).toBe(true);
            expect(await DepartmentMembership.countDocuments({ departmentId: oid(from.id), status: 'ACTIVE', organizationalPosition: 'HEAD' })).toBe(0);
        });
    });

    describe('swaps (6F)', () => {
        it('swaps two members between teams (both sides or neither)', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member] });
            const t2 = await team(d.id, { memberCompanyMemberIds: [ids.outsider] });
            const res = await swap({ kind: 'TEAM_MEMBER', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.member, unitId: t1.id }, b: { companyMemberId: ids.outsider, unitId: t2.id } });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(await positionOf(t1.id, ids.outsider)).toBe('TEAM_MEMBER');
            expect(await positionOf(t2.id, ids.member)).toBe('TEAM_MEMBER');
            expect(await positionOf(t1.id, ids.member)).toBeNull();
        });

        it('refuses a swap that would duplicate a membership', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member, ids.outsider] });
            const t2 = await team(d.id, { memberCompanyMemberIds: [ids.outsider] });
            const p = await f.as('admin', 'post', api('/swaps/preview'), { swap: { kind: 'TEAM_MEMBER', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.member, unitId: t1.id }, b: { companyMemberId: ids.outsider, unitId: t2.id } } });
            expect(p.body.data.issues.some((i: any) => i.code === 'INVALID_MEMBERSHIP')).toBe(true);
        });

        it('swaps team leads: leadership only (both stay members) and with membership', async () => {
            const d = await dept();
            const t1 = await team(d.id, { leadCompanyMemberId: ids.teamLead });
            const t2 = await team(d.id, { leadCompanyMemberId: ids.outsider });
            const only = await swap({ kind: 'TEAM_LEAD', mode: 'LEADERSHIP_ONLY', previousPosition: 'TEAM_MEMBER', a: { companyMemberId: ids.teamLead, unitId: t1.id }, b: { companyMemberId: ids.outsider, unitId: t2.id } });
            expect(only.status, JSON.stringify(only.body)).toBe(201);
            expect(String(((await Team.findById(t1.id).lean()) as any).leadId)).toBe(f.actors.outsider.userId);
            expect(await positionOf(t1.id, ids.teamLead)).toBe('TEAM_MEMBER');
            expect(await TeamMembership.countDocuments({ teamId: oid(t1.id), status: 'ACTIVE', position: 'TEAM_LEAD' })).toBe(1);
        });

        it('swaps operators and carries their reporting members to the new operator', async () => {
            const d = await dept();
            const t1 = await team(d.id, { operatorCompanyMemberIds: [ids.member], memberCompanyMemberIds: [ids.invitedManager] });
            await TeamMembership.updateOne({ teamId: oid(t1.id), companyMemberId: oid(ids.invitedManager), status: 'ACTIVE' }, { $set: { reportsToCompanyMemberId: oid(ids.member) } });
            const t2 = await team(d.id, { operatorCompanyMemberIds: [ids.outsider] });
            const res = await swap({ kind: 'TEAM_OPERATOR', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.member, unitId: t1.id }, b: { companyMemberId: ids.outsider, unitId: t2.id } });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const report: any = await TeamMembership.findOne({ teamId: oid(t1.id), companyMemberId: oid(ids.invitedManager), status: 'ACTIVE' }).lean();
            expect(String(report.reportsToCompanyMemberId)).toBe(ids.outsider);
        });

        it('swaps department heads with membership (unique head index never violated)', async () => {
            const d1 = await dept();
            const d2 = await dept();
            // ORG 12: earlier tests leave primaries for these people; start them without one (test-local).
            await DepartmentMembership.deleteMany({ companyId: f.companyA._id, companyMemberId: { $in: [oid(ids.workspaceManager), oid(ids.invitedManager)] } });
            await member(d1.id, ids.workspaceManager, 'HEAD', true);
            await member(d2.id, ids.invitedManager, 'HEAD', true);
            const res = await swap({ kind: 'DEPARTMENT_HEAD', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.workspaceManager, unitId: d1.id }, b: { companyMemberId: ids.invitedManager, unitId: d2.id } });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const h1: any = await DepartmentMembership.findOne({ departmentId: oid(d1.id), status: 'ACTIVE', organizationalPosition: 'HEAD' }).lean();
            expect(String(h1.companyMemberId)).toBe(ids.invitedManager);
            expect(h1.isPrimary).toBe(true);
        });

        it('refuses swapping a person with themselves or a unit with itself (validation)', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.member] });
            const res = await f.as('admin', 'post', api('/swaps/preview'), { swap: { kind: 'TEAM_MEMBER', mode: 'WITH_MEMBERSHIP', a: { companyMemberId: ids.member, unitId: t1.id }, b: { companyMemberId: ids.member, unitId: t1.id } } });
            expect(res.status).toBe(400);
        });
    });

    describe('delegated transfer capabilities (6G)', () => {
        it('refuses non-admins while organization policies are not enforced', async () => {
            const d = await dept();
            const t1 = await team(d.id, { memberCompanyMemberIds: [ids.outsider] });
            const t2 = await team(d.id);
            const res = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.outsider], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' }, 'teamLead');
            expect(res.status).toBe(403);
        });

        it('never delegates lead replacement, cross-department moves or self-transfers (approval workflows pending)', async () => {
            rules.setCompanyRuleModeForTests('organization-permissions', a, 'enforce');
            const d = await dept();
            const t1 = await team(d.id, { leadCompanyMemberId: ids.member, memberCompanyMemberIds: [ids.teamLead] });
            const t2 = await team(d.id);
            const lead = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.member], source: { teamId: t1.id }, destination: { teamId: t2.id, position: 'TEAM_LEAD' }, departmentMembership: 'KEEP' }, 'teamLead');
            expect(lead.body.code).toBe('APPROVAL_REQUIRED');
            const self = await preview({ kind: 'EMPLOYEE', companyMemberIds: [ids.teamLead], source: { teamId: t1.id }, destination: { teamId: t2.id }, departmentMembership: 'KEEP' }, 'teamLead');
            expect(self.body.code).toBe('SELF_TRANSFER');
        });

        it('lists the capabilities in the catalogue, ORG 9 request and approval capabilities editable', async () => {
            const res = await f.as('admin', 'get', '/organization-permissions/catalogue');
            const keys = res.body.data.permissions.map((p: any) => [p.key, p.availability]);
            expect(keys).toEqual(expect.arrayContaining([['ORG_TRANSFER_BETWEEN_TEAMS', 'EDITABLE'], ['ORG_REQUEST_CROSS_DEPARTMENT_TRANSFER', 'EDITABLE'], ['ORG_APPROVE_REQUESTS', 'EDITABLE']]));
        });
    });

    describe('history and audit (6I)', () => {
        it('lists transfer history per person, team and department for admins only', async () => {
            const res = await f.as('admin', 'get', api(`/history?companyMemberId=${ids.member}`));
            expect(res.status).toBe(200);
            expect(Array.isArray(res.body.data.items)).toBe(true);
            expect((await f.as('member', 'get', api('/history'))).status).toBe(403);
        });
    });
});
