/**
 * ORG 3: department heads and assistant heads through the real Express app, against an isolated
 * in-memory MongoDB replica set (synthetic companies and people only).
 *
 * Written in ORG 3 and NOT executed yet: the implementation-first workflow runs every test in
 * ORG 12. Expectations follow the documented rules in department-leadership.service.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 3 department leadership', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let Department: typeof import('../src/modules/organization/department.model').Department;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let DepartmentHistory: typeof import('../src/modules/organization/department-history.model').DepartmentHistory;
    let M: typeof import('../src/modules/organization/department-membership.service').DepartmentMembershipService;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};

    const unique = (prefix: string) => `${prefix} ${++seq}`;
    const oid = (id: string) => new Types.ObjectId(id);
    const createDept = async (body: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', '/departments', { name: unique('Lead dept'), ...body });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department as { id: string; version: number; status: string };
    };
    const leadership = async (deptId: string) => {
        const res = await f.as('admin', 'get', `/departments/${deptId}/leadership`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const assignHead = (deptId: string, body: Record<string, unknown>, actor: any = 'admin') => f.as(actor, 'post', `/departments/${deptId}/leadership/head`, body);
    const addAssistant = (deptId: string, body: Record<string, unknown>) => f.as('admin', 'post', `/departments/${deptId}/leadership/assistants`, body);
    const activeMemberships = (deptId: string) => DepartmentMembership.find({ departmentId: oid(deptId), status: 'ACTIVE' }).lean();
    const leadershipHistory = (deptId: string) => DepartmentHistory.find({ departmentId: oid(deptId), 'leadership.companyMemberId': { $exists: true } }).sort({ createdAt: 1, _id: 1 }).lean();

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ Department } = await import('../src/modules/organization/department.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ DepartmentHistory } = await import('../src/modules/organization/department-history.model'));
        ({ DepartmentMembershipService: M } = await import('../src/modules/organization/department-membership.service'));
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        const { Team } = await import('../src/modules/teams/team.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(), Team.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        a = f.companyId;
        for (const name of ['member', 'teamLead', 'outsider', 'invitedManager', 'workspaceManager', 'roleManager', 'client', 'otherAdmin'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); });

    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    // ── Assignment ───────────────────────────────────────────────────────────

    describe('assign head and assistant heads', () => {
        it('assigns a head who is not in the department: creates the membership atomically, not primary, and records it', async () => {
            const d = await createDept();
            const res = await assignHead(d.id, { companyMemberId: ids.outsider, leadershipVersion: 0, reason: 'Founding head' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(res.body.message).toMatch(/membership was created/);
            const view = res.body.data.leadership;
            expect(view.leadershipVersion).toBe(1);
            expect(view.head).toMatchObject({ companyMemberId: ids.outsider, position: 'HEAD', status: 'ACTIVE', isPrimary: false });
            expect(view.vacancy).toMatchObject({ headVacant: false, reason: null });
            const rows = await activeMemberships(d.id);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ organizationalPosition: 'HEAD', isPrimary: false, positionReason: 'Founding head' });
            const h = await leadershipHistory(d.id);
            expect(h).toHaveLength(1);
            expect(h[0]).toMatchObject({ action: 'LEADER_ASSIGNED', reason: 'Founding head', leadership: { fromPosition: null, toPosition: 'HEAD', membershipCreated: true, leadershipVersion: 1 } });
            expect(String(h[0].actorId)).toBe(f.actors.admin.userId);
            // The department's own version is untouched (leadership has its own version).
            expect((await Department.findById(d.id).lean() as any).version).toBe(0);
        });

        it('refuses a second head and a stale leadership version', async () => {
            const d = await createDept();
            expect((await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 })).status).toBe(201);
            const second = await assignHead(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 1 });
            expect(second.status).toBe(409);
            expect(second.body.code).toBe('HEAD_EXISTS');
            const stale = await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 0 });
            expect(stale.status).toBe(409);
            expect(stale.body.code).toBe('VERSION_CONFLICT');
            expect(stale.body.errors.currentVersion).toBe(1);
            const same = await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 1 });
            expect(same.body.code).toBe('ALREADY_HEAD');
            await M.end(a, String((await activeMemberships(d.id))[0]._id), f.actors.admin.userId);
        });

        it('supports several assistant heads and refuses duplicates and the head as assistant', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            expect((await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 1 })).status).toBe(201);
            expect((await addAssistant(d.id, { companyMemberId: ids.outsider, leadershipVersion: 2 })).status).toBe(201);
            const dup = await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 3 });
            expect(dup.body.code).toBe('ALREADY_ASSISTANT_HEAD');
            const head = await addAssistant(d.id, { companyMemberId: ids.member, leadershipVersion: 3 });
            expect(head.body.code).toBe('ALREADY_HEAD');
            const view = await leadership(d.id);
            expect(view.assistantHeads.map((x: any) => x.companyMemberId).sort()).toEqual([ids.outsider, ids.teamLead].sort());
            // Nobody holds two positions in one department.
            const rows = await activeMemberships(d.id);
            expect(new Set(rows.map((r: any) => String(r.companyMemberId))).size).toBe(rows.length);
        });

        it('promotes an existing member to assistant head without creating a membership', async () => {
            const d = await createDept();
            await M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: ids.invitedManager });
            const res = await addAssistant(d.id, { companyMemberId: ids.invitedManager, leadershipVersion: 0 });
            expect(res.status).toBe(201);
            expect(res.body.message).not.toMatch(/membership was created/);
            expect(await activeMemberships(d.id)).toHaveLength(1);
            expect((await leadershipHistory(d.id))[0]).toMatchObject({ action: 'LEADER_ASSIGNED', leadership: { fromPosition: 'MEMBER', toPosition: 'ASSISTANT_HEAD', membershipCreated: false } });
        });
    });

    // ── Replace, promote, demote, remove ─────────────────────────────────────

    describe('replace and change positions', () => {
        it('replaces the head atomically; the previous head becomes assistant head', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const res = await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, {
                companyMemberId: ids.teamLead, previousHeadPosition: 'ASSISTANT_HEAD', leadershipVersion: 1, reason: 'Rotation',
            });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const view = res.body.data.leadership;
            expect(view.head.companyMemberId).toBe(ids.teamLead);
            expect(view.assistantHeads.map((x: any) => x.companyMemberId)).toEqual([ids.member]);
            expect(view.previousHeads[0]).toMatchObject({ companyMemberId: ids.member, position: 'HEAD', reason: 'Rotation' });
            const h = (await leadershipHistory(d.id)).filter((x: any) => x.action === 'HEAD_REPLACED');
            expect(h).toHaveLength(2);
            expect(h.map((x: any) => `${x.leadership.fromPosition}->${x.leadership.toPosition}`).sort()).toEqual(['HEAD->ASSISTANT_HEAD', 'null->HEAD'].sort());
            expect(res.body.data.affectedMemberIds.sort()).toEqual([ids.member, ids.teamLead].sort());
        });

        it('replaces the head; the previous head stays a regular member', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const res = await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.outsider, previousHeadPosition: 'MEMBER', leadershipVersion: 1 });
            expect(res.status).toBe(200);
            const rows = await activeMemberships(d.id);
            expect(rows.find((r: any) => String(r.companyMemberId) === ids.member)).toMatchObject({ organizationalPosition: 'MEMBER', status: 'ACTIVE' });
            expect(rows.filter((r: any) => r.organizationalPosition === 'HEAD')).toHaveLength(1);
        });

        it('replace needs a head; promotion with a head needs the previous head outcome', async () => {
            const d = await createDept();
            const noHead = await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.member, previousHeadPosition: 'MEMBER', leadershipVersion: 0 });
            expect(noHead.body.code).toBe('NO_HEAD');
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 1 });
            const assistant = (await leadership(d.id)).assistantHeads[0];
            const blocked = await f.as('admin', 'patch', `/departments/${d.id}/leadership/${assistant.assignmentId}/position`, { position: 'HEAD', leadershipVersion: 2 });
            expect(blocked.status).toBe(409);
            expect(blocked.body.code).toBe('HEAD_EXISTS');
            const promoted = await f.as('admin', 'patch', `/departments/${d.id}/leadership/${assistant.assignmentId}/position`, { position: 'HEAD', previousHeadPosition: 'ASSISTANT_HEAD', leadershipVersion: 2 });
            expect(promoted.status).toBe(200);
            expect(promoted.body.data.leadership.head.companyMemberId).toBe(ids.teamLead);
            expect(promoted.body.data.leadership.assistantHeads.map((x: any) => x.companyMemberId)).toEqual([ids.member]);
        });

        it('demotes the head to assistant head and returns positions to regular member', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const head = (await leadership(d.id)).head;
            const demoted = await f.as('admin', 'patch', `/departments/${d.id}/leadership/${head.assignmentId}/position`, { position: 'ASSISTANT_HEAD', leadershipVersion: 1 });
            expect(demoted.status).toBe(200);
            expect(demoted.body.data.leadership).toMatchObject({ head: null, vacancy: { headVacant: true, reason: 'NO_HEAD' } });
            const removed = await f.as('admin', 'delete', `/departments/${d.id}/leadership/${head.assignmentId}`, { leadershipVersion: 2, reason: 'Stepped down' });
            expect(removed.status).toBe(200);
            const rows = await activeMemberships(d.id);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ organizationalPosition: 'MEMBER', status: 'ACTIVE' });
            expect((await leadershipHistory(d.id)).map((x: any) => x.action)).toEqual(['LEADER_ASSIGNED', 'LEADER_POSITION_CHANGED', 'LEADER_REMOVED']);
            const again = await f.as('admin', 'delete', `/departments/${d.id}/leadership/${head.assignmentId}?leadershipVersion=3`);
            expect(again.body.code).toBe('ASSIGNMENT_NOT_FOUND');
        });

        it('accepts the leadership version in the query string for DELETE', async () => {
            const d = await createDept();
            await addAssistant(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const assistant = (await leadership(d.id)).assistantHeads[0];
            const res = await f.as('admin', 'delete', `/departments/${d.id}/leadership/${assistant.assignmentId}?leadershipVersion=1`);
            expect(res.status).toBe(200);
        });
    });

    // ── Concurrency ──────────────────────────────────────────────────────────

    describe('concurrency', () => {
        it('two admins assigning a head at once: exactly one wins, never two heads', async () => {
            const d = await createDept();
            const results = await Promise.all([
                assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 }),
                assignHead(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 0 }),
                assignHead(d.id, { companyMemberId: ids.outsider, leadershipVersion: 0 }),
            ]);
            expect(results.filter((r) => r.status === 201)).toHaveLength(1);
            for (const r of results.filter((x) => x.status !== 201)) expect(['VERSION_CONFLICT', 'HEAD_EXISTS']).toContain(r.body.code);
            const heads = (await activeMemberships(d.id)).filter((r: any) => r.organizationalPosition === 'HEAD');
            expect(heads).toHaveLength(1);
            expect((await Department.findById(d.id).lean() as any).leadershipVersion).toBe(1);
        });

        it('a replacement and a removal at once: one is refused, nothing half-applied', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const head = (await leadership(d.id)).head;
            const [replace, remove] = await Promise.all([
                f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.teamLead, previousHeadPosition: 'MEMBER', leadershipVersion: 1 }),
                f.as('admin', 'delete', `/departments/${d.id}/leadership/${head.assignmentId}`, { leadershipVersion: 1 }),
            ]);
            expect([replace.status, remove.status].filter((s) => s === 200)).toHaveLength(1);
            expect((await Department.findById(d.id).lean() as any).leadershipVersion).toBe(2);
            expect((await activeMemberships(d.id)).filter((r: any) => r.organizationalPosition === 'HEAD').length).toBeLessThanOrEqual(1);
        });

        it('the database refuses a second active head even outside the service', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            await expect(M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: ids.teamLead, organizationalPosition: 'HEAD' })).rejects.toMatchObject({ statusCode: 409 });
        });
    });

    // ── Eligibility ──────────────────────────────────────────────────────────

    describe('eligibility', () => {
        it('refuses clients, suspended members and people of another company', async () => {
            const d = await createDept();
            const client = await assignHead(d.id, { companyMemberId: ids.client, leadershipVersion: 0 });
            expect(client.status).toBe(400);
            expect(client.body.code).toBe('MEMBER_NOT_ELIGIBLE');
            await f.models.CompanyMember.updateOne({ _id: oid(ids.roleManager) }, { $set: { status: 'SUSPENDED' } });
            try {
                const suspended = await assignHead(d.id, { companyMemberId: ids.roleManager, leadershipVersion: 0 });
                expect(suspended.status).toBe(400);
                expect(suspended.body.errors.eligibility).toBe('MEMBER_SUSPENDED');
            } finally {
                await f.models.CompanyMember.updateOne({ _id: oid(ids.roleManager) }, { $set: { status: 'ACTIVE' } });
            }
            const foreign = await f.models.CompanyMember.create({ companyId: f.companyB._id, userId: new Types.ObjectId(), memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
            const other = await assignHead(d.id, { companyMemberId: String(foreign._id), leadershipVersion: 0 });
            expect(other.status).toBe(404);
            expect(other.body.code).toBe('MEMBER_NOT_FOUND');
            expect(await activeMemberships(d.id)).toHaveLength(0);
            expect((await Department.findById(d.id).lean() as any).leadershipVersion ?? 0).toBe(0);
        });

        it('a suspended head stays recorded but is not effective: vacancy, invalid assignment, statistics', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.workspaceManager, leadershipVersion: 0 });
            const before = (await f.as('admin', 'get', '/departments/stats')).body.data;
            await f.models.CompanyMember.updateOne({ _id: oid(ids.workspaceManager) }, { $set: { status: 'SUSPENDED' } });
            try {
                const view = await leadership(d.id);
                expect(view.head).toMatchObject({ status: 'INVALID', issue: 'MEMBER_SUSPENDED' });
                expect(view.head.issueMessage).toBeTruthy();
                expect(view.vacancy).toMatchObject({ headVacant: true, reason: 'HEAD_NOT_EFFECTIVE', invalidAssignments: 1 });
                const after = (await f.as('admin', 'get', '/departments/stats')).body.data;
                expect(after.activeHeads).toBe(before.activeHeads - 1);
                expect(after.withoutHead).toBe(before.withoutHead + 1);
                const vacant = await f.as('admin', 'get', '/departments?leadership=VACANT&limit=100');
                expect(vacant.body.data.items.map((x: any) => x.id)).toContain(d.id);
                // Replacing an ineligible head is possible.
                const replaced = await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.member, previousHeadPosition: 'MEMBER', leadershipVersion: 1 });
                expect(replaced.status).toBe(200);
            } finally {
                await f.models.CompanyMember.updateOne({ _id: oid(ids.workspaceManager) }, { $set: { status: 'ACTIVE' } });
            }
        });

        it('never changes the primary department; makePrimary only when there is none', async () => {
            const home = await createDept();
            const other = await createDept();
            await M.assign(a, f.actors.admin.userId, { departmentId: home.id, companyMemberId: ids.invitedManager, isPrimary: true });
            const refused = await assignHead(other.id, { companyMemberId: ids.invitedManager, leadershipVersion: 0, makePrimary: true });
            expect(refused.status).toBe(409);
            expect(refused.body.code).toBe('PRIMARY_EXISTS');
            const ok = await assignHead(other.id, { companyMemberId: ids.invitedManager, leadershipVersion: 0 });
            expect(ok.status).toBe(201);
            const primary: any = await DepartmentMembership.findOne({ companyMemberId: oid(ids.invitedManager), status: 'ACTIVE', isPrimary: true }).lean();
            expect(String(primary.departmentId)).toBe(home.id);
            // ORG 12: counted in this test's two departments (earlier tests leave other memberships active).
            expect(await DepartmentMembership.countDocuments({ companyMemberId: oid(ids.invitedManager), status: 'ACTIVE', departmentId: { $in: [oid(home.id), oid(other.id)] } })).toBe(2);
        });

        it('lists eligible employees with reasons, server-side search and pagination, without clients', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const page = await f.as('admin', 'get', `/departments/${d.id}/leadership/eligible-members?position=ASSISTANT_HEAD&limit=3`);
            expect(page.status).toBe(200);
            expect(page.body.data.pagination).toMatchObject({ page: 1, limit: 3 });
            expect(page.body.data.items.length).toBeLessThanOrEqual(3);
            const all = await f.as('admin', 'get', `/departments/${d.id}/leadership/eligible-members?position=ASSISTANT_HEAD&limit=100`);
            const byId = new Map(all.body.data.items.map((x: any) => [x.companyMemberId, x]));
            expect(byId.has(ids.client)).toBe(false);
            expect(byId.get(ids.member)).toMatchObject({ eligible: false, eligibility: 'ALREADY_HEAD', positionHere: 'HEAD' });
            expect(byId.get(ids.outsider)).toMatchObject({ eligible: true, willCreateMembership: true });
            for (const item of all.body.data.items) {
                expect(Object.keys(item).sort()).toEqual(['avatar', 'canBecomePrimary', 'companyMemberId', 'designation', 'eligibility', 'eligible', 'leadershipElsewhere', 'message', 'name', 'positionHere', 'primaryDepartment', 'willCreateMembership']);
            }
            const outsiderName: string = (byId.get(ids.outsider) as any).name;
            const search = await f.as('admin', 'get', `/departments/${d.id}/leadership/eligible-members?search=${encodeURIComponent(outsiderName.slice(0, 6))}`);
            expect(search.body.data.items.map((x: any) => x.companyMemberId)).toContain(ids.outsider);
            const regex = await f.as('admin', 'get', `/departments/${d.id}/leadership/eligible-members?search=${encodeURIComponent('(a+)+$')}`);
            expect(regex.status).toBe(200);
        });
    });

    // ── Department lifecycle ─────────────────────────────────────────────────

    describe('department lifecycle', () => {
        it('inactive departments keep leaders, refuse new ones, and allow removal', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            expect((await f.as('admin', 'patch', `/departments/${d.id}/deactivate`, { version: 0 })).status).toBe(200);
            const view = await leadership(d.id);
            expect(view.head.companyMemberId).toBe(ids.member);
            expect(view.actions).toMatchObject({ canAssignHead: false, canAddAssistant: false, canReplaceHead: false, canRemove: true });
            const add = await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 1 });
            expect(add.status).toBe(400);
            expect(add.body.code).toBe('DEPARTMENT_NOT_ACTIVE');
            expect((await f.as('admin', 'delete', `/departments/${d.id}/leadership/${view.head.assignmentId}`, { leadershipVersion: 1 })).status).toBe(200);
        });

        it('archiving is blocked while leaders are assigned, with a leadership blocker', async () => {
            const d = await createDept();
            await addAssistant(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const preview = await f.as('admin', 'get', `/departments/${d.id}/dependencies`);
            expect(preview.body.data.leadership).toMatchObject({ head: null, assistantHeadCount: 1 });
            const res = await f.as('admin', 'delete', `/departments/${d.id}`, { version: 0 });
            expect(res.status).toBe(409);
            expect(res.body.errors.blockers.map((b: any) => b.code)).toEqual(expect.arrayContaining(['ACTIVE_LEADERSHIP', 'ACTIVE_MEMBERSHIPS']));
        });

        it('archived departments have no leadership operations', async () => {
            const d = await createDept();
            expect((await f.as('admin', 'delete', `/departments/${d.id}`, { version: 0 })).status).toBe(200);
            const res = await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('INVALID_STATUS');
        });
    });

    // ── Reads, list, hierarchy, history ──────────────────────────────────────

    describe('reads', () => {
        it('list and hierarchy show the head and assistant count to admins only', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 0 });
            await addAssistant(d.id, { companyMemberId: ids.outsider, leadershipVersion: 1 });
            const list = await f.as('admin', 'get', `/departments?includeLeadership=true&limit=100`);
            const item = list.body.data.items.find((x: any) => x.id === d.id);
            expect(item.leadership).toMatchObject({ head: { companyMemberId: ids.teamLead, effective: true }, assistantHeadCount: 1, headVacant: false });
            expect(item.actions.canManageLeadership).toBe(true);
            const tree = await f.as('admin', 'get', '/departments/hierarchy?includeCounts=true&includeLeadership=true');
            const flat: any[] = [];
            const walk = (nodes: any[]) => nodes.forEach((n) => { flat.push(n); walk(n.children); });
            walk(tree.body.data.roots);
            expect(flat.find((n) => n.id === d.id).leadership).toMatchObject({ assistantHeadCount: 1, headVacant: false });
            const assigned = await f.as('admin', 'get', '/departments?leadership=ASSIGNED&limit=100');
            expect(assigned.body.data.items.map((x: any) => x.id)).toContain(d.id);
            // Non-admins: the parameters are ignored, no leadership is exposed.
            const mine = await f.as('teamLead', 'get', '/departments?includeLeadership=true&leadership=VACANT');
            expect(mine.status).toBe(200);
            for (const x of mine.body.data.items) expect(x.leadership).toBeUndefined();
        });

        it('the leadership timeline names the people and admins, newest first', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0, reason: 'Initial' });
            await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.outsider, previousHeadPosition: 'ASSISTANT_HEAD', leadershipVersion: 1 });
            const res = await f.as('admin', 'get', `/departments/${d.id}/leadership/history`);
            expect(res.status).toBe(200);
            const items = res.body.data.items;
            expect(items).toHaveLength(3);
            expect(items[items.length - 1]).toMatchObject({ action: 'LEADER_ASSIGNED', reason: 'Initial', leadership: { toPosition: 'HEAD' } });
            expect(items[0].leadership.subject.name).toBeTruthy();
            expect(items[0].actor.id).toBe(f.actors.admin.userId);
            for (const x of items) expect(JSON.stringify(x)).not.toMatch(/@/); // no emails
            // The general history shows leadership records too; ORG 2 records have leadership null.
            const all = await f.as('admin', 'get', `/departments/${d.id}/history`);
            expect(all.body.data.items.find((x: any) => x.action === 'CREATED').leadership).toBeNull();
        });

        it('the caller sees their own position in /departments/me', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const me = await f.as('member', 'get', '/departments/me');
            const entry = me.body.data.memberships.find((x: any) => x.department.id === d.id);
            expect(entry.membership).toMatchObject({ organizationalPosition: 'HEAD' });
            expect(entry.membership.positionSince).toBeTruthy();
        });
    });

    // ── Authorization and isolation ──────────────────────────────────────────

    describe('authorization', () => {
        it('refuses every leadership endpoint to non-admins (direct API requests included)', async () => {
            const d = await createDept();
            await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const head = (await leadership(d.id)).head;
            for (const actor of ['member', 'teamLead', 'workspaceManager', 'roleManager', 'client', 'outsider'] as const) {
                const calls = [
                    f.as(actor, 'get', `/departments/${d.id}/leadership`),
                    f.as(actor, 'get', `/departments/${d.id}/leadership/eligible-members`),
                    f.as(actor, 'get', `/departments/${d.id}/leadership/history`),
                    f.as(actor, 'post', `/departments/${d.id}/leadership/head`, { companyMemberId: ids.teamLead, leadershipVersion: 1 }),
                    f.as(actor, 'post', `/departments/${d.id}/leadership/assistants`, { companyMemberId: ids.teamLead, leadershipVersion: 1 }),
                    f.as(actor, 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.teamLead, previousHeadPosition: 'MEMBER', leadershipVersion: 1 }),
                    f.as(actor, 'patch', `/departments/${d.id}/leadership/${head.assignmentId}/position`, { position: 'MEMBER', leadershipVersion: 1 }),
                    f.as(actor, 'delete', `/departments/${d.id}/leadership/${head.assignmentId}`, { leadershipVersion: 1 }),
                ];
                for (const res of await Promise.all(calls)) expect(res.status, `${actor} ${res.req?.method} ${res.req?.path}`).toBe(403);
            }
            expect((await Department.findById(d.id).lean() as any).leadershipVersion).toBe(1);
        });

        it('a department head gets no extra access (no admin, manager, department or module rights)', async () => {
            const d = await createDept();
            const before = (await f.as('outsider', 'get', '/departments/access')).body.data.capabilities;
            await assignHead(d.id, { companyMemberId: ids.outsider, leadershipVersion: 0 });
            const after = (await f.as('outsider', 'get', '/departments/access')).body.data;
            expect(after.capabilities).toEqual(before);
            expect(after.scope).toBe('RELATIONSHIP');
            expect((await f.as('outsider', 'get', '/departments/stats')).status).toBe(403);
            expect((await f.as('outsider', 'post', '/departments', { name: unique('Head made') })).status).toBe(403);
            expect((await f.as('outsider', 'get', '/company/members')).status).toBe(403);
        });

        it('another company cannot read or change this company’s leadership; body fields cannot pick the company', async () => {
            const d = await createDept();
            const tokenB = f.tokenFor({ _id: f.actors.otherAdmin.userId, email: f.actors.otherAdmin.email }, 'COMPANY_ADMIN', f.companyB);
            rollout.setOrganizationFoundationForTests('pilot', [a, String(f.companyB._id)]);
            expect((await f.send(tokenB, 'get', `/departments/${d.id}/leadership`)).status).toBe(404);
            expect((await f.send(tokenB, 'post', `/departments/${d.id}/leadership/head`, { companyMemberId: ids.member, leadershipVersion: 0 })).status).toBe(404);
            const injected = await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0, companyId: String(f.companyB._id) });
            expect(injected.status).toBe(400);
            const actorInjected = await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0, assignedBy: f.actors.member.userId });
            expect(actorInjected.status).toBe(400);
        });

        it('answers 404 for every leadership endpoint while the foundation is off', async () => {
            const d = await createDept();
            rollout.setOrganizationFoundationForTests('off');
            expect((await f.as('admin', 'get', `/departments/${d.id}/leadership`)).status).toBe(404);
            expect((await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 })).status).toBe(404);
        });

        it('validates bodies: unknown positions, missing versions, invalid ids', async () => {
            const d = await createDept();
            expect((await assignHead(d.id, { companyMemberId: ids.member })).status).toBe(400);
            expect((await assignHead(d.id, { companyMemberId: 'nope', leadershipVersion: 0 })).status).toBe(400);
            expect((await f.as('admin', 'patch', `/departments/${d.id}/leadership/${new Types.ObjectId()}/position`, { position: 'CEO', leadershipVersion: 0 })).status).toBe(400);
            expect((await f.as('admin', 'patch', `/departments/${d.id}/leadership/replace`, { companyMemberId: ids.member, previousHeadPosition: 'HEAD', leadershipVersion: 0 })).status).toBe(400);
        });
    });

    // ── Shared contract ──────────────────────────────────────────────────────

    describe('shared contract', () => {
        it('records leadership responses for the web and mobile contract tests', async () => {
            const d = await createDept();
            const assigned = await assignHead(d.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            await addAssistant(d.id, { companyMemberId: ids.outsider, leadershipVersion: 1 });
            const fixture = {
                assigned: assigned.body.data,
                leadership: await leadership(d.id),
                eligible: (await f.as('admin', 'get', `/departments/${d.id}/leadership/eligible-members?limit=5`)).body.data,
                history: (await f.as('admin', 'get', `/departments/${d.id}/leadership/history`)).body.data,
                headExists: (await assignHead(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 2 })).body,
                stale: (await addAssistant(d.id, { companyMemberId: ids.teamLead, leadershipVersion: 0 })).body,
                ineligible: (await assignHead(d.id, { companyMemberId: ids.client, leadershipVersion: 2 })).body,
                forbidden: (await f.as('member', 'get', `/departments/${d.id}/leadership`)).body,
                listItem: (await f.as('admin', 'get', '/departments?includeLeadership=true&limit=100')).body.data.items.find((x: any) => x.id === d.id),
                stats: (await f.as('admin', 'get', '/departments/stats')).body.data,
                // The head's own view (profile card): position and since when.
                me: (await f.as('member', 'get', '/departments/me')).body.data,
            };
            expect(Object.keys(fixture.leadership).sort()).toEqual(['actions', 'assistantHeads', 'department', 'head', 'leadershipVersion', 'maxAssistantHeads', 'previousHeads', 'vacancy']);
            expect(Object.keys(fixture.leadership.head).sort()).toEqual(['assignedAt', 'assignedBy', 'assignmentId', 'avatar', 'companyMemberId', 'designation', 'isPrimary', 'issue', 'issueMessage', 'membershipStartDate', 'name', 'position', 'status', 'version']);
            expect(Object.keys(fixture.leadership.actions).sort()).toEqual(['canAddAssistant', 'canAssignHead', 'canChangePositions', 'canRemove', 'canReplaceHead']);
            expect(fixture.headExists.code).toBe('HEAD_EXISTS');
            expect(fixture.stale.code).toBe('VERSION_CONFLICT');
            expect(fixture.ineligible.code).toBe('MEMBER_NOT_ELIGIBLE');
            expect(Object.keys(fixture.listItem.leadership).sort()).toEqual(['assistantHeadCount', 'head', 'headVacant', 'invalidAssignments']);
            if (process.env.ORG_LEADERSHIP_FIXTURE) {
                const { writeFileSync } = await import('node:fs');
                for (const target of process.env.ORG_LEADERSHIP_FIXTURE.split(';').filter(Boolean)) writeFileSync(target, JSON.stringify(fixture, null, 2));
            }
        });
    });
});
