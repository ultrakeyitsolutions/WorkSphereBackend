/**
 * The `project-write` rule, run once per combination of modes by
 * tests/access-project-write.<modes>.test.ts.
 *
 * Modes are read when the application is loaded, so each combination needs its own test
 * file (= its own process). `strict` marks what only enforce changes; in off and shadow
 * every response must be today's.
 */
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

export type Mode = 'off' | 'shadow' | 'enforce';
export interface SuiteModes { projectWrite: Mode; companyRole: Mode; adminEndpoints: Mode }

type Who = 'admin' | 'otherAdmin' | 'owner' | 'inCharge' | 'roleManager' | 'invitedManager' | 'teamLead' | 'member' | 'outsider' | 'client';
type Action = 'VIEW' | 'EDIT' | 'MANAGE' | 'ARCHIVE' | 'PIN' | 'HOLD' | 'DELETE';

const PEOPLE: Who[] = ['admin', 'otherAdmin', 'owner', 'inCharge', 'roleManager', 'invitedManager', 'teamLead', 'member', 'outsider', 'client'];

/** With the rule enforced (project not confidential). */
const ENFORCED: Record<Who, Record<Action, boolean>> = {
    //               VIEW   EDIT   MANAGE ARCHIVE PIN    HOLD   DELETE
    admin:          { VIEW: true, EDIT: true, MANAGE: true, ARCHIVE: true, PIN: true, HOLD: true, DELETE: true },
    otherAdmin:     { VIEW: true, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
    owner:          { VIEW: true, EDIT: true, MANAGE: true, ARCHIVE: true, PIN: true, HOLD: true, DELETE: true },
    inCharge:       { VIEW: true, EDIT: true, MANAGE: true, ARCHIVE: true, PIN: true, HOLD: true, DELETE: false },
    roleManager:    { VIEW: true, EDIT: true, MANAGE: true, ARCHIVE: true, PIN: true, HOLD: true, DELETE: false },
    invitedManager: { VIEW: false, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
    teamLead:       { VIEW: true, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
    member:         { VIEW: true, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
    outsider:       { VIEW: false, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
    client:         { VIEW: true, EDIT: false, MANAGE: false, ARCHIVE: false, PIN: false, HOLD: false, DELETE: false },
};

export function projectWriteSuite(modes: SuiteModes): void {
    const strict = modes.projectWrite === 'enforce';
    const shadow = modes.projectWrite === 'shadow';
    const roleStrict = modes.companyRole === 'enforce';

    let f: AccessFixture;
    let warn: ReturnType<typeof vi.spyOn>;
    let clearCaches: () => void;
    let managedTeamId: Types.ObjectId;
    const who = {} as Record<Who, { userId: string; token: string }>;
    let sequence = 0;
    const oid = (id: string) => new Types.ObjectId(id);

    /** What each endpoint decides today. */
    const today = (person: Who, action: Action): boolean => {
        if (action === 'VIEW') {
            if (person === 'otherAdmin') return !roleStrict; // an admin of company B is only an employee here once company-role applies
            return ENFORCED[person].VIEW;
        }
        // Deleting: the creator or a session with an admin role.
        if (action === 'DELETE') return person === 'admin' || person === 'owner' || (person === 'otherAdmin' && !roleStrict);
        // Everyone holds PROJECT_UPDATE (admins by role, everyone else by default), and nothing else is checked.
        return true;
    };
    const expected = (person: Who, action: Action): boolean =>
        action === 'VIEW' ? today(person, action) : strict ? ENFORCED[person][action] : today(person, action);

    beforeAll(async () => {
        const list = (mode: Mode) => [
            modes.projectWrite === mode && 'project-write', modes.companyRole === mode && 'company-role', modes.adminEndpoints === mode && 'admin-endpoints',
        ].filter(Boolean).join(',');
        process.env.ACCESS_RULES_ENFORCED = list('enforce');
        process.env.ACCESS_RULES_SHADOW = list('shadow');
        f = await createAccessFixture();
        const rules = await import('../../src/modules/access-control/access-rules');
        expect(rules.getRuleMode('project-write')).toBe(modes.projectWrite);
        expect(rules.getRuleMode('company-role')).toBe(modes.companyRole);
        expect(rules.getRuleMode('admin-endpoints')).toBe(modes.adminEndpoints);

        const { AuthContextCache } = await import('../../src/services/auth-context-cache.service');
        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        clearCaches = () => { AuthContextCache.invalidateAll(); TeamAccessService.clearAllMemoryCache(); };

        for (const name of PEOPLE) {
            if (name in f.actors) who[name] = { userId: f.actors[name as keyof typeof f.actors].userId, token: f.actors[name as keyof typeof f.actors].token };
        }
        // Two more employees of company A: the creator of each project and its in-charge.
        const { User, Role, CompanyMember } = f.models;
        const template: any = await User.findById(f.actors.member.userId).select('+password').lean();
        for (const name of ['owner', 'inCharge'] as const) {
            const user: any = await User.create({
                name, email: `${name.toLowerCase()}@access.example`, password: template.password,
                role: (await Role.findOne({ name: 'User' }))!._id, companyId: f.companyA._id,
            } as any);
            await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
            who[name] = { userId: String(user._id), token: f.tokenFor(user, 'User', f.companyA) };
        }
        // roleManager manages a team every project is linked to: the project is in their Manager Workspace scope.
        const { Team } = await import('../../src/modules/teams/team.model');
        managedTeamId = (await Team.create({
            companyId: f.companyA._id, name: 'Managed', managerIds: [oid(f.actors.roleManager.userId)], memberIds: [], projectIds: [],
            createdBy: oid(f.actors.admin.userId),
        } as any))._id as Types.ObjectId;
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    beforeEach(async () => {
        const { logger } = await import('../../src/config/logger');
        warn = vi.spyOn(logger, 'warn');
    });
    afterEach(() => { vi.restoreAllMocks(); });

    const ruleLogs = (): any[] => warn.mock.calls
        .map((call: unknown[]) => call[0] as any)
        .filter((entry: any) => entry?.accessRule === 'project-write');
    const reasonsFor = (person: Who): string[] =>
        ruleLogs().filter((entry) => entry.userId === who[person].userId).map((entry) => entry.reason);
    const as = (person: Who, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => f.send(who[person].token, method, path, body);

    /**
     * A project created by `owner`, with `inCharge` in charge, `member` on it, `client` its client,
     * linked to the team `teamLead` leads and the team `roleManager` manages.
     */
    const project = async (options: { confidential?: boolean; visibleToAll?: boolean } = {}) => {
        const id = await f.createProject({ createdBy: who.owner.userId, ...options });
        const projects = await import('../../src/modules/companyadmin/projects/project.model');
        await projects.ProjectInCharge.create({ projectId: oid(id), userId: oid(who.inCharge.userId), addedById: oid(who.admin.userId) } as any);
        const { Team } = await import('../../src/modules/teams/team.model');
        await Team.updateOne({ _id: managedTeamId }, { $addToSet: { projectIds: oid(id) } });
        clearCaches();
        return id;
    };

    const ACTIONS: Record<Exclude<Action, 'VIEW'>, (id: string) => [method: 'patch' | 'delete', path: string, body?: object]> = {
        EDIT: (id) => ['patch', `/company/projects/${id}`, { description: 'Edited' }],
        MANAGE: (id) => ['patch', `/company/projects/${id}`, { settings: { showTaskItemNumber: false } }],
        ARCHIVE: (id) => ['patch', `/company/projects/${id}/archive`],
        PIN: (id) => ['patch', `/company/projects/${id}/pin`],
        HOLD: (id) => ['patch', `/company/projects/${id}/hold`],
        DELETE: (id) => ['delete', `/company/projects/${id}`, { reason: 'No longer needed' }],
    };

    const grant = async (person: Who, permission: string, list: 'grantedPermissions' | 'revokedPermissions' = 'grantedPermissions') => {
        const { User, Permission } = f.models;
        const permissionId = (await Permission.findOne({ name: permission }))!._id;
        await User.updateOne({ _id: who[person].userId }, { $addToSet: { [list]: permissionId } });
        clearCaches();
        return async () => {
            await User.updateOne({ _id: who[person].userId }, { $pull: { [list]: permissionId } });
            clearCaches();
        };
    };

    // ── Every person, every action ────────────────────────────────────────────
    describe.each(PEOPLE)('%s', (person) => {
        it('opens the project as before', async () => {
            const res = await as(person, 'get', `/company/projects/${await project()}`);
            expect(res.status).toBe(expected(person, 'VIEW') ? 200 : 403);
        });

        it.each(Object.keys(ACTIONS) as Exclude<Action, 'VIEW'>[])('%s', async (action) => {
            const id = await project();
            const [method, path, body] = ACTIONS[action](id);
            const res = await as(person, method, path, body);
            const allowed = expected(person, action);
            expect(res.status, JSON.stringify(res.body)).toBe(allowed ? 200 : 403);
            // A refused change is not saved.
            const { Project } = f.models as any;
            const saved: any = await Project.findById(id).lean();
            if (!allowed) {
                expect(saved.description ?? null).not.toBe('Edited');
                expect(saved.isArchived ?? false).toBe(false);
                expect(saved.isPinned ?? false).toBe(false);
                expect(saved.deletedAt ?? null).toBe(null);
            }
            const refusedOnlyByRule = today(person, action) && !ENFORCED[person][action];
            const logged = reasonsFor(person).some((reason) => reason.startsWith('PROJECT_'));
            expect(logged).toBe(refusedOnlyByRule && (strict || shadow));
        });

        it('sees capabilities in the list that match what the endpoints allow', async () => {
            const id = await project();
            const res = await as(person, 'get', '/company/projects?limit=100');
            const row = (res.body.data?.data || []).find((p: any) => p.id === id);
            if (!expected(person, 'VIEW') || !row) {
                // Not listed for people who cannot open it.
                expect(row).toBeUndefined();
                return;
            }
            const deletable = strict ? ENFORCED[person].DELETE : today(person, 'DELETE') || person === 'otherAdmin' && !roleStrict;
            expect(row.canDelete).toBe(deletable);
            expect(row.canEdit).toBe(strict ? ENFORCED[person].EDIT : true);
            expect(row.isEdit).toBe(row.canEdit);
            expect(row.canManage).toBe(strict ? ENFORCED[person].MANAGE : true);
            expect(row.createdById).toBe(who.owner.userId);

            // The buttons these flags show answer as the endpoints do (PR 6A): pin, archive and
            // hold follow canEdit; project settings follow canManage.
            for (const action of ['PIN', 'HOLD', 'MANAGE'] as const) {
                const [method, path, body] = ACTIONS[action](id);
                const status = (await as(person, method, path, body)).status;
                expect(status === 200, `${action}: ${status}`).toBe(action === 'MANAGE' ? row.canManage : row.canEdit);
            }
            const [method, path] = ACTIONS.ARCHIVE(await project());
            expect((await as(person, method, path)).status === 200, 'ARCHIVE').toBe(row.canEdit);
        });
    });

    // ── Creating ──────────────────────────────────────────────────────────────
    describe('creating a project', () => {
        const body = () => ({
            name: `Created ${++sequence}`, type: 'New', priority: 'Medium', startDate: '2026-01-01', endDate: '2026-12-31',
            projectManagerId: who.member.userId,
        });
        it.each(['admin', 'owner', 'member', 'teamLead', 'roleManager'] as Who[])('%s creates projects in every mode', async (person) => {
            expect((await as(person, 'post', '/company/projects', body())).status).toBe(201);
        });
        it('a client creates projects only while the rule is not enforced, or with an explicit grant', async () => {
            expect((await as('client', 'post', '/company/projects', body())).status).toBe(strict ? 403 : 201);
            const undo = await grant('client', 'PROJECT_CREATE');
            try {
                expect((await as('client', 'post', '/company/projects', body())).status).toBe(201);
            } finally {
                await undo();
            }
        });
        it('the plan quota still applies first-hand to admins', async () => {
            const { Plan } = await import('../../src/modules/super-admin/plans/plans.model');
            const { Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model');
            const enterprise = await Subscription.findOne({ companyId: f.companyA._id }).lean();
            const starter = await Plan.findOne({ code: 'STARTER' });
            // Starter allows 3 projects; company A has at least that many.
            for (let i = 0; i < 3; i++) await f.createProject();
            await Subscription.updateOne({ companyId: f.companyA._id }, { $set: { planId: starter!._id } });
            try {
                const res = await as('admin', 'post', '/company/projects', body());
                expect(res.status).toBe(403);
                expect(res.body.message).toContain('maximum limit of 3 projects');
            } finally {
                await Subscription.updateOne({ companyId: f.companyA._id }, { $set: { planId: (enterprise as any).planId } });
            }
        });
    });

    // ── Grants and revocations ────────────────────────────────────────────────
    describe('explicit grants and revocations', () => {
        it.each(['member', 'teamLead'] as Who[])('%s edits with an explicit PROJECT_UPDATE grant, but does not manage people or settings', async (person) => {
            const undo = await grant(person, 'PROJECT_UPDATE');
            try {
                expect((await as(person, 'patch', `/company/projects/${await project()}`, { description: 'Edited' })).status).toBe(200);
                expect((await as(person, 'patch', `/company/projects/${await project()}`, { settings: { isConfidential: true } })).status).toBe(strict ? 403 : 200);
            } finally {
                await undo();
            }
        });

        it('a grant does not reach projects someone can only see because they are visible to all', async () => {
            const undo = await grant('outsider', 'PROJECT_UPDATE');
            try {
                const id = await project({ visibleToAll: true });
                expect((await as('outsider', 'get', `/company/projects/${id}`)).status).toBe(200);
                expect((await as('outsider', 'patch', `/company/projects/${id}`, { description: 'Edited' })).status).toBe(strict ? 403 : 200);
            } finally {
                await undo();
            }
        });

        it('a client edits with an explicit grant on a project shared with them, never its people', async () => {
            const undo = await grant('client', 'PROJECT_UPDATE');
            try {
                expect((await as('client', 'patch', `/company/projects/${await project()}`, { description: 'Edited' })).status).toBe(200);
                expect((await as('client', 'patch', `/company/projects/${await project()}`, { teamMemberIds: [] })).status).toBe(strict ? 403 : 200);
            } finally {
                await undo();
            }
        });

        it('PROJECT_DELETE lets a project member delete only once the rule applies; never on unrelated projects', async () => {
            const undoMember = await grant('member', 'PROJECT_DELETE');
            const undoOutsider = await grant('outsider', 'PROJECT_DELETE');
            try {
                const res = await as('member', 'delete', `/company/projects/${await project()}`, { reason: 'Granted' });
                expect(res.status).toBe(strict ? 200 : 403);
                if (shadow) expect(reasonsFor('member')).toContain('PROJECT_DELETE_AUTHORIZED');
                expect((await as('outsider', 'delete', `/company/projects/${await project()}`, { reason: 'Granted' })).status).toBe(403);
                const row = (await as('member', 'get', '/company/projects?limit=100')).body.data.data[0];
                expect(row.canDelete).toBe(strict);
            } finally {
                await undoMember();
                await undoOutsider();
            }
        });

        it('a revoked PROJECT_UPDATE stops owners and in-charges in every mode', async () => {
            for (const person of ['owner', 'inCharge'] as Who[]) {
                const undo = await grant(person, 'PROJECT_UPDATE', 'revokedPermissions');
                try {
                    expect((await as(person, 'patch', `/company/projects/${await project()}`, { description: 'Edited' })).status).toBe(403);
                } finally {
                    await undo();
                }
            }
        });
    });

    // ── Membership ────────────────────────────────────────────────────────────
    describe('membership', () => {
        it('a suspended owner changes nothing once either rule applies', async () => {
            const { CompanyMember } = f.models;
            await CompanyMember.updateOne({ userId: who.owner.userId, companyId: f.companyA._id }, { $set: { status: 'SUSPENDED' } });
            clearCaches();
            try {
                const res = await as('owner', 'patch', `/company/projects/${await project()}`, { description: 'Edited' });
                expect(res.status).toBe(strict || roleStrict ? 403 : 200);
            } finally {
                await CompanyMember.updateOne({ userId: who.owner.userId, companyId: f.companyA._id }, { $set: { status: 'ACTIVE' } });
                clearCaches();
            }
        });

        it('someone removed from a project loses what their grant gave them there', async () => {
            const undo = await grant('member', 'PROJECT_UPDATE');
            try {
                const id = await project();
                const projects = await import('../../src/modules/companyadmin/projects/project.model');
                await projects.ProjectTeamMember.deleteOne({ projectId: oid(id), userId: oid(who.member.userId) });
                expect((await as('member', 'get', `/company/projects/${id}`)).status).toBe(403);
                expect((await as('member', 'patch', `/company/projects/${id}`, { description: 'Edited' })).status).toBe(strict ? 403 : 200);
            } finally {
                await undo();
            }
        });

        it('a disabled projects module refuses members before any of this, in every mode', async () => {
            const { CompanyModuleAccess } = f.models;
            const id = await project();
            await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.projects': false } });
            try {
                expect((await as('member', 'get', '/company/projects')).status).toBe(403);
                expect((await as('owner', 'patch', `/company/projects/${id}`, { description: 'Edited' })).status).toBe(403);
                expect((await as('admin', 'patch', `/company/projects/${id}`, { description: 'Edited' })).status).toBe(200);
            } finally {
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $unset: { 'globalSettings.projects': '' } });
            }
        });
    });

    // ── Team links ────────────────────────────────────────────────────────────
    describe('linking a project to a team', () => {
        it('needs the right to manage the project, not only to see it', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const visible = await f.createProject({ visibleToAll: true });
            // The fixture links every project to this team; start unlinked.
            await Team.updateOne({ _id: f.teamId }, { $pull: { projectIds: oid(visible) } });
            const res = await as('teamLead', 'post', `/company/teams/${f.teamId}/projects`, { projectIds: [visible] });
            expect(res.status).toBe(200);
            const linked = ((await Team.findById(f.teamId).lean()) as any).projectIds.map(String);
            expect(linked.includes(visible)).toBe(!strict);
            // The answer says how many were left out, without naming them.
            expect(res.body.data.notLinkedCount).toBe(strict ? 1 : 0);
            if (strict || shadow) expect(reasonsFor('teamLead')).toContain('TEAM_LINK_NOT_AUTHORIZED');
        });

        it('a project they are in charge of can be linked in every mode', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const id = await f.createProject({ createdBy: who.owner.userId });
            const projects = await import('../../src/modules/companyadmin/projects/project.model');
            await projects.ProjectInCharge.create({ projectId: oid(id), userId: oid(who.teamLead.userId), addedById: oid(who.admin.userId) } as any);
            await Team.updateOne({ _id: f.teamId }, { $pull: { projectIds: oid(id) } });
            const res = await as('teamLead', 'post', `/company/teams/${f.teamId}/projects`, { projectIds: [id] });
            expect(res.status).toBe(200);
            expect(res.body.data.notLinkedCount).toBe(0);
            expect(((await Team.findById(f.teamId).lean()) as any).projectIds.map(String)).toContain(id);
        });

        it('saving the team keeps a link someone else made, even one they could not make', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const visible = await f.createProject({ visibleToAll: true });
            await Team.updateOne({ _id: f.teamId }, { $addToSet: { projectIds: oid(visible) } });
            const current = ((await Team.findById(f.teamId).lean()) as any).projectIds.map(String);
            const res = await as('teamLead', 'put', `/company/teams/${f.teamId}`, { projectIds: current });
            expect(res.status).toBe(200);
            expect(res.body.data.notLinkedCount).toBe(0);
            expect(((await Team.findById(f.teamId).lean()) as any).projectIds.map(String)).toContain(visible);
        });

        it('unlinking needs the same right as linking (PR 6A)', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const visible = await f.createProject({ visibleToAll: true }); // linked to the team by the fixture
            const res = await as('teamLead', 'delete', `/company/teams/${f.teamId}/projects`, { projectIds: [visible] });
            expect(res.status).toBe(200);
            const linked = ((await Team.findById(f.teamId).lean()) as any).projectIds.map(String);
            expect(linked.includes(visible)).toBe(strict);
            expect(res.body.data.notUnlinkedCount).toBe(strict ? 1 : 0);
            if (strict || shadow) expect(reasonsFor('teamLead')).toContain('TEAM_UNLINK_NOT_AUTHORIZED');
        });

        it('saving the team without a project they cannot manage keeps its link once enforced', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const visible = await f.createProject({ visibleToAll: true });
            const current = ((await Team.findById(f.teamId).lean()) as any).projectIds.map(String);
            const res = await as('teamLead', 'put', `/company/teams/${f.teamId}`, { projectIds: current.filter((id: string) => id !== visible) });
            expect(res.status).toBe(200);
            expect(res.body.data.notUnlinkedCount).toBe(strict ? 1 : 0);
            expect(((await Team.findById(f.teamId).lean()) as any).projectIds.map(String).includes(visible)).toBe(strict);
        });

        it('a project they are in charge of can be unlinked in every mode; the admin unlinks anything', async () => {
            const { Team } = await import('../../src/modules/teams/team.model');
            const id = await f.createProject({ createdBy: who.owner.userId });
            const projects = await import('../../src/modules/companyadmin/projects/project.model');
            await projects.ProjectInCharge.create({ projectId: oid(id), userId: oid(who.teamLead.userId), addedById: oid(who.admin.userId) } as any);
            const res = await as('teamLead', 'delete', `/company/teams/${f.teamId}/projects`, { projectIds: [id] });
            expect(res.status).toBe(200);
            expect(res.body.data.notUnlinkedCount).toBe(0);
            expect(((await Team.findById(f.teamId).lean()) as any).projectIds.map(String)).not.toContain(id);

            const visible = await f.createProject({ visibleToAll: true });
            const byAdmin = await as('admin', 'delete', `/company/teams/${f.teamId}/projects`, { projectIds: [visible] });
            expect(byAdmin.body.data.notUnlinkedCount).toBe(0);
            expect(((await Team.findById(f.teamId).lean()) as any).projectIds.map(String)).not.toContain(visible);
        });

        it('unlinking a project that is not linked changes nothing and counts nothing', async () => {
            const res = await as('teamLead', 'delete', `/company/teams/${f.teamId}/projects`, { projectIds: [String(new Types.ObjectId())] });
            expect(res.status).toBe(200);
            expect(res.body.data.notUnlinkedCount).toBe(0);
        });

        it('counts a project it cannot find as not linked, without naming it', async () => {
            const res = await as('teamLead', 'post', `/company/teams/${f.teamId}/projects`, { projectIds: [String(new Types.ObjectId())] });
            expect(res.status).toBe(200);
            expect(res.body.data.notLinkedCount).toBe(1);
            expect(JSON.stringify(res.body)).not.toMatch(/notLinkedIds|skippedIds/);
        });
    });

    // ── Confidential projects ─────────────────────────────────────────────────
    describe('confidential projects reached only through a team', () => {
        let confidential: string;
        beforeAll(async () => { confidential = await project({ confidential: true }); });

        it('stay out of the list, its count and the detail page in every mode', async () => {
            const list = await as('teamLead', 'get', '/company/projects?limit=100');
            expect(list.body.data.data.map((p: any) => p.id)).not.toContain(confidential);
            const direct = await as('member', 'get', '/company/projects?limit=100');
            expect(direct.body.data.data.map((p: any) => p.id)).toContain(confidential);
            expect(direct.body.data.pagination.total - list.body.data.pagination.total).toBeGreaterThanOrEqual(1);
            expect((await as('teamLead', 'get', `/company/projects/${confidential}`)).status).toBe(403);
            expect((await as('roleManager', 'get', `/company/projects/${confidential}`)).status).toBe(403);
        });

        it('leave the dashboard scope once the rule applies', async () => {
            const { DashboardScopeService } = await import('../../src/modules/dashboard/scope/dashboard-scope.service');
            const scope = await DashboardScopeService.resolveScope({ userId: who.teamLead.userId, companyId: f.companyId, role: 'User' } as any, {} as any);
            expect(scope.accessibleProjectIds.map(String).includes(confidential)).toBe(!strict);
            const member = await DashboardScopeService.resolveScope({ userId: who.member.userId, companyId: f.companyId, role: 'User' } as any, {} as any);
            expect(member.accessibleProjectIds.map(String)).toContain(confidential);
        });

        it('leave the Manager Workspace scope (projects, reports, exports) once the rule applies', async () => {
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            clearCaches();
            const scope = await TeamAccessService.resolveScope(f.companyId, who.roleManager.userId, 'MANAGER');
            expect(scope.allAccessibleProjectIds.map(String).includes(confidential)).toBe(!strict);
            expect(scope.allAccessibleProjectIds.length).toBeGreaterThan(0);
            if (strict || shadow) expect(reasonsFor('roleManager')).toContain('CONFIDENTIAL_PROJECT_VIA_TEAM');
            // So the manager cannot change it either.
            const res = await as('roleManager', 'patch', `/company/projects/${confidential}`, { description: 'Edited' });
            expect(res.status).toBe(strict ? 403 : 200);
        });

        it('never appear in global search for people without a direct relationship', async () => {
            const { Project } = f.models as any;
            const name = ((await Project.findById(confidential).lean()) as any).name;
            const res = await as('teamLead', 'get', `/global-search?q=${encodeURIComponent(name)}`);
            expect(res.status).toBe(200);
            expect(JSON.stringify(res.body.data?.projects ?? {})).not.toContain(confidential);
        });
    });

    // ── Cost ──────────────────────────────────────────────────────────────────
    it('capabilities cost the same few queries for 2 projects or 12', async () => {
        const mongoose = (await import('mongoose')).default;
        const { ProjectAccessService } = await import('../../src/modules/access-control/project-access.service');
        const { Project } = f.models as any;
        const ids = [];
        for (let i = 0; i < 12; i++) ids.push(await project());
        const refs = await Project.find({ _id: { $in: ids.map(oid) } }).select('_id createdById').lean();
        const user = { userId: who.member.userId, companyId: f.companyId, role: 'User' };
        const count = async (n: number) => {
            let queries = 0;
            mongoose.set('debug', () => { queries++; });
            try {
                await ProjectAccessService.capabilitiesFor(user, refs.slice(0, n), () => ({ canEdit: true, canManage: true, canDelete: false }));
            } finally {
                mongoose.set('debug', false);
            }
            return queries;
        };
        const two = await count(2);
        const twelve = await count(12);
        if (process.env.ACCESS_QUERY_REPORT) {
            (await import('fs')).appendFileSync(process.env.ACCESS_QUERY_REPORT, `project-write ${JSON.stringify(modes)} ${JSON.stringify({ two, twelve })}\n`);
        }
        expect(twelve).toBe(two);
        if (!strict) expect(two).toBe(0);
    });

    // ── What is logged ────────────────────────────────────────────────────────
    it('logs only in shadow and enforce, with ids and reason codes only', async () => {
        await as('outsider', 'patch', `/company/projects/${await project()}`, { description: 'Edited' });
        const logs = ruleLogs();
        if (!strict && !shadow) {
            expect(logs).toEqual([]);
            return;
        }
        expect(reasonsFor('outsider')).toContain('PROJECT_EDIT_NOT_AUTHORIZED');
        expect(JSON.stringify(logs)).not.toContain('@');
        for (const entry of logs) {
            expect(Object.keys(entry).every((key) => ['accessRule', 'mode', 'reason', 'userId', 'companyId', 'resourceType', 'resourceId'].includes(key))).toBe(true);
        }
    });
}
