/**
 * Baseline: who can do what, through the real app and a real database, per mode of
 * the `company-role` rule (tests/access-matrix{,.shadow,.enforce}.test.ts).
 *
 * This records behaviour; it does not approve it. Rows with `changesWith` are
 * known gaps that a later, switchable correction will close. Until then they
 * must keep passing, which proves nothing changed by accident. A rule that is
 * connected states its expectation per mode next to the old one.
 *
 * Explained in docs/ACCESS_CONTROL_BASELINE.md.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

import { AccessFixture, ActorName, createAccessFixture, Method, PASSWORD } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';
import type { AccessRule } from '../../src/modules/access-control/access-rules';

export type MatrixMode = 'off' | 'shadow' | 'enforce';

export function accessMatrixSuite(mode: MatrixMode): void {
const enforced = mode === 'enforce';

let f: AccessFixture;
const ruleLogs: any[] = [];
beforeAll(async () => {
    // The mode is read when the application loads, so it is set here, whatever the outer run says.
    process.env.ACCESS_RULES_ENFORCED = enforced ? 'company-role' : '';
    process.env.ACCESS_RULES_SHADOW = mode === 'shadow' ? 'company-role' : '';
    f = await createAccessFixture();
    expect((await import('../../src/modules/access-control/access-rules')).getRuleMode('company-role')).toBe(mode);
    const { logger } = await import('../../src/config/logger');
    const warn = logger.warn.bind(logger);
    vi.spyOn(logger, 'warn').mockImplementation(((entry: any, ...rest: any[]) => {
        if (entry?.accessRule === 'company-role') ruleLogs.push(entry);
        return (warn as any)(entry, ...rest);
    }) as any);
}, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { vi.restoreAllMocks(); await f?.stop(); }, 60_000);

const ALL: ActorName[] = ['admin', 'roleManager', 'invitedManager', 'workspaceManager', 'teamLead', 'member', 'client', 'outsider', 'otherAdmin'];
// otherAdmin is admin of company B and only an employee here. Off and shadow: keeps the admin
// role from B. Enforce: gets exactly what `outsider`, another employee, gets.
const ADMINS: ActorName[] = enforced ? ['admin'] : ['admin', 'otherAdmin'];
const ON_PROJECT: ActorName[] = [...ADMINS, 'teamLead', 'member', 'client'];

interface Row {
    what: string;
    method: Method;
    /** Builds fresh data for every call, so results cannot influence each other. */
    path: (actor: ActorName) => string | Promise<string>;
    body?: () => object | Promise<object>;
    allowed: ActorName[];
    /** Status for allowed people. 400 = past the access checks, stopped by input validation. */
    ok?: number;
    /** A known gap: the correction that will change this row. */
    changesWith?: AccessRule | 'later phase';
}

const project = (options?: Parameters<AccessFixture['createProject']>[0]) => f.createProject(options);
const task = async () => f.createTask(await project());
const reason = () => ({ reason: 'Baseline check' });
let unique = 0;

const check = (rows: Row[]) => {
    it.each(rows.map((row) => [row.what + (row.changesWith ? ` [gap: ${row.changesWith}]` : ''), row] as const))('%s', async (_title, row) => {
        const actual: Record<string, number> = {};
        const expected: Record<string, number> = {};
        for (const actor of ALL) {
            const response = await f.as(actor, row.method, await row.path(actor), await row.body?.());
            actual[actor] = response.status;
            expected[actor] = row.allowed.includes(actor) ? row.ok ?? 200 : 403;
        }
        expect(actual).toEqual(expected);
    }, 60_000);
};

