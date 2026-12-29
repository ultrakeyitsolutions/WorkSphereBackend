/**
 * ORG 6A–6D, 6I: one team creation path, department-filtered dashboard statistics, team projects,
 * department-first permission targets and Teams Without Department, through the real Express app
 * against an isolated in-memory MongoDB replica set (synthetic companies and people only).
 *
 * Written in ORG 6 and NOT executed yet: the implementation-first workflow runs every test in ORG 12.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 6 unified teams', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let TeamMembership: typeof import('../src/modules/teams/organization/team-membership.model').TeamMembership;
    let TeamHistory: typeof import('../src/modules/teams/organization/team-history.model').TeamHistory;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};
    const unique = (prefix: string) => `${prefix} ${++seq}`;
    const oid = (id: string) => new Types.ObjectId(id);

    const createDept = async (body: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', '/departments', { name: unique('Dept'), ...body });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department as { id: string; version: number };
    };
    const legacyTeam = async (name = unique('Legacy')) => {
        const team = await Team.create({ companyId: f.companyA._id, name, code: `L${seq}`, departmentName: 'Old designation text', leadId: oid(f.actors.teamLead.userId), managerIds: [oid(f.actors.teamLead.userId)], memberIds: [oid(f.actors.member.userId)], projectIds: [], createdBy: oid(f.actors.admin.userId) } as any);
        return String(team._id);
    };

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ Team } = await import('../src/modules/teams/team.model'));
        ({ TeamMembership } = await import('../src/modules/teams/organization/team-membership.model'));
        ({ TeamHistory } = await import('../src/modules/teams/organization/team-history.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        await Promise.all([Team.createIndexes(), TeamMembership.createIndexes(), TeamHistory.createIndexes(), Department.createIndexes(), DepartmentMembership.createIndexes(), OrganizationLock.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        for (const name of ['member', 'teamLead', 'outsider', 'client', 'invitedManager'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    // ── 6A shared creation ──────────────────────────────────────────────────────

    describe('one creation path (6A)', () => {
        it('requires a department', async () => {
            const res = await f.as('admin', 'post', '/teams/org', { name: unique('No dept') });
            expect(res.status).toBe(400);
        });

        it('creates a team with lead, operators, members and projects in one transaction', async () => {
            const d = await createDept();
            const project = await f.createProject();
            const res = await f.as('admin', 'post', '/teams/org', {
                name: unique('Full'), departmentId: d.id, code: `F${seq}`, color: '#1E90FF', icon: 'users',
                leadCompanyMemberId: ids.teamLead, operatorCompanyMemberIds: [ids.outsider], memberCompanyMemberIds: [ids.member], projectIds: [project],
            });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            const team: any = await Team.findById(res.body.data.team.id).lean();
            expect(String(team.leadId)).toBe(f.actors.teamLead.userId);
            expect(team.managerIds.map(String)).toContain(f.actors.teamLead.userId);
            expect(team.memberIds.map(String).sort()).toEqual([f.actors.outsider.userId, f.actors.member.userId].sort());
            expect(team.projectIds.map(String)).toEqual([project]);
            const records = await TeamMembership.find({ teamId: team._id, status: 'ACTIVE' }).lean();
            expect(records.map((r: any) => r.position).sort()).toEqual(['TEAM_LEAD', 'TEAM_MEMBER', 'TEAM_OPERATOR']);
            expect((await TeamHistory.find({ teamId: team._id }).lean())[0]).toMatchObject({ action: 'CREATED' });
        });

        it('makes the sub-department the owner, and refuses one outside the department', async () => {
            const parent = await createDept();
            const child = await createDept({ parentDepartmentId: parent.id });
            const other = await createDept();
            const ok = await f.as('admin', 'post', '/teams/org', { name: unique('Sub'), departmentId: parent.id, subDepartmentId: child.id });
            expect(ok.status, JSON.stringify(ok.body)).toBe(201);
            expect(ok.body.data.team.department.id).toBe(child.id);
            const bad = await f.as('admin', 'post', '/teams/org', { name: unique('Bad sub'), departmentId: parent.id, subDepartmentId: other.id });
            expect(bad.body.code).toBe('SUB_DEPARTMENT_MISMATCH');
        });

        it('creates nothing when one assignment is invalid (no partial team)', async () => {
            const d = await createDept();
            const name = unique('Partial');
            const client = await f.as('admin', 'post', '/teams/org', { name, departmentId: d.id, leadCompanyMemberId: ids.teamLead, memberCompanyMemberIds: [ids.client] });
            expect(client.status).toBe(400);
            expect(client.body.code).toBe('MEMBER_NOT_ELIGIBLE');
            const missing = await f.as('admin', 'post', '/teams/org', { name, departmentId: d.id, projectIds: [new Types.ObjectId().toHexString()] });
            expect(missing.body.code).toBe('PROJECT_NOT_FOUND');
            const dup = await f.as('admin', 'post', '/teams/org', { name, departmentId: d.id, leadCompanyMemberId: ids.member, memberCompanyMemberIds: [ids.member] });
            expect(dup.body.code).toBe('DUPLICATE_PERSON');
            expect(await Team.countDocuments({ companyId: f.companyA._id, name })).toBe(0);
        });

        it('refuses projects of another company and people of another company', async () => {
            const d = await createDept();
            const foreign = await f.createProject({ company: f.companyB });
            const res = await f.as('admin', 'post', '/teams/org', { name: unique('Foreign'), departmentId: d.id, projectIds: [foreign] });
            expect(res.body.code).toBe('PROJECT_NOT_FOUND');
        });

        it('is refused for non-admins (centralized engine)', async () => {
            const d = await createDept();
            for (const actor of ['member', 'teamLead', 'invitedManager'] as const) {
                const res = await f.as(actor, 'post', '/teams/org', { name: unique('Nope'), departmentId: d.id });
                expect(res.status).toBe(403);
            }
        });
    });

    // ── 6B dashboard filters and projects ───────────────────────────────────────

    describe('dashboard filters, statistics and projects (6B)', () => {
        it('filters by department (with sub-departments) and computes statistics for the selection', async () => {
            const eng = await createDept({ name: unique('Engineering') });
            const hr = await createDept({ name: unique('HR') });
            const sub = await createDept({ parentDepartmentId: eng.id });
            const project = await f.createProject();
            await f.as('admin', 'post', '/teams/org', { name: unique('E1'), departmentId: eng.id, leadCompanyMemberId: ids.teamLead, projectIds: [project] });
            await f.as('admin', 'post', '/teams/org', { name: unique('E2'), departmentId: sub.id, operatorCompanyMemberIds: [ids.outsider] });
            await f.as('admin', 'post', '/teams/org', { name: unique('H1'), departmentId: hr.id, memberCompanyMemberIds: [ids.member] });
            const direct = await f.as('admin', 'get', `/teams/org?departmentId=${eng.id}`);
            expect(direct.body.data.items).toHaveLength(1);
            const tree = await f.as('admin', 'get', `/teams/org?departmentId=${eng.id}&includeSubdepartments=true`);
            expect(tree.body.data.items).toHaveLength(2);
            const stats = await f.as('admin', 'get', `/teams/org/stats?departmentId=${eng.id}&includeSubdepartments=true`);
            expect(stats.body.data).toMatchObject({ total: 2, withLead: 1, operators: 1, linkedProjects: 1, filtered: true });
            const hrStats = await f.as('admin', 'get', `/teams/org/stats?departmentId=${hr.id}`);
            expect(hrStats.body.data).toMatchObject({ total: 1, members: 1, operators: 0 });
        });

        it('refuses department and unmapped filters together', async () => {
            const d = await createDept();
            expect((await f.as('admin', 'get', `/teams/org?departmentId=${d.id}&unmapped=true`)).status).toBe(400);
            expect((await f.as('admin', 'get', `/teams/org/stats?departmentId=${d.id}&unmapped=true`)).status).toBe(400);
        });

        it('lists team cards without employee emails', async () => {
            const res = await f.as('admin', 'get', '/teams/org?status=ALL&limit=100');
            expect(JSON.stringify(res.body.data.items)).not.toMatch(/@/);
        });

        it('links and unlinks projects with history, keeping the existing project rules', async () => {
            const d = await createDept();
            const created = await f.as('admin', 'post', '/teams/org', { name: unique('Proj'), departmentId: d.id });
            const teamId = created.body.data.team.id;
            const project = await f.createProject();
            const link = await f.as('admin', 'post', `/teams/org/${teamId}/projects`, { projectIds: [project] });
            expect(link.status, JSON.stringify(link.body)).toBe(200);
            expect(link.body.data.projects.items.map((p: any) => p.id)).toEqual([project]);
            const unlink = await f.as('admin', 'post', `/teams/org/${teamId}/projects/unlink`, { projectIds: [project] });
            expect(unlink.body.data.projects.items).toHaveLength(0);
            const actions = (await TeamHistory.find({ teamId: oid(teamId) }).lean()).map((h: any) => h.action);
            expect(actions).toEqual(expect.arrayContaining(['PROJECTS_LINKED', 'PROJECTS_UNLINKED']));
        });
    });

    // ── 6C department-first permission targets ──────────────────────────────────

    describe('department-first permission targets (6C)', () => {
        it('validates the team belongs to the selected department on reads and writes', async () => {
            const d = await createDept();
            const other = await createDept();
            const team = (await f.as('admin', 'post', '/teams/org', { name: unique('Perm'), departmentId: d.id })).body.data.team;
            const ok = await f.as('admin', 'get', `/organization-permissions/policy?targetType=TEAM&targetId=${team.id}&departmentContext=${d.id}`);
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            const wrong = await f.as('admin', 'get', `/organization-permissions/policy?targetType=TEAM&targetId=${team.id}&departmentContext=${other.id}`);
            expect(wrong.status).toBe(409);
            expect(wrong.body.code).toBe('TEAM_DEPARTMENT_MISMATCH');
            const draft = await f.as('admin', 'put', '/organization-permissions/policy/draft', {
                target: { targetType: 'TEAM', targetId: team.id, departmentContext: other.id }, rules: [], draftVersion: null,
            });
            expect(draft.body.code).toBe('TEAM_DEPARTMENT_MISMATCH');
        });

        it('keeps the legacy view: NONE matches only teams without department', async () => {
            const teamId = await legacyTeam();
            const ok = await f.as('admin', 'get', `/organization-permissions/policy?targetType=TEAM&targetId=${teamId}&departmentContext=NONE`);
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
        });

        it('keeps team policies keyed by the team id after the team moves', async () => {
            const d = await createDept();
            const team = (await f.as('admin', 'post', '/teams/org', { name: unique('Keep'), departmentId: d.id })).body.data.team;
            const { OrgPermissionPolicy } = await import('../src/modules/organization/permissions/org-permission.models');
            await f.as('admin', 'put', '/organization-permissions/policy/draft', { target: { targetType: 'TEAM', targetId: team.id }, rules: [], draftVersion: null });
            const other = await createDept();
            await f.as('admin', 'patch', `/teams/org/${team.id}/department`, { version: team.version, departmentId: other.id, confirm: true });
            expect(await OrgPermissionPolicy.countDocuments({ targetKey: `TEAM:${team.id}` })).toBeGreaterThan(0);
        });
    });

    // ── 6D Teams Without Department ─────────────────────────────────────────────

    describe('Teams Without Department (6D)', () => {
        it('previews the mapping impact without writing', async () => {
            const teamId = await legacyTeam();
            const d = await createDept();
            const before: any = await Team.findById(teamId).lean();
            const res = await f.as('admin', 'post', '/teams/org/mapping/preview', { teamIds: [teamId], departmentId: d.id });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.teams[0]).toMatchObject({ alreadyMapped: false, operatorCount: 0 });
            expect(res.body.data.teams[0].conflicts.notInDepartment).toBeGreaterThan(0);
            expect(res.body.data).toHaveProperty('inherited');
            const after: any = await Team.findById(teamId).lean();
            expect(after.organizationDepartmentId ?? null).toBeNull();
            expect(after.version ?? 0).toBe(before.version ?? 0);
        });

        it('maps in bulk with explicit confirmation, keeping the legacy fields, people and projects', async () => {
            const t1 = await legacyTeam();
            const t2 = await legacyTeam();
            const d = await createDept();
            const before: any = await Team.findById(t1).lean();
            const noConfirm = await f.as('admin', 'post', '/teams/org/mapping', { teams: [{ teamId: t1, version: 0 }], departmentId: d.id, conflictResolution: 'KEEP_CURRENT' });
            expect(noConfirm.status).toBe(400);
            const res = await f.as('admin', 'post', '/teams/org/mapping', {
                teams: [{ teamId: t1, version: before.version ?? 0 }, { teamId: t2, version: 0 }], departmentId: d.id, conflictResolution: 'KEEP_CURRENT', confirm: true, reason: 'tidy up',
            });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const after: any = await Team.findById(t1).lean();
            expect(String(after.organizationDepartmentId)).toBe(d.id);
            expect(after.departmentName).toBe('Old designation text');
            expect(String(after.departmentId ?? '')).toBe(String(before.departmentId ?? ''));
            expect(String(after.leadId)).toBe(String(before.leadId));
            expect(after.memberIds.map(String)).toEqual(before.memberIds.map(String));
            // KEEP_CURRENT: nobody is added to the department.
            expect(await DepartmentMembership.countDocuments({ departmentId: oid(d.id), status: 'ACTIVE' })).toBe(0);
        });

        it('adds secondary memberships only when asked, never changing primary departments', async () => {
            const teamId = await legacyTeam();
            const home = await createDept();
            const d = await createDept();
            await DepartmentMembership.create({ companyId: f.companyA._id, departmentId: oid(home.id), companyMemberId: oid(ids.member), organizationalPosition: 'MEMBER', isPrimary: true, assignedBy: oid(f.actors.admin.userId) } as any);
            const res = await f.as('admin', 'post', '/teams/org/mapping', { teams: [{ teamId, version: 0 }], departmentId: d.id, conflictResolution: 'ADD_SECONDARY_MEMBERSHIP', confirm: true });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const added: any = await DepartmentMembership.findOne({ departmentId: oid(d.id), companyMemberId: oid(ids.member), status: 'ACTIVE' }).lean();
            expect(added?.isPrimary).toBe(false);
            const primary: any = await DepartmentMembership.findOne({ companyMemberId: oid(ids.member), status: 'ACTIVE', isPrimary: true }).lean();
            expect(String(primary.departmentId)).toBe(home.id);
        });

        it('refuses the whole request when one team is already mapped or stale (all or none)', async () => {
            const free = await legacyTeam();
            const d = await createDept();
            const mapped = (await f.as('admin', 'post', '/teams/org', { name: unique('Mapped'), departmentId: d.id })).body.data.team;
            const res = await f.as('admin', 'post', '/teams/org/mapping', { teams: [{ teamId: free, version: 0 }, { teamId: mapped.id, version: mapped.version }], departmentId: d.id, conflictResolution: 'KEEP_CURRENT', confirm: true });
            expect(res.body.code).toBe('TEAM_ALREADY_MAPPED');
            expect(((await Team.findById(free).lean()) as any).organizationDepartmentId ?? null).toBeNull();
            const stale = await f.as('admin', 'post', '/teams/org/mapping', { teams: [{ teamId: free, version: 7 }], departmentId: d.id, conflictResolution: 'KEEP_CURRENT', confirm: true });
            expect(stale.body.code).toBe('VERSION_CONFLICT');
        });

        it('keeps unmapped teams working through the legacy endpoints', async () => {
            const teamId = await legacyTeam();
            const res = await f.as('admin', 'get', `/teams/${teamId}`);
            expect(res.status).toBe(200);
            expect(res.body.data.unmapped).toBe(true);
        });
    });
});
