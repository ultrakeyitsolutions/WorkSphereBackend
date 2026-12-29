/**
 * The `task-write` rule, run once per combination of modes by
 * tests/access-task-write.<modes>.test.ts.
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
export interface SuiteModes { taskWrite: Mode; projectWrite: Mode; companyRole: Mode; adminEndpoints: Mode }

type Who = 'admin' | 'otherAdmin' | 'owner' | 'inCharge' | 'roleManager' | 'invitedManager' | 'teamLead' | 'member' | 'outsider' | 'client';
type Action = 'VIEW' | 'COMMENTS' | 'COMMENT' | 'BUG' | 'WORK' | 'EDIT' | 'ASSIGN' | 'CANCEL' | 'ARCHIVE' | 'DELETE';

const PEOPLE: Who[] = ['admin', 'otherAdmin', 'owner', 'inCharge', 'roleManager', 'invitedManager', 'teamLead', 'member', 'outsider', 'client'];

/** Who can open the project (ProjectService.canAccessProject) with company-role off. */
const OPENS: Record<Who, boolean> = {
    admin: true, otherAdmin: true, owner: true, inCharge: true, roleManager: true, invitedManager: false,
    teamLead: true, member: true, outsider: false, client: true,
};

/**
 * With the rule enforced. The task was created by the admin and is assigned to `member`;
 * the project was created by `owner`.
 */
const ENFORCED: Record<Who, Partial<Record<Action, boolean>>> = {
    admin: { COMMENT: true, BUG: true, WORK: true, EDIT: true, ASSIGN: true, CANCEL: true, ARCHIVE: true, DELETE: true },
    // Only an employee here: no relationship to the project, so no change.
    otherAdmin: {},
    owner: { COMMENT: true, BUG: true, WORK: true, EDIT: true, ASSIGN: true, CANCEL: true, ARCHIVE: true },
    inCharge: { COMMENT: true, BUG: true, WORK: true, EDIT: true, ASSIGN: true, CANCEL: true, ARCHIVE: true },
    roleManager: { COMMENT: true, BUG: true, WORK: true, EDIT: true, ASSIGN: true, CANCEL: true, ARCHIVE: true },
    invitedManager: {},
    teamLead: { COMMENT: true, BUG: true },
    member: { COMMENT: true, BUG: true, WORK: true },
    outsider: {},
    client: {},
};