describe('projects', () => {
    check([
        { what: 'open a project', method: 'get', path: async () => `/company/projects/${await project()}`, allowed: ON_PROJECT },
        { what: 'open a confidential project (team link does not count)', method: 'get', path: async () => `/company/projects/${await project({ confidential: true })}`, allowed: [...ADMINS, 'member', 'client'] },
        { what: 'open a project visible to all', method: 'get', path: async () => `/company/projects/${await project({ visibleToAll: true })}`, allowed: ALL },
        {
            what: 'create a project (clients too)', method: 'post', path: () => '/company/projects', ok: 422, allowed: ALL, changesWith: 'project-write',
        },
        { what: 'edit a project without being able to open it', method: 'patch', path: async () => `/company/projects/${await project()}`, body: () => ({ description: 'Baseline' }), allowed: ALL, changesWith: 'project-write' },
        { what: 'edit a confidential project', method: 'patch', path: async () => `/company/projects/${await project({ confidential: true })}`, body: () => ({ description: 'Baseline' }), allowed: ALL, changesWith: 'project-write' },
        { what: 'archive a project', method: 'patch', path: async () => `/company/projects/${await project()}/archive`, allowed: ALL, changesWith: 'project-write' },
        { what: 'put a project on hold', method: 'patch', path: async () => `/company/projects/${await project()}/hold`, allowed: ALL, changesWith: 'project-write' },
        { what: 'pin a project', method: 'patch', path: async () => `/company/projects/${await project()}/pin`, allowed: ALL, changesWith: 'project-write' },
        { what: "delete someone else's project", method: 'delete', path: async () => `/company/projects/${await project()}`, body: reason, allowed: ADMINS },
        { what: 'delete a project you created', method: 'delete', path: async (actor) => `/company/projects/${await project({ createdBy: f.actors[actor].userId })}`, body: reason, allowed: ALL },
    ]);

    it('an edit by someone who cannot open the project is really saved [gap: project-write]', async () => {
        const id = await project({ confidential: true });
        expect((await f.as('outsider', 'get', `/company/projects/${id}`)).status).toBe(403);
        expect((await f.as('outsider', 'patch', `/company/projects/${id}`, { description: 'Changed by outsider' })).status).toBe(200);
        expect((await f.models.Project.findById(id).lean())?.description).toBe('Changed by outsider');
    });
});

describe('tasks', () => {
    check([
        { what: 'list the tasks of a project', method: 'get', path: async () => `/company/projects/${await project()}/tasks`, allowed: ON_PROJECT },
        { what: 'create a task', method: 'post', path: () => '/company/tasks', body: async () => ({ projectId: await project(), title: 'Baseline' }), ok: 201, allowed: ON_PROJECT },
        { what: 'open a task', method: 'get', path: async () => `/company/tasks/${await task()}`, allowed: ON_PROJECT },
        { what: 'archive a task', method: 'patch', path: async () => `/company/tasks/${await task()}/archive`, allowed: ON_PROJECT },
        { what: "delete someone else's task", method: 'delete', path: async () => `/company/tasks/${await task()}`, body: reason, allowed: ADMINS },
        { what: 'edit a task without access to its project', method: 'put', path: async () => `/company/tasks/${await task()}`, body: () => ({ title: 'Baseline' }), allowed: ALL, changesWith: 'task-write' },
        { what: 'cancel a task', method: 'post', path: async () => `/company/tasks/${await task()}/cancel`, body: reason, allowed: ALL, changesWith: 'task-write' },
        { what: 'read a task recurrence', method: 'get', path: async () => `/company/tasks/${await task()}/recurrence`, allowed: ALL, changesWith: 'task-write' },
        { what: 'remove a task recurrence', method: 'delete', path: async () => `/company/tasks/${await task()}/recurrence`, allowed: ALL, changesWith: 'task-write' },
        { what: 'read the bugs of a task', method: 'get', path: async () => `/company/tasks/${await task()}/bugs`, allowed: ALL, changesWith: 'task-write' },
        { what: 'read the activity of a task', method: 'get', path: async () => `/company/tasks/${await task()}/activities`, allowed: ALL, changesWith: 'task-write' },
        { what: 'read the attachments of a task', method: 'get', path: async () => `/company/tasks/${await task()}/attachments`, allowed: ALL, changesWith: 'task-write' },
        { what: 'read the task form data of a project', method: 'get', path: async () => `/company/projects/${await project()}/task-context`, allowed: ALL, changesWith: 'task-write' },
        { what: 'read the people on a project', method: 'get', path: async () => `/company/projects/${await project()}/members`, allowed: ALL, changesWith: 'task-write' },
        { what: 'create a company-wide task status', method: 'post', path: () => '/company/statuses', body: () => ({ name: `Baseline ${++unique}` }), ok: 201, allowed: ADMINS },
    ]);
});

