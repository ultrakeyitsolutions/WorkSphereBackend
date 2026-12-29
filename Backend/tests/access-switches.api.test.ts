/**
 * The simple On / Off switches through the real Express app, against an isolated in-memory MongoDB
 * (synthetic companies and people only). The platform rules project-write, task-write and
 * member-permissions stay off, as on the live server: the switches must work by themselves.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const RULE = 'organization-permissions' as const;
type Who = keyof AccessFixture['actors'];

describe('simple access switches', () => {
    let f: AccessFixture;
    let a = '';
    let tech = '';
    let beta = '';
    let rules: typeof import('../src/modules/access-control/access-rules');
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let models: typeof import('../src/modules/organization/permissions/org-permission.models');
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let ProjectAccessService: typeof import('../src/modules/access-control/project-access.service').ProjectAccessService;
    let TaskAccessService: typeof import('../src/modules/access-control/task-access.service').TaskAccessService;
    let run: typeof import('../src/modules/access-control/access-context').runWithAccessContext;
    const oid = (id: string) => new Types.ObjectId(id);
    const api = (path: string) => `/organization-permissions/switches${path}`;
    const dept = () => ({ targetType: 'DEPARTMENT', targetId: tech });
    const team = () => ({ targetType: 'TEAM', targetId: f.teamId });
    const person = (who: Who) => ({ targetType: 'MEMBER', targetId: f.actors[who].userId });
    const user = (who: Who) => ({ userId: f.actors[who].userId, companyId: a, role: f.actors[who].role });

    const ok = (res: any) => { expect(res.status, JSON.stringify(res.body)).toBe(200); return res.body.data; };
    const start = async (precedence = 'CLOSEST') => {
        const preview = ok(await f.as('admin', 'post', api('/mode/preview'), { precedence }));
        return ok(await f.as('admin', 'post', api('/mode'), { precedence, confirm: true, companyRevision: preview.companyRevision }));
    };
    const turn = async (target: { targetType: string; targetId: string }, key: string, value: string, kind = 'ACTION') => {
        if (target.targetType === 'MEMBER') return ok(await f.as('admin', 'post', api('/apply'), { ...target, kind, key, value }));
        const preview = ok(await f.as('admin', 'post', api('/preview'), { ...target, kind, key, value }));
        ok(await f.as('admin', 'post', api('/apply'), { ...target, kind, key, value, confirm: true, companyRevision: preview.companyRevision }));
        return preview;
    };
    /** Creating a project: refused by the switch (403) or let through to validation (400). */
    const canCreate = async (who: Who) => (await f.as(who, 'post', '/company/projects', {})).status !== 403;
    const attempt = (fn: () => Promise<void>) => run(async () => { try { await fn(); return true; } catch (e: any) { if (e?.statusCode === 403) return false; throw e; } });
    const project = async () => (await f.models.Project.findById(await f.createProject()).lean()) as any;
    const page = (who: Who, key: string) => run(async () => {
        const { ModuleAccessService } = await import('../src/modules/companyadmin/module-access/module-access.service');
        return (await ModuleAccessService.getEffectiveMemberModuleAccess(a, f.actors[who].userId)).effectiveModules[key as 'chat'];
    });

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rules = await import('../src/modules/access-control/access-rules');
        rollout = await import('../src/modules/organization/organization-rollout');
        models = await import('../src/modules/organization/permissions/org-permission.models');
        ({ Team } = await import('../src/modules/teams/team.model'));
        ({ ProjectAccessService } = await import('../src/modules/access-control/project-access.service'));
        ({ TaskAccessService } = await import('../src/modules/access-control/task-access.service'));
        ({ runWithAccessContext: run } = await import('../src/modules/access-control/access-context'));
        await Promise.all([models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes()]);
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        rules.setCompanyRuleModeForTests(RULE, a, 'enforce');
        tech = ok2(await f.as('admin', 'post', '/departments', { name: 'Tech' }));
        // The fixture team is in Tech with the member; Beta is a second team of Tech.
        await Team.updateOne({ _id: oid(f.teamId) }, { $set: { organizationDepartmentId: oid(tech) }, $addToSet: { memberIds: oid(f.actors.member.userId) } });
        const made: any = await Team.create({ companyId: f.companyA._id, name: 'Beta', memberIds: [], organizationDepartmentId: oid(tech), projectIds: [], createdBy: oid(f.actors.admin.userId) } as any);
        beta = String(made._id);
    }, DATABASE_START_TIMEOUT_MS);
    const ok2 = (res: any) => { expect(res.status, JSON.stringify(res.body)).toBe(201); return res.body.data.department.id as string; };

    beforeEach(async () => {
        await models.OrgPermissionPolicy.deleteMany({});
        await models.OrgPermissionState.deleteMany({});
        await f.models.CompanyModuleAccess.updateMany({}, { $unset: { groupOverrides: 1 } });
        await f.models.User.updateMany({}, { $set: { grantedPermissions: [], revokedPermissions: [] } });
        await f.models.CompanyMember.updateMany({}, { $set: { grantedPermissions: [], revokedPermissions: [] } });
        await Team.updateOne({ _id: oid(beta) }, { $set: { memberIds: [] } });
    });
    afterAll(async () => {
        rules?.setCompanyRuleModeForTests(RULE, a, null);
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    it('only Company Admins; nothing can be switched before the company starts', async () => {
        const query = `?targetType=DEPARTMENT&targetId=${tech}`;
        expect((await f.as('member', 'get', api('') + query)).status).toBe(403);
        expect((await f.as('member', 'post', api('/mode'), { precedence: 'CLOSEST', confirm: true, companyRevision: 0 })).status).toBe(403);
        expect(ok(await f.as('admin', 'get', api('') + query)).on).toBe(false);
        for (const body of [{ ...dept(), kind: 'ACTION', key: 'PROJECT_CREATE', value: 'OFF' }]) {
            expect((await f.as('admin', 'post', api('/preview'), body)).status).toBe(409);
        }
        expect((await f.as('admin', 'post', api('/apply'), { ...person('member'), kind: 'ACTION', key: 'PROJECT_CREATE', value: 'OFF' })).status).toBe(409);
        expect(await canCreate('member')).toBe(true);
    });

    it('starting changes nobody when nothing is set, and a stale preview is refused', async () => {
        const preview = ok(await f.as('admin', 'post', api('/mode/preview'), { precedence: 'CLOSEST' }));
        expect(preview.affected).toBe(0);
        await start();
        expect((await f.as('admin', 'post', api('/mode'), { precedence: 'DENY_WINS', confirm: true, companyRevision: preview.companyRevision })).status).toBe(409);
    });

    it('department, team and person: the closest setting wins at the endpoint, at once', async () => {
        await start();
        const preview = await turn(dept(), 'PROJECT_CREATE', 'OFF');
        expect(preview.losses).toBeGreaterThan(0);
        expect(await canCreate('member')).toBe(false);
        expect(await canCreate('outsider')).toBe(true);
        expect(await canCreate('admin')).toBe(true);
        await turn(team(), 'PROJECT_CREATE', 'ON');
        expect(await canCreate('member')).toBe(true);
        await turn(person('member'), 'PROJECT_CREATE', 'OFF');
        expect(await canCreate('member')).toBe(false);
        expect(await canCreate('teamLead')).toBe(true);
        await turn(person('member'), 'PROJECT_CREATE', 'DEFAULT');
        expect(await canCreate('member')).toBe(true);
        await turn(team(), 'PROJECT_CREATE', 'OFF');
        await turn(person('member'), 'PROJECT_CREATE', 'ON');
        expect(await canCreate('member')).toBe(true);
        expect(await canCreate('teamLead')).toBe(false);
    });

    it('in two teams Off wins, and leaving the team takes effect at once', async () => {
        await start();
        await turn(team(), 'PROJECT_CREATE', 'ON');
        await turn({ targetType: 'TEAM', targetId: beta }, 'PROJECT_CREATE', 'OFF');
        expect(await canCreate('member')).toBe(true);
        await Team.updateOne({ _id: oid(beta) }, { $addToSet: { memberIds: oid(f.actors.member.userId) } });
        expect(await canCreate('member')).toBe(false);
        await Team.updateOne({ _id: oid(beta) }, { $pull: { memberIds: oid(f.actors.member.userId) } });
        expect(await canCreate('member')).toBe(true);
    });

    it('edit and delete projects are refused and hidden although project-write is off', async () => {
        await start();
        const p = await project();
        const edit = () => attempt(() => ProjectAccessService.check(user('member') as any, p, 'EDIT', true, 'no'));
        const remove = (today: boolean) => attempt(() => ProjectAccessService.check(user('member') as any, p, 'DELETE', today, 'no'));
        const caps = async () => (await run(() => ProjectAccessService.capabilitiesFor(user('member') as any, [p], () => ({ canEdit: true, canManage: true, canDelete: false })))).get(String(p._id));
        expect(await edit()).toBe(true);
        expect(await remove(false)).toBe(false);
        await turn(team(), 'PROJECT_UPDATE', 'OFF');
        await turn(team(), 'PROJECT_DELETE', 'ON');
        expect(await edit()).toBe(false);
        expect(await remove(false)).toBe(true);
        expect(await caps()).toEqual({ canEdit: false, canManage: false, canDelete: true });
        await turn(team(), 'PROJECT_DELETE', 'OFF');
        expect(await remove(true)).toBe(false);
        // On never reaches a project the person has nothing to do with.
        await turn(person('outsider'), 'PROJECT_DELETE', 'ON');
        expect(await attempt(() => ProjectAccessService.check(user('outsider') as any, p, 'DELETE', false, 'no'))).toBe(false);
    });

    it('tasks and quick meetings are refused too; progress on one\u2019s own task stays', async () => {
        await start();
        const p = await project();
        const task: any = await f.models.Task.findById(await f.createTask(String(p._id), f.actors.member.userId)).lean();
        const check = (action: any) => attempt(() => TaskAccessService.check(user('member') as any, { project: p, task }, action, true, 'no'));
        const quick = async () => (await f.as('member', 'post', '/company/calendar/quick-meeting', {})).status;
        for (const key of ['TASK_CREATE', 'TASK_UPDATE', 'TASK_ASSIGN', 'TASK_DELETE', 'QUICK_MEETING_CREATE']) await turn(dept(), key, 'OFF');
        expect([await check('CREATE'), await check('EDIT'), await check('ASSIGN'), await check('DELETE')]).toEqual([false, false, false, false]);
        expect([await check('WORK'), await check('VIEW'), await check('CONTRIBUTE')]).toEqual([true, true, true]);
        const refused = await f.as('member', 'post', '/company/calendar/quick-meeting', {});
        expect(refused.status).toBe(403);
        await turn(dept(), 'QUICK_MEETING_CREATE', 'DEFAULT');
        expect(await quick()).not.toBe(403);
    });

    describe('creating tasks, without the switches (Positions and Individuals)', () => {
        const create = (p: any, who: Who = 'member') => attempt(() => TaskAccessService.check(user(who) as any, { project: p }, 'CREATE', true, 'no'));
        const button = (p: any, who: Who = 'member') => run(() => TaskAccessService.mayCreate(user(who) as any, p, true));
        const publish = async (targetType: string, targetKey: string, extra: object, state: string) => {
            await models.OrgPermissionPolicy.create({ companyId: oid(a), targetType, targetKey, status: 'PUBLISHED', revision: 1, createdBy: oid(f.actors.admin.userId), rules: [{ permission: 'TASK_CREATE', state, scope: null }], ...extra } as any);
            await models.OrgPermissionState.updateOne({ companyId: oid(a) }, { $inc: { revision: 1 } }, { upsert: true });
        };
        const individually = async (changes: object) => ok(await f.as('admin', 'put', '/company/users/permissions', { userIds: [f.actors.member.userId], changes }));
        const shown = async () => {
            const effective = ok(await f.as('admin', 'get', `/organization-permissions/effective/${f.actors.member.userId}`)).permissions.find((r: any) => r.permission === 'TASK_CREATE');
            const individual = ok(await f.as('admin', 'get', `/company/users/permissions/${f.actors.member.userId}`)).permissions.find((r: any) => r.key === 'TASK_CREATE');
            return [effective.appliedNow, individual.effective];
        };

        it('nothing set: allowed, and the screens say so', async () => {
            const p = await project();
            expect([await create(p), await button(p)]).toEqual([true, true]);
            expect(await shown()).toEqual([true, true]);
        });

        it('an individual Deny is refused, shown as refused, and Default gives it back', async () => {
            const p = await project();
            await individually({ grant: [], revoke: ['TASK_CREATE'], reset: [] });
            expect([await create(p), await button(p)]).toEqual([false, false]);
            expect(await shown()).toEqual([false, false]);
            expect([await create(p, 'admin'), await create(p, 'teamLead')]).toEqual([true, true]);
            await individually({ grant: [], revoke: [], reset: ['TASK_CREATE'] });
            expect([await create(p), await button(p)]).toEqual([true, true]);
        });

        it('a position Deny reaches only the people in that position', async () => {
            const p = await project();
            await publish('ORGANIZATION_POSITION', 'POSITION:COMPANY:-:MEMBER', { position: 'MEMBER', contextType: 'COMPANY' }, 'DENY');
            expect([await create(p), await button(p)]).toEqual([false, false]);
            expect(await create(p, 'teamLead')).toBe(true);
        });

        it('converting a wishlist item is creating a task', async () => {
            const { WishlistService } = await import('../src/modules/wishlist/wishlist.service');
            const p = await project();
            await individually({ grant: [], revoke: ['TASK_CREATE'], reset: [] });
            const { ProjectService } = await import('../src/modules/companyadmin/projects/project.service');
            const opens = vi.spyOn(ProjectService, 'canAccessProject').mockResolvedValue(true);
            await expect(run(() => WishlistService.convertToTask(String(p._id), String(new Types.ObjectId()), a, f.actors.member.userId))).rejects.toMatchObject({ statusCode: 403 });
            opens.mockRestore();
        });
    });

    it('scheduling, changing and cancelling meetings and exporting are refused only while switched off', async () => {
        const id = String(new Types.ObjectId());
        const calls: Array<[string, any, string]> = [
            ['MEETING_CREATE', 'post', '/company/calendar/events'],
            ['MEETING_UPDATE', 'put', `/company/calendar/events/${id}`],
            ['MEETING_UPDATE', 'patch', `/company/calendar/events/${id}/reschedule`],
            ['MEETING_UPDATE', 'post', `/meetings/${id}/reschedule/propose`],
            ['MEETING_CREATE', 'post', '/meetings/requests'],
            ['MEETING_UPDATE', 'post', `/meetings/${id}/reschedule-request`],
            ['MEETING_DELETE', 'delete', `/company/calendar/events/${id}`],
            ['MEETING_DELETE', 'post', `/meetings/${id}/cancel`],
            ['REPORT_EXPORT', 'get', `/company/detailed-monitoring/employees/${id}/export`],
        ];
        const off = async (who: Who, [, method, path]: [string, any, string]) => {
            const res = await f.as(who, method, path, method === 'get' ? undefined : {});
            return res.status === 403 && /turned this off/.test(res.body.message);
        };
        await start();
        await turn(person('member'), 'detailed-monitoring', 'ON', 'PAGE');
        for (const call of calls) expect(await off('member', call), call.join(' ')).toBe(false);
        for (const key of ['MEETING_CREATE', 'MEETING_UPDATE', 'MEETING_DELETE', 'REPORT_EXPORT']) await turn(dept(), key, 'OFF');
        for (const call of calls.slice(0, 8)) expect(await off('member', call), call.join(' ')).toBe(true);
        expect(await off('admin', calls[0])).toBe(false);
        await turn(person('member'), 'MEETING_CREATE', 'ON');
        expect(await off('member', calls[0])).toBe(false);
        await turn(person('member'), 'MEETING_CREATE', 'OFF');
        expect(await off('member', calls[0])).toBe(true);
        await start('DENY_WINS');
        for (const call of calls) expect(await off('member', call), call.join(' ')).toBe(false);
    });

    it('tells each person which buttons to hide', async () => {
        const off = async (who: Who) => ok(await f.as(who, 'get', '/access/switched-off')).off.sort();
        expect(await off('member')).toEqual([]);
        await start();
        expect(await off('member')).toEqual([]);
        for (const key of ['MEETING_CREATE', 'MEETING_DELETE', 'QUICK_MEETING_CREATE']) await turn(dept(), key, 'OFF');
        expect(await off('member')).toEqual(['MEETING_CREATE', 'MEETING_DELETE', 'QUICK_MEETING_CREATE']);
        expect(await off('admin')).toEqual([]);
        await turn(person('member'), 'MEETING_CREATE', 'ON');
        expect(await off('member')).toEqual(['MEETING_DELETE', 'QUICK_MEETING_CREATE']);
        await start('DENY_WINS');
        expect(await off('member')).not.toContain('MEETING_DELETE');
    });

    it('transfers and approvals: given to a department or team only, and an Off above stays', async () => {
        const { OrgPermissionEngine } = await import('../src/modules/organization/permissions/org-permission-engine');
        const KEY = 'ORG_TRANSFER_BETWEEN_TEAMS';
        const decision = () => run(async () => (await OrgPermissionEngine.decisions(a, f.actors.member.userId, [KEY])).get(KEY)!);
        const read = async (t: { targetType: string; targetId: string }) => ok(await f.as('admin', 'get', api('') + '?' + new URLSearchParams(t).toString())).actions.find((r: any) => r.key === KEY);
        await start();
        expect(await read(team())).toMatchObject({ allowed: false, locked: null });
        await turn(team(), KEY, 'ON');
        expect((await decision()).grants[0].scope).toBe('TEAM');
        expect(await read(team())).toMatchObject({ value: 'ON', allowed: true });
        expect(await read(person('member'))).toMatchObject({ allowed: true, locked: 'Set this for their department or team' });
        expect((await f.as('admin', 'post', api('/apply'), { ...person('member'), kind: 'ACTION', key: KEY, value: 'OFF' })).status).toBe(409);
        await turn(dept(), KEY, 'OFF');
        expect((await decision()).state).toBe('DENY');
        expect(await read(team())).toMatchObject({ allowed: false, locked: 'Turned off above. Turn it on there first' });
    });

    it('a department switch reaches every team and person inside, whatever they had; undo puts it back', async () => {
        const read = async (t: { targetType: string; targetId: string }, list = 'actions', key = 'PROJECT_CREATE') =>
            ok(await f.as('admin', 'get', api('') + '?' + new URLSearchParams(t).toString()))[list].find((r: any) => r.key === key);
        await start();
        await turn(team(), 'PROJECT_CREATE', 'ON');
        await turn(person('member'), 'PROJECT_CREATE', 'ON');
        // Off for the department: the team's and the person's own On no longer count.
        const preview = await turn(dept(), 'PROJECT_CREATE', 'OFF');
        expect(preview.replaces.total).toBe(2);
        expect(preview.losses).toBeGreaterThan(0);
        expect(await read(team())).toMatchObject({ value: 'DEFAULT', allowed: false, source: 'From Tech' });
        expect(await read(person('member'))).toMatchObject({ value: 'DEFAULT', allowed: false, source: 'From Tech' });
        expect(await read(dept())).toMatchObject({ exceptions: 0 });
        expect([await canCreate('member'), await canCreate('teamLead')]).toEqual([false, false]);
        // Undo from the history.
        const { change } = ok(await f.as('admin', 'get', api('/history'))).items[0];
        const undo = { ...dept(), kind: 'ACTION', key: 'PROJECT_CREATE', value: change.from, restore: change.replaced };
        const p = ok(await f.as('admin', 'post', api('/preview'), undo));
        ok(await f.as('admin', 'post', api('/apply'), { ...undo, confirm: true, companyRevision: p.companyRevision }));
        expect(await read(team())).toMatchObject({ value: 'ON', allowed: true });
        expect(await read(person('member'))).toMatchObject({ value: 'ON', allowed: true });
        // A team switch reaches its people, and afterwards one team or person can differ again.
        await turn(team(), 'PROJECT_CREATE', 'OFF');
        expect(await canCreate('member')).toBe(false);
        await turn(person('member'), 'PROJECT_CREATE', 'ON');
        expect([await canCreate('member'), await canCreate('teamLead')]).toEqual([true, false]);
        // A stale screen changes nothing, for people either.
        expect((await f.as('admin', 'post', api('/apply'), { ...dept(), kind: 'ACTION', key: 'PROJECT_CREATE', value: 'OFF', confirm: true, companyRevision: 0 })).status).toBe(409);
        expect(await canCreate('member')).toBe(true);
    });

    it('one Off tap on a department removes Edit and Delete from the project list, also for the creator', async () => {
        await start();
        const id = await f.createProject();
        await f.models.Project.updateOne({ _id: oid(id) }, { $set: { createdById: oid(f.actors.member.userId) } });
        const flags = async () => {
            const p = ok(await f.as('member', 'get', '/company/projects?limit=100'));
            const item = (p.projects ?? p.items ?? p.data ?? p).find((x: any) => x.id === id);
            return { canEdit: item.canEdit, canManage: item.canManage, canDelete: item.canDelete };
        };
        const row = async (t: { targetType: string; targetId: string }, key: string) =>
            ok(await f.as('admin', 'get', api('') + '?' + new URLSearchParams(t).toString())).actions.find((r: any) => r.key === key);
        // Nothing set: the creator can delete, and the screen is told so.
        expect(await flags()).toEqual({ canEdit: true, canManage: true, canDelete: true });
        expect(await row(dept(), 'PROJECT_DELETE')).toMatchObject({ value: 'DEFAULT', allowed: false, ownByDefault: true });
        expect(await row(person('member'), 'PROJECT_DELETE')).toMatchObject({ value: 'DEFAULT', allowed: false, ownByDefault: true });
        // The department is already Off while the team has its own On: one more Off reaches everyone.
        for (const key of ['PROJECT_UPDATE', 'PROJECT_DELETE']) {
            await turn(dept(), key, 'OFF');
            await turn(team(), key, 'ON');
            expect((await row(dept(), key)).exceptions).toBeGreaterThan(0);
        }
        expect(await flags()).toEqual({ canEdit: true, canManage: true, canDelete: true });
        for (const key of ['PROJECT_UPDATE', 'PROJECT_DELETE']) {
            await turn(dept(), key, 'OFF');
            for (const t of [dept(), team(), person('member')]) expect(await row(t, key)).toMatchObject({ allowed: false, exceptions: 0 });
        }
        expect(await flags()).toEqual({ canEdit: false, canManage: false, canDelete: false });
        expect((await f.as('member', 'patch', `/company/projects/${id}`, { name: 'Changed' })).status).toBe(403);
        expect((await f.as('member', 'delete', `/company/projects/${id}`, { reason: 'No longer needed' })).status).toBe(403);
    });

    it('Delete On works on every project the person can open, also one visible to all; never a confidential one', async () => {
        await start();
        const make = async (options: object) => {
            const id = await f.createProject(options);
            // Not a member of it, and no team link: "visible to all" is the only way in.
            await f.models.ProjectTeamMember.deleteMany({ projectId: oid(id) });
            await Team.updateMany({}, { $pull: { projectIds: oid(id) } });
            return id;
        };
        const open = await make({ visibleToAll: true });
        const secret = await make({ visibleToAll: true, confidential: true });
        const list = async () => { const p = ok(await f.as('member', 'get', '/company/projects?limit=100')); return p.projects ?? p.items ?? p.data ?? p; };
        const canDelete = async () => (await list()).find((x: any) => x.id === open).canDelete;
        const task: any = await f.models.Task.findById(await f.createTask(open)).lean();
        const taskCaps = async () => (await run(() => TaskAccessService.capabilitiesFor(user('member') as any, { _id: oid(open) } as any, [task]))).map((c) => c.canDelete);
        const remove = async (id: string) => (await f.as('member', 'delete', `/company/projects/${id}`, { reason: 'No longer needed' })).status;
        expect([await canDelete(), await remove(open), await taskCaps()]).toEqual([false, 403, [false]]);
        await turn(dept(), 'PROJECT_DELETE', 'ON');
        await turn(dept(), 'TASK_DELETE', 'ON');
        expect([await canDelete(), await taskCaps()]).toEqual([true, [true]]);
        expect((await list()).some((x: any) => x.id === secret)).toBe(false);
        expect(await remove(secret)).toBe(403);
        await turn(dept(), 'PROJECT_DELETE', 'OFF');
        expect([await canDelete(), await remove(open)]).toEqual([false, 403]);
        await turn(person('member'), 'PROJECT_DELETE', 'ON');
        expect([await canDelete(), await remove(open)]).toEqual([true, 200]);
    });

    it('a department page switch reaches every team and person inside too', async () => {
        await start();
        await turn(team(), 'tasks', 'ON', 'PAGE');
        await turn(person('member'), 'tasks', 'ON', 'PAGE');
        const preview = await turn(dept(), 'tasks', 'OFF', 'PAGE');
        expect(preview.replaces.total).toBe(2);
        expect([await page('member', 'tasks'), await page('teamLead', 'tasks'), await page('outsider', 'tasks')]).toEqual([false, false, true]);
        const { change } = ok(await f.as('admin', 'get', api('/history'))).items[0];
        const undo = { ...dept(), kind: 'PAGE', key: 'tasks', value: change.from, restore: change.replaced };
        const p = ok(await f.as('admin', 'post', api('/preview'), undo));
        ok(await f.as('admin', 'post', api('/apply'), { ...undo, confirm: true, companyRevision: p.companyRevision }));
        await turn(dept(), 'tasks', 'DEFAULT', 'PAGE');
        expect([await page('member', 'tasks'), await page('teamLead', 'tasks')]).toEqual([true, true]);
        await turn(person('member'), 'tasks', 'DEFAULT', 'PAGE');
    });

    it('manager permissions are switches of one manager', async () => {
        const read = async (who: Who) => ok(await f.as('admin', 'get', api('') + '?' + new URLSearchParams(person(who)).toString())).manager;
        await start();
        expect(await read('member')).toBeNull();
        const before = await read('workspaceManager');
        expect(before.rows.length).toBeGreaterThan(10);
        const held = before.rows.filter((r: any) => r.allowed).map((r: any) => r.key);
        const key = held[0];
        const saved = await turn(person('workspaceManager'), key, 'OFF', 'MANAGER');
        expect(saved.from).toBe('ON');
        // Only that one changed.
        expect((await read('workspaceManager')).rows.filter((r: any) => r.allowed).map((r: any) => r.key)).toEqual(held.slice(1));
        expect((await f.as('admin', 'post', api('/apply'), { ...person('member'), kind: 'MANAGER', key, value: 'ON' })).status).toBe(409);
        expect((await f.as('admin', 'post', api('/preview'), { ...dept(), kind: 'MANAGER', key, value: 'ON' })).status).toBe(400);
        await turn(person('workspaceManager'), key, 'ON', 'MANAGER');
        expect((await read('workspaceManager')).rows.find((r: any) => r.key === key).allowed).toBe(true);
    });

    it('pages follow the same rule: department, team, person', async () => {
        await start();
        expect(await page('member', 'chat')).toBe(await page('outsider', 'chat'));
        await turn(dept(), 'tasks', 'OFF', 'PAGE');
        expect(await page('member', 'tasks')).toBe(false);
        expect(await page('outsider', 'tasks')).toBe(true);
        await turn(team(), 'tasks', 'ON', 'PAGE');
        expect(await page('member', 'tasks')).toBe(true);
        await turn(person('member'), 'tasks', 'OFF', 'PAGE');
        expect(await page('member', 'tasks')).toBe(false);
        const list = await f.as('admin', 'get', '/company/module-access/employees?limit=50');
        const row = (who: Who) => list.body.data.employees.find((e: any) => e.employeeId === f.actors[who].userId)?.effectiveAccess.tasks;
        expect([row('member'), row('teamLead'), row('outsider')]).toEqual([false, true, true]);
        await turn(person('member'), 'tasks', 'DEFAULT', 'PAGE');
        // Back to the old rules: group page switches stop applying.
        await start('DENY_WINS');
        await turn2Off();
        expect(await page('member', 'tasks')).toBe(true);
    });
    const turn2Off = async () => f.models.CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { groupOverrides: [{ targetKey: `TEAM:${f.teamId}`, overrides: { tasks: 'DENY' } }] } });

    it('the screen says what each switch does and why; history and undo data are kept', async () => {
        await start();
        await turn(dept(), 'PROJECT_CREATE', 'OFF');
        await turn(person('member'), 'PROJECT_CREATE', 'ON');
        const read = async (t: { targetType: string; targetId: string }) => ok(await f.as('admin', 'get', api('') + '?' + new URLSearchParams(t).toString()));
        const row = (view: any, key = 'PROJECT_CREATE') => view.actions.find((r: any) => r.key === key);
        expect(row(await read(dept()))).toMatchObject({ value: 'OFF', allowed: false, source: 'Set here', exceptions: 1 });
        expect(row(await read(team()))).toMatchObject({ value: 'DEFAULT', allowed: false, source: 'From Tech' });
        expect(row(await read(person('member')))).toMatchObject({ value: 'ON', allowed: true, inherits: false, source: 'Set for this person' });
        expect(row(await read(person('teamLead')))).toMatchObject({ value: 'DEFAULT', allowed: false, source: 'From Tech' });
        expect((await read(person('admin'))).editable).toBe(false);
        const history = ok(await f.as('admin', 'get', api('/history'))).items;
        expect(history[0].text).toContain('Create projects turned on for');
        expect(history[1].change).toMatchObject({ kind: 'ACTION', key: 'PROJECT_CREATE', from: 'DEFAULT', to: 'OFF' });
    });

    it('a group switch needs confirmation and the current revision, and keeps a prepared draft usable', async () => {
        await start();
        const body = { ...dept(), kind: 'ACTION', key: 'PROJECT_CREATE', value: 'OFF' };
        expect((await f.as('admin', 'post', api('/apply'), body)).status).toBe(400);
        expect((await f.as('admin', 'post', api('/apply'), { ...body, confirm: true, companyRevision: 0 })).status).toBe(409);
        expect((await f.as('admin', 'post', api('/preview'), { ...body, key: 'USER_PERMISSIONS_MANAGE' })).status).toBe(400);
        ok(await f.as('admin', 'put', '/organization-permissions/policy/draft', { target: dept(), rules: [{ permission: 'TASK_DELETE', state: 'DENY' }], draftVersion: null }));
        await turn(dept(), 'PROJECT_CREATE', 'OFF');
        const policy = ok(await f.as('admin', 'get', `/organization-permissions/policy?targetType=DEPARTMENT&targetId=${tech}`));
        expect(policy.draft.outdated).toBe(false);
        expect(policy.draft.rules.map((r: any) => r.permission).sort()).toEqual(['PROJECT_CREATE', 'TASK_DELETE']);
        const preview = ok(await f.as('admin', 'post', '/organization-permissions/policy/preview', { target: dept() }));
        ok(await f.as('admin', 'post', '/organization-permissions/policy/publish', { target: dept(), draftVersion: preview.basis.draftVersion, companyRevision: preview.basis.companyRevision, confirm: true }));
        expect(await canCreate('member')).toBe(false);
    });

    it('starting shows who gains and loses, and another company is never touched', async () => {
        // Old rules: department Deny beats team Allow.
        const publish = async (target: object, state: string) => {
            ok(await f.as('admin', 'put', '/organization-permissions/policy/draft', { target, rules: [{ permission: 'PROJECT_CREATE', state }], draftVersion: null }));
            const p = ok(await f.as('admin', 'post', '/organization-permissions/policy/preview', { target }));
            ok(await f.as('admin', 'post', '/organization-permissions/policy/publish', { target, draftVersion: p.basis.draftVersion, companyRevision: p.basis.companyRevision, confirm: true }));
        };
        await publish(dept(), 'DENY');
        await publish(team(), 'ALLOW');
        expect(await canCreate('member')).toBe(false);
        const preview = ok(await f.as('admin', 'post', api('/mode/preview'), { precedence: 'CLOSEST' }));
        const item = preview.items.find((i: any) => i.label === 'Create projects');
        expect(item.gains).toBeGreaterThan(0);
        expect(item.losses).toBe(0);
        await start();
        expect(await canCreate('member')).toBe(true);
        expect(await models.OrgPermissionState.countDocuments({ companyId: { $ne: f.companyA._id } })).toBe(0);
    });
});
