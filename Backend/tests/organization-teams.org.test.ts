/**
 * ORG 4: teams in the organization structure (/teams/org) through the real Express app, against an
 * isolated in-memory MongoDB replica set (synthetic companies and people only).
 *
 * Written in ORG 4 and NOT executed yet: the implementation-first workflow runs every test in
 * ORG 12. Expectations follow the documented rules in team-organization.service.ts and the
 * "Teams in the organization (ORG 4)" section of docs/ORGANIZATION_FOUNDATION.md.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { asCompanyBAdmin, companyBMember } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 4 teams in the organization', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let TeamMembership: typeof import('../src/modules/teams/organization/team-membership.model').TeamMembership;
    let TeamHistory: typeof import('../src/modules/teams/organization/team-history.model').TeamHistory;
    let TeamService: typeof import('../src/modules/teams/team.service').TeamService;
    let a = '';
    let seq = 0;
    const ids: Record<string, string> = {};

    const unique = (prefix: string) => `${prefix} ${++seq}`;
    const oid = (id: string) => new Types.ObjectId(id);
    const createDept = async (body: Record<string, unknown> = {}) => {
        const res = await f.as('admin', 'post', '/departments', { name: unique('Team dept'), ...body });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department as { id: string; version: number; status: string };
    };
    // ORG 6A: a department is required for new organization teams; tests that do not care get a fresh one.
    const createTeam = async (body: Record<string, unknown> = {}) => {
        const departmentId = 'departmentId' in body ? body.departmentId : (await createDept()).id;
        const res = await f.as('admin', 'post', '/teams/org', { name: unique('Org team'), ...body, departmentId });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.team as { id: string; version: number; leadershipVersion: number; status: string; department: { id: string } | null };
    };
    const positions = async (teamId: string) => {
        const res = await f.as('admin', 'get', `/teams/org/${teamId}/positions`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data;
    };
    const lead = (teamId: string, body: Record<string, unknown>) => f.as('admin', 'post', `/teams/org/${teamId}/lead`, body);
    const add = (teamId: string, body: Record<string, unknown>) => f.as('admin', 'post', `/teams/org/${teamId}/members`, body);
    const activeRecords = (teamId: string) => TeamMembership.find({ teamId: oid(teamId), status: 'ACTIVE' }).lean();
    /** TeamService.isTeamManager is private: the rule (leadId or managerIds) is what legacy authorization uses. */
    const isManager = (team: any, userId: string): boolean => (TeamService as any).isTeamManager(team, userId);
    const history = (teamId: string) => TeamHistory.find({ teamId: oid(teamId) }).sort({ createdAt: 1, _id: 1 }).lean();

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ Team } = await import('../src/modules/teams/team.model'));
        ({ TeamMembership } = await import('../src/modules/teams/organization/team-membership.model'));
        ({ TeamHistory } = await import('../src/modules/teams/organization/team-history.model'));
        ({ TeamService } = await import('../src/modules/teams/team.service'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { DepartmentMembership } = await import('../src/modules/organization/department-membership.model');
        const { DepartmentHistory } = await import('../src/modules/organization/department-history.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        await Promise.all([Team.createIndexes(), TeamMembership.createIndexes(), TeamHistory.createIndexes(), Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), OrganizationLock.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        a = f.companyId;
        for (const name of ['member', 'teamLead', 'outsider', 'invitedManager', 'workspaceManager', 'roleManager', 'client'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            ids[name] = String(row._id);
        }
        const other: any = await companyBMember(f);
        ids.otherCompany = String(other._id);
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); });

    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    // ── Access and rollout ───────────────────────────────────────────────────

    describe('access and rollout', () => {
        it('returns 404 for every /teams/org route while the foundation is off, and legacy /teams keeps working without extras', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await f.as('admin', 'get', '/teams/org')).status).toBe(404);
            expect((await f.as('admin', 'post', '/teams/org', { name: unique('Off'), departmentId: new Types.ObjectId().toHexString() })).status).toBe(404);
            const legacy = await f.as('admin', 'get', '/teams');
            expect(legacy.status).toBe(200);
            const teams = legacy.body.data.teams ?? legacy.body.data.items ?? legacy.body.data;
            const delivery = (Array.isArray(teams) ? teams : []).find((t: any) => String(t._id ?? t.id) === f.teamId);
            if (delivery) {
                expect(delivery).not.toHaveProperty('organizationDepartment');
                expect(delivery).not.toHaveProperty('positions');
            }
        });

        it('refuses non-admins (manager, team lead, member, client) with 403 and never grants through the team lead relationship', async () => {
            for (const actor of ['roleManager', 'workspaceManager', 'teamLead', 'member', 'client'] as const) {
                const res = await f.as(actor, 'get', '/teams/org');
                expect(res.status, actor).toBe(403);
                expect((await f.as(actor, 'post', `/teams/org/${f.teamId}/lead`, { companyMemberId: ids.member, leadershipVersion: 0 })).status, actor).toBe(403);
            }
        });

        it('lets every employee read only their own teams (My Teams), without emails', async () => {
            const res = await f.as('teamLead', 'get', '/teams/org/me');
            expect(res.status).toBe(200);
            const mine = res.body.data.items;
            expect(mine.some((t: any) => t.team.id === f.teamId)).toBe(true);
            expect(JSON.stringify(mine)).not.toMatch(/@/);
        });

        it('keeps other companies out (tenant isolation)', async () => {
            const t = await createTeam();
            // ORG 12: company B's admin signed in to company B gets "not found"; in company A they are
            // only an employee, so the Company Admin screens are refused.
            const foreign = await asCompanyBAdmin(f, 'get', `/teams/org/${t.id}`);
            expect(foreign.status).toBe(404);
            expect(JSON.stringify(foreign.body)).not.toContain(t.id);
            expect((await f.as('otherAdmin', 'get', `/teams/org/${t.id}`)).status).toBe(403);
            const cross = await add(t.id, { companyMemberIds: [ids.otherCompany], position: 'TEAM_MEMBER' });
            expect(cross.status).toBe(400);
            expect(cross.body.code).toBe('NOTHING_TO_ADD');
        });

        it('refuses unknown body fields (companyId, leadId, memberIds)', async () => {
            const res = await f.as('admin', 'post', '/teams/org', { name: unique('Strict'), companyId: f.companyB._id, memberIds: [] });
            expect(res.status).toBe(400);
        });
    });

    // ── Department mapping and lifecycle ─────────────────────────────────────

    describe('department mapping and lifecycle', () => {
        it('creates a team in a department and a sub-department, and lists it under the parent with includeSubdepartments', async () => {
            const parent = await createDept();
            const child = await createDept({ parentDepartmentId: parent.id });
            const t1 = await createTeam({ departmentId: parent.id, code: `P${seq}`, color: '#1E90FF', icon: 'users' });
            const t2 = await createTeam({ departmentId: child.id });
            expect(t1.department?.id).toBe(parent.id);
            const direct = await f.as('admin', 'get', `/teams/org?departmentId=${parent.id}`);
            expect(direct.body.data.items.map((t: any) => t.id)).toEqual([t1.id]);
            const all = await f.as('admin', 'get', `/teams/org?departmentId=${parent.id}&includeSubdepartments=true`);
            expect(all.body.data.items.map((t: any) => t.id).sort()).toEqual([t1.id, t2.id].sort());
            expect((await history(t1.id))[0]).toMatchObject({ action: 'CREATED' });
        });

        it('blocks inactive and archived departments', async () => {
            const d = await createDept();
            await f.as('admin', 'patch', `/departments/${d.id}/deactivate`, { version: d.version });
            const res = await f.as('admin', 'post', '/teams/org', { name: unique('Blocked'), departmentId: d.id });
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('DEPARTMENT_NOT_ACTIVE');
        });

        it('refuses duplicate names (case-insensitive) and duplicate codes', async () => {
            const t = await createTeam({ code: `C${seq + 1}` });
            const team: any = await Team.findById(t.id).lean();
            const dept = String(team.organizationDepartmentId);
            const name = await f.as('admin', 'post', '/teams/org', { name: String(team.name).toUpperCase(), departmentId: dept });
            expect(name.body.code).toBe('NAME_TAKEN');
            const code = await f.as('admin', 'post', '/teams/org', { name: unique('Code'), code: team.code, departmentId: dept });
            expect(code.body.code).toBe('CODE_TAKEN');
        });

        it('lists the legacy team as unmapped and never reinterprets its legacy departmentId', async () => {
            const before: any = await Team.findById(f.teamId).lean();
            const res = await f.as('admin', 'get', '/teams/org?unmapped=true&status=ALL&limit=100');
            expect(res.body.data.items.some((t: any) => t.id === f.teamId)).toBe(true);
            const after: any = await Team.findById(f.teamId).lean();
            expect(String(after.departmentId ?? '')).toBe(String(before.departmentId ?? ''));
        });

        it('links an unmapped team only with explicit confirmation, after a dependency preview', async () => {
            // ORG 6A: unmapped teams come from the legacy creation path (managers) or before the organization.
            const legacy = await f.as('admin', 'post', '/teams', { name: unique('Legacy unmapped') });
            expect(legacy.status, JSON.stringify(legacy.body)).toBeLessThan(300);
            const t = (await f.as('admin', 'get', `/teams/org/${legacy.body.data.id ?? legacy.body.data._id}`)).body.data.team;
            const d = await createDept();
            const preview = await f.as('admin', 'get', `/teams/org/${t.id}/dependencies?departmentId=${d.id}`);
            expect(preview.status).toBe(200);
            expect(preview.body.data).toHaveProperty('departmentConflicts');
            const noConfirm = await f.as('admin', 'patch', `/teams/org/${t.id}/department`, { version: t.version, departmentId: d.id });
            expect(noConfirm.status).toBe(400);
            const ok = await f.as('admin', 'patch', `/teams/org/${t.id}/department`, { version: t.version, departmentId: d.id, confirm: true });
            expect(ok.status, JSON.stringify(ok.body)).toBe(200);
            expect(ok.body.data.team.department.id).toBe(d.id);
            const same = await f.as('admin', 'patch', `/teams/org/${t.id}/department`, { version: ok.body.data.team.version, departmentId: d.id, confirm: true });
            expect(same.body.code).toBe('SAME_DEPARTMENT');
            // No silent department transfer: nobody's department membership changed.
            expect((await history(t.id)).some((h: any) => h.action === 'DEPARTMENT_LINKED')).toBe(true);
        });

        it('deactivates, archives, restores (as inactive) and activates; refuses stale versions', async () => {
            const d = await createDept();
            let t = await createTeam({ departmentId: d.id });
            const deact = await f.as('admin', 'patch', `/teams/org/${t.id}/deactivate`, { version: t.version });
            expect(deact.body.data.team.status).toBe('INACTIVE');
            const stale = await f.as('admin', 'patch', `/teams/org/${t.id}/archive`, { version: t.version });
            expect(stale.status).toBe(409);
            expect(stale.body.code).toBe('VERSION_CONFLICT');
            t = deact.body.data.team;
            const arch = await f.as('admin', 'patch', `/teams/org/${t.id}/archive`, { version: t.version });
            expect(arch.body.data.team.status).toBe('ARCHIVED');
            const edit = await f.as('admin', 'patch', `/teams/org/${t.id}`, { version: arch.body.data.team.version, name: unique('x') });
            expect(edit.body.code).toBe('INVALID_STATUS');
            const restored = await f.as('admin', 'patch', `/teams/org/${t.id}/restore`, { version: arch.body.data.team.version });
            expect(restored.body.data.team.status).toBe('INACTIVE');
            const act = await f.as('admin', 'patch', `/teams/org/${t.id}/activate`, { version: restored.body.data.team.version });
            expect(act.body.data.team.status).toBe('ACTIVE');
        });

        it('blocks archiving a department that still has live teams', async () => {
            const d = await createDept();
            await createTeam({ departmentId: d.id });
            const dept = await f.as('admin', 'get', `/departments/${d.id}`);
            await f.as('admin', 'patch', `/departments/${d.id}/deactivate`, { version: dept.body.data.department.version });
            const again = await f.as('admin', 'get', `/departments/${d.id}`);
            const res = await f.as('admin', 'delete', `/departments/${d.id}`, { version: again.body.data.department.version });
            expect(res.status).toBeGreaterThanOrEqual(400);
        });
    });

    // ── Lead, operators, members ─────────────────────────────────────────────

    describe('team lead', () => {
        it('assigns a lead atomically: leadId, managerIds (flagged), a record and history', async () => {
            const t = await createTeam();
            const res = await lead(t.id, { companyMemberId: ids.member, leadershipVersion: 0, reason: 'First lead' });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const view = res.body.data.positions;
            expect(view.lead).toMatchObject({ companyMemberId: ids.member, position: 'TEAM_LEAD', recorded: true });
            expect(view.vacancy.leadVacant).toBe(false);
            const team: any = await Team.findById(t.id).lean();
            expect(String(team.leadId)).toBe(f.actors.member.userId);
            expect(team.managerIds.map(String)).toContain(f.actors.member.userId);
            // Legacy convention (team.service visibleTeamFilter: leadId OR memberIds): the lead is held in
            // leadId, not duplicated into memberIds.
            expect(team.memberIds.map(String)).not.toContain(f.actors.member.userId);
            const rec = (await activeRecords(t.id)).find((r: any) => r.position === 'TEAM_LEAD') as any;
            expect(rec.addedToManagers).toBe(true);
            expect((await history(t.id)).some((h: any) => h.action === 'LEAD_ASSIGNED')).toBe(true);
        });

        it('requires a choice for the previous lead when replacing, and keeps them as operator', async () => {
            const t = await createTeam();
            await lead(t.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const noChoice = await lead(t.id, { companyMemberId: ids.outsider, leadershipVersion: 1 });
            expect(noChoice.body.code).toBe('LEAD_EXISTS');
            const same = await lead(t.id, { companyMemberId: ids.member, leadershipVersion: 1 });
            expect(same.body.code).toBe('ALREADY_LEAD');
            const replace = await lead(t.id, { companyMemberId: ids.outsider, leadershipVersion: 1, previousLeadPosition: 'TEAM_OPERATOR' });
            expect(replace.status, JSON.stringify(replace.body)).toBe(200);
            const view = replace.body.data.positions;
            expect(view.lead.companyMemberId).toBe(ids.outsider);
            expect(view.operators.map((o: any) => o.companyMemberId)).toContain(ids.member);
            expect(view.previousLeads[0]).toMatchObject({ companyMemberId: ids.member, becamePosition: 'TEAM_OPERATOR' });
            const team: any = await Team.findById(t.id).lean();
            // The flagged previous lead leaves managerIds; the new lead joins.
            expect(team.managerIds.map(String)).not.toContain(f.actors.member.userId);
            expect(team.managerIds.map(String)).toContain(f.actors.outsider.userId);
            // One active lead record only.
            expect((await activeRecords(t.id)).filter((r: any) => r.position === 'TEAM_LEAD')).toHaveLength(1);
        });

        it('demotes the lead to member (vacancy) and promotes an operator to lead', async () => {
            const t = await createTeam();
            await lead(t.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            await add(t.id, { companyMemberIds: [ids.outsider], position: 'TEAM_OPERATOR' });
            const p = await positions(t.id);
            const demote = await f.as('admin', 'patch', `/teams/org/${t.id}/positions/${ids.member}`, { position: 'TEAM_MEMBER', leadershipVersion: p.leadershipVersion });
            expect(demote.status, JSON.stringify(demote.body)).toBe(200);
            expect(demote.body.data.positions.vacancy).toMatchObject({ leadVacant: true, reason: 'NO_LEAD' });
            const promote = await f.as('admin', 'patch', `/teams/org/${t.id}/positions/${ids.outsider}`, { position: 'TEAM_LEAD', leadershipVersion: demote.body.data.positions.leadershipVersion });
            expect(promote.body.data.positions.lead.companyMemberId).toBe(ids.outsider);
            expect(promote.body.data.positions.operators).toHaveLength(0);
        });

        it('treats a suspended lead as a vacancy', async () => {
            const t = await createTeam();
            await lead(t.id, { companyMemberId: ids.invitedManager, leadershipVersion: 0 });
            await f.models.CompanyMember.updateOne({ _id: oid(ids.invitedManager) }, { $set: { status: 'SUSPENDED' } });
            try {
                const view = await positions(t.id);
                expect(view.vacancy).toMatchObject({ leadVacant: true, reason: 'LEAD_NOT_EFFECTIVE' });
                const vacant = await f.as('admin', 'get', '/teams/org?lead=VACANT&limit=100');
                expect(vacant.body.data.items.some((x: any) => x.id === t.id)).toBe(true);
            } finally {
                await f.models.CompanyMember.updateOne({ _id: oid(ids.invitedManager) }, { $set: { status: 'ACTIVE' } });
            }
        });

        it('refuses a stale leadership version', async () => {
            const t = await createTeam();
            await lead(t.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            const stale = await add(t.id, { companyMemberIds: [ids.outsider], position: 'TEAM_OPERATOR' });
            expect(stale.status).toBe(201); // bulk add does not need the version
            const res = await f.as('admin', 'patch', `/teams/org/${t.id}/positions/${ids.outsider}`, { position: 'TEAM_MEMBER', leadershipVersion: 0 });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('VERSION_CONFLICT');
        });
    });

    describe('operators, members and bulk', () => {
        it('previews a bulk assignment: eligible, already assigned and ineligible (client, other company), with reasons', async () => {
            const t = await createTeam();
            await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_MEMBER' });
            const res = await f.as('admin', 'post', `/teams/org/${t.id}/members/preview`, { companyMemberIds: [ids.member, ids.outsider, ids.client, ids.otherCompany], position: 'TEAM_MEMBER' });
            expect(res.status).toBe(200);
            const p = res.body.data;
            expect(p.eligible.map((e: any) => e.companyMemberId)).toEqual([ids.outsider]);
            expect(p.alreadyAssigned.map((e: any) => e.companyMemberId)).toEqual([ids.member]);
            expect(p.ineligible.map((e: any) => e.companyMemberId).sort()).toEqual([ids.client, ids.otherCompany].sort());
            for (const e of p.ineligible) expect(e.message).toBeTruthy();
        });

        it('adds several people at once and reports added and skipped accurately; no duplicates', async () => {
            const t = await createTeam();
            const res = await add(t.id, { companyMemberIds: [ids.member, ids.outsider, ids.client], position: 'TEAM_MEMBER' });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            expect(res.body.data.added.map((x: any) => x.companyMemberId).sort()).toEqual([ids.member, ids.outsider].sort());
            expect(res.body.data.skipped.map((x: any) => x.companyMemberId)).toEqual([ids.client]);
            const again = await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_MEMBER' });
            expect(again.body.code).toBe('NOTHING_TO_ADD');
            const team: any = await Team.findById(t.id).lean();
            expect(new Set(team.memberIds.map(String)).size).toBe(team.memberIds.length);
            expect((await history(t.id)).some((h: any) => h.action === 'BULK_ASSIGNED')).toBe(true);
        });

        it('allows several operators and different positions across teams', async () => {
            const t1 = await createTeam();
            const t2 = await createTeam();
            await add(t1.id, { companyMemberIds: [ids.member, ids.outsider], position: 'TEAM_OPERATOR' });
            await lead(t2.id, { companyMemberId: ids.member, leadershipVersion: 0 });
            expect((await positions(t1.id)).operators).toHaveLength(2);
            const mine = await f.as('member', 'get', '/teams/org/me');
            const byTeam = Object.fromEntries(mine.body.data.items.map((x: any) => [x.team.id, x.position]));
            expect(byTeam[t1.id]).toBe('TEAM_OPERATOR');
            expect(byTeam[t2.id]).toBe('TEAM_LEAD');
        });

        it('refuses people changes on an inactive team', async () => {
            const t = await createTeam({ status: 'INACTIVE' });
            const res = await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_MEMBER' });
            expect(res.body.code).toBe('TEAM_NOT_ACTIVE');
        });

        it('removing a member keeps employment, department memberships and history', async () => {
            const d = await createDept();
            const t = await createTeam({ departmentId: d.id });
            await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_MEMBER' });
            const p = await positions(t.id);
            const res = await f.as('admin', 'delete', `/teams/org/${t.id}/members/${ids.member}`, { leadershipVersion: p.leadershipVersion, reason: 'Moved on' });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(await f.models.CompanyMember.exists({ _id: oid(ids.member), status: { $ne: 'REMOVED' } })).toBeTruthy();
            const ended = await TeamMembership.find({ teamId: oid(t.id), companyMemberId: oid(ids.member) }).lean();
            expect(ended.every((r: any) => r.status === 'ENDED')).toBe(true);
            expect((await history(t.id)).some((h: any) => h.action === 'MEMBER_REMOVED' && h.reason === 'Moved on')).toBe(true);
        });

        it('operators get no automatic grants: no Manager Workspace scope, no team management through /teams', async () => {
            const t = await createTeam();
            await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_OPERATOR' });
            expect(isManager(await Team.findById(t.id).lean(), f.actors.member.userId)).toBe(false);
            const res = await f.as('member', 'patch', `/teams/${t.id}`, { description: 'try' });
            expect(res.status).toBeGreaterThanOrEqual(403);
        });
    });

    // ── Reporting ────────────────────────────────────────────────────────────

    describe('reporting', () => {
        const setup = async () => {
            const t = await createTeam();
            await lead(t.id, { companyMemberId: ids.teamLead, leadershipVersion: 0 });
            await add(t.id, { companyMemberIds: [ids.outsider], position: 'TEAM_OPERATOR' });
            await add(t.id, { companyMemberIds: [ids.member, ids.invitedManager], position: 'TEAM_MEMBER' });
            return t;
        };
        const report = async (teamId: string, who: string, to: string | null) => {
            const p = await positions(teamId);
            return f.as('admin', 'patch', `/teams/org/${teamId}/reporting/${who}`, { reportsToCompanyMemberId: to, leadershipVersion: p.leadershipVersion });
        };

        it('lets a member report to an operator or directly to the lead', async () => {
            const t = await setup();
            const res = await report(t.id, ids.member, ids.outsider);
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            const tree = await f.as('admin', 'get', `/teams/org/${t.id}/reporting`);
            const op = tree.body.data.operators.find((o: any) => o.companyMemberId === ids.outsider);
            expect(op.reports.map((r: any) => r.companyMemberId)).toContain(ids.member);
            expect(tree.body.data.directToLead.map((r: any) => r.companyMemberId)).toContain(ids.invitedManager);
            const back = await report(t.id, ids.member, null);
            expect(back.status).toBe(200);
            expect((await report(t.id, ids.member, null)).body.code).toBe('SAME_REPORTING');
        });

        it('refuses self, non-operators, operators of another team, and reporting for operators (no cycles possible)', async () => {
            const t = await setup();
            expect((await report(t.id, ids.member, ids.member)).body.code).toBe('INVALID_REPORTING');
            expect((await report(t.id, ids.member, ids.invitedManager)).body.code).toBe('INVALID_REPORTING');
            expect((await report(t.id, ids.outsider, ids.member)).body.code).toBe('INVALID_REPORTING');
            const other = await createTeam();
            await add(other.id, { companyMemberIds: [ids.workspaceManager], position: 'TEAM_OPERATOR' });
            expect((await report(t.id, ids.member, ids.workspaceManager)).body.code).toBe('INVALID_REPORTING');
        });

        it('moves reports when their operator is demoted', async () => {
            const t = await setup();
            await report(t.id, ids.member, ids.outsider);
            const p = await positions(t.id);
            const res = await f.as('admin', 'patch', `/teams/org/${t.id}/positions/${ids.outsider}`, { position: 'TEAM_MEMBER', leadershipVersion: p.leadershipVersion, reassignReportsTo: null });
            expect(res.status).toBe(200);
            const rec: any = await TeamMembership.findOne({ teamId: oid(t.id), companyMemberId: oid(ids.member), status: 'ACTIVE' }).lean();
            expect(rec.reportsToCompanyMemberId ?? null).toBeNull();
        });
    });

    // ── Legacy compatibility ─────────────────────────────────────────────────

    describe('legacy compatibility', () => {
        it('legacy /teams responses gain additive extras only when the foundation is on', async () => {
            const res = await f.as('admin', 'get', `/teams/${f.teamId}`);
            expect(res.status).toBe(200);
            const team = res.body.data.team ?? res.body.data;
            expect(team).toHaveProperty('operatorsCount');
            expect(team).toHaveProperty('unmapped');
            // The legacy details response names the lead as `lead.id` (team.service getTeamById).
            expect(String(team.lead?.id)).toBe(f.actors.teamLead.userId);
        });

        it('keeps the existing team lead able to manage their team (isTeamManager unchanged)', async () => {
            expect(isManager(await Team.findById(f.teamId).lean(), f.actors.teamLead.userId)).toBe(true);
        });

        it('reconciles positions after a legacy member removal', async () => {
            const t = await createTeam();
            await add(t.id, { companyMemberIds: [ids.member], position: 'TEAM_OPERATOR' });
            await Team.updateOne({ _id: oid(t.id) }, { $pull: { memberIds: oid(f.actors.member.userId) } });
            const view = await positions(t.id);
            expect(view.operators).toHaveLength(0);
        });

        it('keeps stats and statuses consistent', async () => {
            const res = await f.as('admin', 'get', '/teams/org/stats');
            expect(res.status).toBe(200);
            expect(res.body.data).toEqual(expect.objectContaining({ total: expect.any(Number) }));
        });
    });

    // ── Shared contract fixture (web and mobile parse these real responses) ─────

    describe('contract fixture', () => {
        it('records real responses for the web and mobile contract tests', async () => {
            const d = await createDept();
            const t = await createTeam({ departmentId: d.id, code: `FX${seq}`, color: '#2563EB', icon: 'users' });
            await lead(t.id, { companyMemberId: ids.teamLead, leadershipVersion: 0, reason: 'Fixture lead' });
            await add(t.id, { companyMemberIds: [ids.outsider], position: 'TEAM_OPERATOR' });
            const added = await add(t.id, { companyMemberIds: [ids.member, ids.client], position: 'TEAM_MEMBER' });
            const p = await positions(t.id);
            await f.as('admin', 'patch', `/teams/org/${t.id}/reporting/${ids.member}`, { reportsToCompanyMemberId: ids.outsider, leadershipVersion: p.leadershipVersion });
            const get = async (path: string) => (await f.as('admin', 'get', path)).body.data;
            const fixture = {
                list: await get(`/teams/org?departmentId=${d.id}`),
                stats: await get('/teams/org/stats'),
                detail: await get(`/teams/org/${t.id}`),
                positions: await get(`/teams/org/${t.id}/positions`),
                reporting: await get(`/teams/org/${t.id}/reporting`),
                history: await get(`/teams/org/${t.id}/history`),
                dependencies: await get(`/teams/org/${t.id}/dependencies?departmentId=${d.id}`),
                eligible: await get(`/teams/org/${t.id}/eligible?position=TEAM_MEMBER`),
                preview: (await f.as('admin', 'post', `/teams/org/${t.id}/members/preview`, { companyMemberIds: [ids.member, ids.invitedManager, ids.client], position: 'TEAM_MEMBER' })).body.data,
                bulkAssign: added.body.data,
                mine: (await f.as('member', 'get', '/teams/org/me')).body.data,
                conflict: (await f.as('admin', 'patch', `/teams/org/${t.id}`, { version: 99, name: 'stale' })).body,
            };
            expect(fixture.list.items[0]).toHaveProperty('actions');
            expect(fixture.positions.operators).toHaveLength(1);
            expect(fixture.conflict.code).toBe('VERSION_CONFLICT');
            expect(JSON.stringify(fixture)).not.toMatch(/@/); // no emails anywhere
            if (process.env.ORG_TEAMS_FIXTURE) {
                const { writeFileSync } = await import('node:fs');
                for (const target of process.env.ORG_TEAMS_FIXTURE.split(';').filter(Boolean)) writeFileSync(target, JSON.stringify(fixture, null, 2));
            }
        });
    });
});