describe('admin data reachable by members', () => {
    const statusUpdate = async () => f.createStatusUpdate(f.actors.member.userId);
    check([
        { what: 'read the company calendar credentials setup', method: 'get', path: () => '/company/calendar/oauth/google/config', allowed: ALL, changesWith: 'admin-endpoints' },
        { what: 'replace the company calendar credentials', method: 'post', path: () => '/company/calendar/oauth/google/config', body: () => ({ clientId: 'baseline-id', clientSecret: 'baseline-value' }), allowed: ALL, changesWith: 'admin-endpoints' },
        { what: 'see own calendar connection status (stays open)', method: 'get', path: () => '/company/calendar/oauth/status', allowed: ALL },
        { what: 'read the company status overview', method: 'get', path: () => '/company/status-updates/overview', allowed: ALL, changesWith: 'admin-endpoints' },
        { what: "read everyone's status updates", method: 'get', path: () => '/company/status-updates/company', allowed: ALL, changesWith: 'admin-endpoints' },
        { what: "give feedback on anyone's status update", method: 'post', path: async () => `/company/status-updates/${await statusUpdate()}/feedback`, body: () => ({ comment: 'Baseline' }), ok: 201, allowed: ALL, changesWith: 'admin-endpoints' },
        { what: "open one colleague's status update", method: 'get', path: async () => `/company/status-updates/${await statusUpdate()}`, allowed: [...ADMINS, 'member'] },
    ]);
});

describe('admin-only areas', () => {
    check([
        ...['/company/invitations', '/company/org-chart', '/company/managers', '/company/deletion-logs', '/company/module-access/global', '/escalations/rules']
            .map((path): Row => ({ what: `GET ${path}`, method: 'get', path: () => path, allowed: ADMINS })),
        { what: "change a member's role", method: 'post', path: () => `/company/users/${f.actors.outsider.userId}/role`, body: () => ({ role: 'EMPLOYEE' }), allowed: ADMINS },
        { what: "open a member's performance review", method: 'get', path: () => `/company/users/${f.actors.member.userId}/performance`, allowed: ADMINS },
        { what: 'open live monitoring', method: 'get', path: () => '/company/live-monitoring/overview', allowed: ADMINS },
        { what: 'open shifts (module off by default)', method: 'get', path: () => '/company/shifts', allowed: ADMINS },
    ]);
});

describe('managers', () => {
    const byRoleName: Pick<Row, 'method' | 'allowed' | 'changesWith'> = { method: 'get', allowed: [...ADMINS, 'roleManager'], changesWith: 'manager-identity' };
    check([
        { ...byRoleName, what: 'escalation dashboard: only role-based managers', path: () => '/escalations/dashboard' },
        { ...byRoleName, what: 'escalation cases: only role-based managers', path: () => '/escalations/cases' },
        { ...byRoleName, what: 'company meetings: only role-based managers', path: () => '/meetings/company' },
        { ...byRoleName, what: 'team meetings: only role-based managers', path: () => '/meetings/team' },
        { what: 'manager workspace: only with the module grant', method: 'get', path: () => '/manager/dashboard', allowed: [...ADMINS, 'workspaceManager'] },
    ]);

    it('"promote" and "change role" leave different results, and neither opens the workspace', async () => {
        const { User, CompanyMember, Role } = f.models;
        const person = async (name: string) => {
            const userRole = await Role.findOne({ name: 'User' });
            const user: any = await User.create({ name, email: `${name}@access.example`, password: 'unused', role: userRole!._id, companyId: f.companyA._id } as any);
            const outsider: any = await CompanyMember.findOne({ userId: f.actors.outsider.userId }).lean();
            await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: 'EMPLOYEE', roleId: outsider.roleId, designationId: outsider.designationId } as any);
            return user;
        };
        const state = async (user: any) => {
            const fresh: any = await User.findById(user._id).populate('role').lean();
            const member = await CompanyMember.findOne({ userId: user._id }).lean();
            const token = f.tokenFor(fresh, fresh.role.name, f.companyA);
            return {
                role: fresh.role.name, memberType: member?.memberType,
                workspace: (await f.send(token, 'get', '/manager/dashboard')).status,
                escalations: (await f.send(token, 'get', '/escalations/dashboard')).status,
            };
        };

        const promoted = await person('promoted');
        expect((await f.as('admin', 'post', '/company/managers/promote', { employeeId: String(promoted._id) })).status).toBe(201);
        expect(await state(promoted)).toEqual({ role: 'User', memberType: 'MANAGER', workspace: 403, escalations: 403 });

        const changed = await person('changed');
        expect((await f.as('admin', 'post', `/company/users/${changed._id}/role`, { role: 'MANAGER' })).status).toBe(200);
        expect(await state(changed)).toEqual({ role: 'MANAGER', memberType: 'MANAGER', workspace: 403, escalations: 200 });
    });
});