export function taskWriteSuite(modes: SuiteModes): void {
    const strict = modes.taskWrite === 'enforce';
    const shadow = modes.taskWrite === 'shadow';
    const roleStrict = modes.companyRole === 'enforce';

    let f: AccessFixture;
    let warn: ReturnType<typeof vi.spyOn>;
    let clearCaches: () => void;
    let managedTeamId: Types.ObjectId;
    const who = {} as Record<Who, { userId: string; token: string }>;
    let sequence = 0;
    const oid = (id: string) => new Types.ObjectId(id);

    const opens = (person: Who) => (person === 'otherAdmin' ? !roleStrict : OPENS[person]);
    /** What each endpoint decides today. */
    const today = (person: Who, action: Action): boolean => {
        switch (action) {
            case 'VIEW': case 'ARCHIVE': return opens(person);
            // The task's creator (the admin) or a session with an admin role.
            case 'DELETE': return person === 'admin' || (person === 'otherAdmin' && !roleStrict);
            // Nothing is checked today.
            default: return true;
        }
    };
    const enforced = (person: Who, action: Action): boolean => {
        if (action === 'VIEW' || action === 'COMMENTS') return opens(person);
        return !!ENFORCED[person][action];
    };
    const expected = (person: Who, action: Action) => (strict ? enforced(person, action) : today(person, action));

    beforeAll(async () => {
        const list = (mode: Mode) => [
            modes.taskWrite === mode && 'task-write', modes.projectWrite === mode && 'project-write',
            modes.companyRole === mode && 'company-role', modes.adminEndpoints === mode && 'admin-endpoints',
        ].filter(Boolean).join(',');
        process.env.ACCESS_RULES_ENFORCED = list('enforce');
        process.env.ACCESS_RULES_SHADOW = list('shadow');
        f = await createAccessFixture();
        const rules = await import('../../src/modules/access-control/access-rules');
        expect(rules.getRuleMode('task-write')).toBe(modes.taskWrite);
        expect(rules.getRuleMode('project-write')).toBe(modes.projectWrite);
        expect(rules.getRuleMode('company-role')).toBe(modes.companyRole);

        const { AuthContextCache } = await import('../../src/services/auth-context-cache.service');
        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        clearCaches = () => { AuthContextCache.invalidateAll(); TeamAccessService.clearAllMemoryCache(); };

        for (const name of PEOPLE) {
            if (name in f.actors) who[name] = { userId: f.actors[name as keyof typeof f.actors].userId, token: f.actors[name as keyof typeof f.actors].token };
        }
        // The project's creator and its in-charge: two more employees of company A.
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
        // roleManager manages a team every project is linked to: the project is in their scope.
        const { Team } = await import('../../src/modules/teams/team.model');
        managedTeamId = (await Team.create({
            companyId: f.companyA._id, name: 'Managed', managerIds: [oid(f.actors.roleManager.userId)], memberIds: [], projectIds: [],
            createdBy: oid(f.actors.admin.userId),
        } as any))._id as Types.ObjectId;
        // Task attachments are a company feature; on, so the rule is what is measured.
        const { Company } = await import('../../src/modules/super-admin/companies/company.model');
        await Company.updateOne({ _id: f.companyA._id }, { $set: { 'settings.enableTaskAttachments': true } }).catch(() => undefined);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    beforeEach(async () => {
        const { logger } = await import('../../src/config/logger');
        warn = vi.spyOn(logger, 'warn');
    });
    afterEach(() => { vi.restoreAllMocks(); });

    const ruleLogs = (): any[] => warn.mock.calls
        .map((call: unknown[]) => call[0] as any)
        .filter((entry: any) => entry?.accessRule === 'task-write');
    const reasonsFor = (person: Who): string[] =>
        ruleLogs().filter((entry) => entry.userId === who[person].userId).map((entry) => entry.reason);
    const as = (person: Who, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
        f.send(who[person].token, method, path, body);

    /** A project as in the project-write suite, and a task in it created by the admin. */
    const project = async (options: { confidential?: boolean; visibleToAll?: boolean } = {}) => {
        const id = await f.createProject({ createdBy: who.owner.userId, ...options });
        const projects = await import('../../src/modules/companyadmin/projects/project.model');
        await projects.ProjectInCharge.create({ projectId: oid(id), userId: oid(who.inCharge.userId), addedById: oid(who.admin.userId) } as any);
        const { Team } = await import('../../src/modules/teams/team.model');
        await Team.updateOne({ _id: managedTeamId }, { $addToSet: { projectIds: oid(id) } });
        clearCaches();
        return id;
    };
    const task = async (options: { confidential?: boolean; assignedTo?: Who } = {}) => {
        const projectId = await project({ confidential: options.confidential });
        const taskId = await f.createTask(projectId, who[options.assignedTo ?? 'member'].userId);
        return { projectId, taskId };
    };
    const saved = async (taskId: string) => (await (f.models as any).Task.findById(taskId).lean()) as any;

    const ACTIONS: Record<Action, (taskId: string) => [method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object, ok?: number]> = {
        VIEW: (id) => ['get', `/company/tasks/${id}`],
        COMMENTS: (id) => ['get', `/company/tasks/${id}/activities`],
        COMMENT: (id) => ['post', `/company/tasks/${id}/activities`, { content: 'Looks good' }, 201],
        BUG: (id) => ['post', `/company/tasks/${id}/bugs`, { title: 'Broken' }, 201],
        WORK: (id) => ['put', `/company/tasks/${id}`, { progress: 40 }],
        EDIT: (id) => ['put', `/company/tasks/${id}`, { title: 'Edited' }],
        ASSIGN: (id) => ['put', `/company/tasks/${id}`, { assignedToId: who.inCharge.userId }],
        CANCEL: (id) => ['post', `/company/tasks/${id}/cancel`, { reason: 'Not needed' }],
        ARCHIVE: (id) => ['patch', `/company/tasks/${id}/archive`],
        DELETE: (id) => ['delete', `/company/tasks/${id}`, { reason: 'No longer needed' }],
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
        it.each(Object.keys(ACTIONS) as Action[])('%s', async (action) => {
            const { taskId } = await task();
            const [method, path, body, ok = 200] = ACTIONS[action](taskId);
            const res = await as(person, method, path, body);
            const allowed = expected(person, action);
            expect(res.status, JSON.stringify(res.body)).toBe(allowed ? ok : 403);

            // A refused change is not saved.
            const after = await saved(taskId);
            if (!allowed) {
                expect(after.title).not.toBe('Edited');
                expect(after.progress ?? 0).not.toBe(40);
                expect(String(after.assignedToId)).toBe(who.member.userId);
                expect(after.isArchived ?? false).toBe(false);
                expect(after.deletedAt ?? null).toBe(null);
            }
            const refusedOnlyByRule = today(person, action) && !enforced(person, action);
            const logged = reasonsFor(person).some((reason) => reason.startsWith('TASK_'));
            expect(logged).toBe(refusedOnlyByRule && (strict || shadow));
        });

        it('sees capabilities that match what the endpoints allow', async () => {
            const { projectId, taskId } = await task();
            if (!opens(person)) {
                expect((await as(person, 'get', `/company/projects/${projectId}/tasks`)).status).toBe(403);
                return;
            }
            const list = await as(person, 'get', `/company/projects/${projectId}/tasks`);
            expect(list.status).toBe(200);
            const row = list.body.data.tasks.find((t: any) => String(t.id) === taskId);
            const detail = (await as(person, 'get', `/company/tasks/${taskId}`)).body.data;
            for (const item of [row, detail]) {
                expect(item.canEdit).toBe(strict ? enforced(person, 'EDIT') : true);
                expect(item.canUpdateStatus).toBe(strict ? enforced(person, 'WORK') : true);
                expect(item.canAssign).toBe(strict ? enforced(person, 'ASSIGN') : true);
                expect(item.canDelete).toBe(strict ? enforced(person, 'DELETE') : today(person, 'DELETE'));
                expect(item.canComment).toBe(strict ? enforced(person, 'COMMENT') : true);
            }
        });
    });

    // ── Unchanged fields never need a permission ──────────────────────────────
    it('an assignee saving the whole form with only the status changed is doing work, not editing', async () => {
        const { taskId } = await task();
        const current = await saved(taskId);
        const res = await as('member', 'put', `/company/tasks/${taskId}`, {
            title: current.title, priority: current.priority, assignedToId: who.member.userId, progress: 60,
        });
        expect(res.status).toBe(200);
        expect((await saved(taskId)).progress).toBe(60);
    });

    // ── Creating ──────────────────────────────────────────────────────────────
    describe('creating a task', () => {
        const body = (projectId: string) => ({ projectId, title: `Created ${++sequence}` });
        it.each(['admin', 'owner', 'inCharge', 'member', 'teamLead'] as Who[])('%s creates tasks in every mode', async (person) => {
            const projectId = await project();
            expect((await as(person, 'post', '/company/tasks', body(projectId))).status).toBe(201);
        });
        it('a client creates tasks only while the rule is not enforced', async () => {
            const projectId = await project();
            const res = await as('client', 'post', '/company/tasks', body(projectId));
            expect(res.status).toBe(strict ? 403 : 201);
            const context = await as('client', 'get', `/company/projects/${projectId}/task-context`);
            expect(context.body.data.permissions.canCreateTask).toBe(!strict);
            if (shadow) expect(reasonsFor('client')).toContain('TASK_CREATE_NOT_AUTHORIZED');
        });
        it('the task form data of a project is for people who can open it', async () => {
            const projectId = await project();
            expect((await as('outsider', 'get', `/company/projects/${projectId}/task-context`)).status).toBe(strict ? 403 : 200);
            expect((await as('outsider', 'get', `/company/projects/${projectId}/members`)).status).toBe(strict ? 403 : 200);
            expect((await as('member', 'get', `/company/projects/${projectId}/task-context`)).status).toBe(200);
        });
        it('the creator of a task edits and deletes it in every mode', async () => {
            const projectId = await project();
            const created = await as('member', 'post', '/company/tasks', body(projectId));
            const id = String(created.body.data.task?.id ?? created.body.data._id ?? created.body.data.id);
            const edited = await as('member', 'put', `/company/tasks/${id}`, { title: 'Mine' });
            expect(edited.status, JSON.stringify([created.body, edited.body])).toBe(200);
            expect((await as('member', 'delete', `/company/tasks/${id}`, { reason: 'Mine to delete' })).status).toBe(200);
        });
    });

    // ── Grants ────────────────────────────────────────────────────────────────
    describe('explicit grants', () => {
        it('a Team Lead edits team tasks with TASK_UPDATE (from a role or a grant)', async () => {
            const undo = await grant('teamLead', 'TASK_UPDATE');
            try {
                const { taskId } = await task();
                expect((await as('teamLead', 'put', `/company/tasks/${taskId}`, { title: 'Edited' })).status).toBe(200);
                // Not reassigning: that is TASK_ASSIGN.
                expect((await as('teamLead', 'put', `/company/tasks/${taskId}`, { assignedToId: who.inCharge.userId })).status).toBe(strict ? 403 : 200);
            } finally {
                await undo();
            }
        });

        it('TASK_DELETE lets a project member delete only once the rule applies; never outside the project', async () => {
            const undoMember = await grant('member', 'TASK_DELETE');
            const undoOutsider = await grant('outsider', 'TASK_DELETE');
            try {
                const { taskId } = await task();
                expect((await as('member', 'delete', `/company/tasks/${taskId}`, { reason: 'Granted' })).status).toBe(strict ? 200 : 403);
                if (shadow) expect(reasonsFor('member')).toContain('TASK_DELETE_AUTHORIZED');
                const other = await task();
                expect((await as('outsider', 'delete', `/company/tasks/${other.taskId}`, { reason: 'Granted' })).status).toBe(403);
            } finally {
                await undoMember();
                await undoOutsider();
            }
        });

        it('a client comments with an explicit TASK_UPDATE grant', async () => {
            const undo = await grant('client', 'TASK_UPDATE');
            try {
                const { taskId } = await task();
                expect((await as('client', 'post', `/company/tasks/${taskId}/activities`, { content: 'From the client' })).status).toBe(201);
            } finally {
                await undo();
            }
        });

        it('a client assigned to a task works on it and comments without a grant', async () => {
            const projectId = await project();
            // A client can be on the team of a project too.
            const projects = await import('../../src/modules/companyadmin/projects/project.model');
            await projects.ProjectTeamMember.create({ projectId: oid(projectId), userId: oid(who.client.userId), addedById: oid(who.admin.userId) } as any);
            const taskId = await f.createTask(projectId, who.client.userId);
            expect((await as('client', 'put', `/company/tasks/${taskId}`, { progress: 40 })).status).toBe(200);
            expect((await as('client', 'post', `/company/tasks/${taskId}/activities`, { content: 'Done' })).status).toBe(201);
            expect((await as('client', 'put', `/company/tasks/${taskId}`, { title: 'Edited' })).status).toBe(strict ? 403 : 200);
        });
    });

    // ── Membership ────────────────────────────────────────────────────────────
    describe('membership', () => {
        it('a suspended assignee changes nothing once either rule applies', async () => {
            const { CompanyMember } = f.models;
            const { taskId } = await task();
            await CompanyMember.updateOne({ userId: who.member.userId, companyId: f.companyA._id }, { $set: { status: 'SUSPENDED' } });
            clearCaches();
            try {
                const res = await as('member', 'post', `/company/tasks/${taskId}/activities`, { content: 'Still here' });
                expect(res.status).toBe(strict || roleStrict ? 403 : 201);
            } finally {
                await CompanyMember.updateOne({ userId: who.member.userId, companyId: f.companyA._id }, { $set: { status: 'ACTIVE' } });
                clearCaches();
            }
        });

        it('an assignment alone never opens a confidential project', async () => {
            const { projectId, taskId } = await task({ confidential: true });
            const projects = await import('../../src/modules/companyadmin/projects/project.model');
            await projects.ProjectTeamMember.deleteOne({ projectId: oid(projectId), userId: oid(who.member.userId) });
            // Still the assignee, no longer on the project.
            expect((await as('member', 'get', `/company/tasks/${taskId}`)).status).toBe(403);
            expect((await as('member', 'put', `/company/tasks/${taskId}`, { progress: 40 })).status).toBe(strict ? 403 : 200);
            expect((await as('member', 'get', `/company/tasks/${taskId}/activities`)).status).toBe(strict ? 403 : 200);
            // A team link does not open it either.
            expect((await as('teamLead', 'post', `/company/tasks/${taskId}/activities`, { content: 'Hi' })).status).toBe(strict ? 403 : 201);
        });

        it('a disabled tasks module refuses members before any of this, in every mode', async () => {
            const { CompanyModuleAccess } = f.models;
            const { taskId } = await task();
            await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.tasks': false } });
            try {
                expect((await as('member', 'put', `/company/tasks/${taskId}`, { progress: 40 })).status).toBe(403);
                expect((await as('owner', 'put', `/company/tasks/${taskId}`, { title: 'Edited' })).status).toBe(403);
                expect((await as('admin', 'put', `/company/tasks/${taskId}`, { title: 'Edited' })).status).toBe(200);
            } finally {
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $unset: { 'globalSettings.tasks': '' } });
            }
        });
    });

    // ── Another company ───────────────────────────────────────────────────────
    it("never reaches another company's task, in every mode", async () => {
        const projectB = await f.createProject({ company: f.companyB });
        const { Task, Status } = f.models as any;
        const status = await Status.findOne({}).lean();
        const taskB = String((await Task.create({
            companyId: f.companyB._id, projectId: oid(projectB), title: 'Company B task', statusId: status._id, createdBy: oid(who.otherAdmin.userId),
        } as any))._id);
        for (const person of ['admin', 'member'] as Who[]) {
            expect((await as(person, 'put', `/company/tasks/${taskB}`, { title: 'Edited' })).status).toBe(404);
            expect((await as(person, 'post', `/company/tasks/${taskB}/activities`, { content: 'Hi' })).status).toBe(404);
            expect((await as(person, 'get', `/company/tasks/${taskB}/bugs`)).status).toBe(404);
        }
        expect((await saved(taskB)).title).toBe('Company B task');
    });

    // ── Bugs, attachments, comments of others ─────────────────────────────────
    describe("other people's contributions", () => {
        it("a bug is changed by its reporter or someone who may edit the task", async () => {
            const { taskId } = await task();
            const bug = await as('member', 'post', `/company/tasks/${taskId}/bugs`, { title: 'Broken' });
            const bugId = String(bug.body.data._id ?? bug.body.data.id);
            expect((await as('member', 'patch', `/company/task-bugs/${bugId}`, { title: 'Still broken' })).status).toBe(200);
            expect((await as('teamLead', 'patch', `/company/task-bugs/${bugId}`, { title: 'Not mine' })).status).toBe(strict ? 403 : 200);
            expect((await as('owner', 'delete', `/company/task-bugs/${bugId}`)).status).toBe(200);
        });

        it("a comment's recording is changed by its author or someone who may edit the task", async () => {
            const { taskId } = await task();
            const comment = await as('member', 'post', `/company/tasks/${taskId}/activities`, { content: 'Voice to follow' });
            const activityId = String(comment.body.data._id ?? comment.body.data.id);
            const audio = { audio: { url: 'https://files.example/a.webm', storageKey: 'a.webm' } };
            expect((await as('teamLead', 'post', `/company/task-activities/${activityId}/audio`, audio)).status).toBe(strict ? 403 : 200);
            expect((await as('member', 'post', `/company/task-activities/${activityId}/audio`, audio)).status).toBe(200);
        });
    });

    // ── Stages and modules ────────────────────────────────────────────────────
    describe("a project's task modules", () => {
        it.each(['admin', 'owner', 'inCharge', 'roleManager'] as Who[])('%s adds modules in every mode', async (person) => {
            const projectId = await project();
            expect((await as(person, 'post', `/company/projects/${projectId}/modules`, { name: `Module ${++sequence}` })).status).toBe(201);
        });
        it.each(['member', 'teamLead', 'client'] as Who[])('%s adds modules only while the rule is not enforced', async (person) => {
            const projectId = await project();
            expect((await as(person, 'post', `/company/projects/${projectId}/modules`, { name: `Module ${++sequence}` })).status).toBe(strict ? 403 : 201);
            expect((await as(person, 'get', `/company/projects/${projectId}/modules`)).status).toBe(200);
        });
        it('a module is checked against its own project, not the one in the address', async () => {
            const mine = await project();
            const created = await as('owner', 'post', `/company/projects/${mine}/modules`, { name: `Module ${++sequence}` });
            const moduleId = String(created.body.data._id ?? created.body.data.id);
            // The member is on `mine` too, but only as a member.
            expect((await as('member', 'put', `/company/projects/${mine}/modules/${moduleId}`, { name: 'Renamed' })).status).toBe(strict ? 403 : 200);
        });
    });

    // ── Cost ──────────────────────────────────────────────────────────────────
    it('capabilities cost the same few queries for 2 tasks or 12', async () => {
        const mongoose = (await import('mongoose')).default;
        const { TaskAccessService } = await import('../../src/modules/access-control/task-access.service');
        const projectId = await project();
        const ids = [];
        for (let i = 0; i < 12; i++) ids.push(await f.createTask(projectId, who.member.userId));
        const { Task, Project } = f.models as any;
        const tasks = await Task.find({ _id: { $in: ids.map(oid) } }).select('projectId createdBy assignedToId').lean();
        const projectRef = await Project.findById(projectId).select('createdById companyId').lean();
        const user = { userId: who.teamLead.userId, companyId: f.companyId, role: 'User' };
        const count = async (n: number) => {
            let queries = 0;
            mongoose.set('debug', () => { queries++; });
            try {
                await TaskAccessService.capabilitiesFor(user, projectRef, tasks.slice(0, n));
            } finally {
                mongoose.set('debug', false);
            }
            return queries;
        };
        const two = await count(2);
        const twelve = await count(12);
        if (process.env.ACCESS_QUERY_REPORT) {
            (await import('fs')).appendFileSync(process.env.ACCESS_QUERY_REPORT, `task-write ${JSON.stringify(modes)} ${JSON.stringify({ two, twelve })}\n`);
        }
        expect(twelve).toBe(two);
        if (!strict) expect(two).toBe(0);
    });

    // ── What is logged ────────────────────────────────────────────────────────
    it('logs only in shadow and enforce, with ids and reason codes only', async () => {
        const { taskId } = await task();
        await as('outsider', 'put', `/company/tasks/${taskId}`, { title: 'Edited' });
        const logs = ruleLogs();
        if (!strict && !shadow) {
            expect(logs).toEqual([]);
            return;
        }
        expect(reasonsFor('outsider')).toContain('TASK_EDIT_NOT_AUTHORIZED');
        expect(JSON.stringify(logs)).not.toContain('@');
        for (const entry of logs) {
            expect(Object.keys(entry).every((key) => ['accessRule', 'mode', 'reason', 'userId', 'companyId', 'resourceType', 'resourceId'].includes(key))).toBe(true);
        }
    });
}