describe('modules outside Module Access', () => {
    check([
        { what: 'sticky notes have no module check', method: 'get', path: () => '/sticky-notes', allowed: ALL },
        { what: 'calls have no module check', method: 'get', path: () => '/calls', allowed: ALL },
    ]);
});

describe('company boundaries', () => {
    it(enforced
        ? 'an admin of B who signs in to A as an employee is an employee of A'
        : 'an admin of B who signs in to A as an employee is treated as an admin of A [gap: company-role]', async () => {
        const login = await request(f.app).post('/api/auth/login')
            .send({ email: f.actors.otherAdmin.email, password: PASSWORD, workspace: 'access-a' });
        expect(login.status).toBe(200);
        expect(login.body.data.user.role).toBe(enforced ? 'User' : 'COMPANY_ADMIN');

        const text = JSON.stringify(login.body.data);
        const token = login.body.data.accessToken ?? /"accessToken":"([^"]+)"/.exec(text)?.[1];
        expect((await f.send(token, 'get', '/company/invitations')).status).toBe(enforced ? 403 : 200);
        const id = await project({ confidential: true });
        expect((await f.send(token, 'delete', `/company/projects/${id}`, reason())).status).toBe(enforced ? 403 : 200);
    });

    it("nobody signed in to A can open, change or delete B's project", async () => {
        const id = await project({ company: f.companyB, createdBy: f.actors.otherAdmin.userId });
        for (const actor of ALL) {
            const statuses = [
                (await f.as(actor, 'get', `/company/projects/${id}`)).status,
                (await f.as(actor, 'patch', `/company/projects/${id}`, { description: 'x' })).status,
                (await f.as(actor, 'delete', `/company/projects/${id}`, reason())).status,
            ];
            expect(statuses.every((status) => status === 403 || status === 404), `${actor}: ${statuses}`).toBe(true);
        }
        expect(await f.models.Project.exists({ _id: id, description: null, deletedAt: null })).toBeTruthy();
    }, 60_000);

    it('a session for a company the person does not belong to is refused', async () => {
        const user: any = await f.models.User.findById(f.actors.member.userId).lean();
        const response = await f.send(f.tokenFor(user, 'User', f.companyB), 'get', '/company/projects');
        expect(response.status).toBe(403);
    });

    it('requests without a session are refused', async () => {
        expect((await f.send(null, 'get', '/company/projects')).status).toBe(401);
    });
});

describe('per-member switches', () => {
    const setPermissions = (changes: object) => f.models.User.updateOne({ _id: f.actors.outsider.userId }, { $set: { grantedPermissions: [], revokedPermissions: [], ...changes } });
    const permissionId = async (name: string) => (await f.models.Permission.findOne({ name }))!._id;
    const setModule = (overrides: object) => f.models.CompanyModuleAccess.updateOne(
        { companyId: f.companyA._id },
        { $pull: { employeeOverrides: { employeeId: f.actors.outsider.userId } } } as any
    ).then(() => f.models.CompanyModuleAccess.updateOne(
        { companyId: f.companyA._id },
        { $push: { employeeOverrides: { employeeId: f.actors.outsider.userId, overrides } } } as any
    ));

    it('switching off "Edit projects" works', async () => {
        await setPermissions({ revokedPermissions: [await permissionId('PROJECT_UPDATE')] });
        expect((await f.as('outsider', 'patch', `/company/projects/${await project()}`, { description: 'x' })).status).toBe(403);
        await setPermissions({});
    });

    it('granting "Delete projects" has no effect [gap: project-write]', async () => {
        await setPermissions({ grantedPermissions: [await permissionId('PROJECT_DELETE')] });
        expect((await f.as('outsider', 'delete', `/company/projects/${await project({ visibleToAll: true })}`, reason())).status).toBe(403);
        await setPermissions({});
    });

    it('switching off "Create quick meetings" has no effect [gap: later phase]', async () => {
        await setPermissions({ revokedPermissions: [await permissionId('QUICK_MEETING_CREATE')] });
        // 400, not 403: the request got past every access check to input validation.
        expect((await f.as('outsider', 'post', '/meetings/instant', { provider: 'none' })).status).toBe(400);
        await setPermissions({});
    });

    it('monitoring and review screens follow the module, not the permission', async () => {
        const reviews = `/company/users/${f.actors.member.userId}/performance`;
        await setPermissions({ grantedPermissions: [await permissionId('LIVE_MONITORING_READ'), await permissionId('USER_REVIEW_READ')] });
        expect((await f.as('outsider', 'get', '/company/live-monitoring/overview')).status).toBe(403);
        expect((await f.as('outsider', 'get', reviews)).status).toBe(403);

        await setPermissions({});
        await setModule({ 'live-monitoring': 'ENABLED', 'user-reviews': 'ENABLED' });
        expect((await f.as('outsider', 'get', '/company/live-monitoring/overview')).status).toBe(200);
        // Works although the seeded catalogue has no USER_REVIEW_LINKS feature: the name lookup falls back to "USERS".
        expect(await f.models.CompanyModuleAccess.db.collection('features').countDocuments({ key: 'USER_REVIEW_LINKS' })).toBe(0);
        expect((await f.as('outsider', 'get', `/company/users/${f.actors.outsider.userId}/performance`)).status).toBe(200);
        // The module opens the screen; the service still limits whose review can be opened.
        expect((await f.as('outsider', 'get', reviews)).status).toBe(403);
        await setModule({});
    });

    it('a blocked module answers with the codes web and mobile rely on', async () => {
        await setModule({ projects: 'DISABLED' });
        const response = await f.as('outsider', 'get', '/company/projects');
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ success: false, errors: { code: 'MODULE_ACCESS_RESTRICTED', moduleKey: 'projects' } });
        await setModule({});
    });

    it('a client has the same default project permissions as an employee [gap: project-write]', async () => {
        const { computeEffectivePermissions } = await import('../../src/modules/permissions/effective-permissions');
        const populated = [{ path: 'role', populate: { path: 'permissions' } }, { path: 'grantedPermissions' }, { path: 'revokedPermissions' }];
        const permissionsOf = async (actor: ActorName) =>
            computeEffectivePermissions(await f.models.User.findById(f.actors[actor].userId).populate(populated as any).lean()).effectivePermissions.sort();
        expect(await permissionsOf('client')).toEqual(await permissionsOf('member'));
        expect(await permissionsOf('client')).toEqual(expect.arrayContaining(['PROJECT_CREATE', 'PROJECT_UPDATE']));
    });
});

describe('company-role log', () => {
    it(mode === 'shadow' ? 'records what enforce would change, and only that' : mode === 'enforce' ? 'records each refusal' : 'is silent when the rule is off', () => {
        if (mode === 'off') return expect(ruleLogs).toEqual([]);
        // Only otherAdmin loses a role here, and only the admin shortcut to B's project is stopped.
        const byActor = new Set(ruleLogs.map((entry) => `${entry.userId}:${entry.reason}`));
        expect(byActor.has(`${f.actors.otherAdmin.userId}:ADMIN_ROLE_NOT_HELD_IN_COMPANY`)).toBe(true);
        const allowed = new Set([
            `${f.actors.otherAdmin.userId}:ADMIN_ROLE_NOT_HELD_IN_COMPANY`,
            `${f.actors.admin.userId}:PROJECT_IN_OTHER_COMPANY`,
            `${f.actors.otherAdmin.userId}:PROJECT_IN_OTHER_COMPANY`,
        ]);
        expect([...byActor].filter((key) => !allowed.has(key))).toEqual([]);
        expect(JSON.stringify(ruleLogs)).not.toMatch(/@/);
    });
});
}
