/**
 * What an admin ticks in "Promote to Manager" is what the new manager can really do: each
 * ticked permission opens its operation, each one left out stays closed.
 * Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const VIEW = ['DASHBOARD_VIEW', 'TEAMS_VIEW', 'TEAM_MEMBERS_VIEW', 'PROJECTS_VIEW', 'PROJECT_DETAILS_VIEW', 'TASKS_VIEW'];

describe('a promoted manager can use what was ticked', () => {
    let f: AccessFixture;
    let projectId: string;
    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = 'manager-permissions';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        projectId = await f.createProject();
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    // The outsider: an employee with no tie to the project, and no Module Access setting yet.
    const person = () => f.actors.outsider.userId;
    const promote = async (keys: string[], scope: object, accessLevel = 'FULL') => {
        await f.as('admin', 'post', `/companyadmin/managers/${person()}/demote`, {});
        const res = await f.as('admin', 'post', `/companyadmin/users/${person()}/role`, {
            role: 'MANAGER', workspaceAccess: true, accessLevel, permissions: keys.map((k) => `MANAGER_${k}`), ...scope,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const get = async (path: string) => (await f.as('outsider', 'get', `/manager${path}`)).status;

    it('one project, the eleven permissions of the screenshots', async () => {
        await promote([...VIEW, 'TASKS_CREATE', 'REPORTS_TEAM_VIEW', 'REPORTS_EMPLOYEE_VIEW', 'MEETINGS_MANAGE', 'REPORTS_EXPORT'], { projectIds: [projectId] });
        const me = (await f.as('outsider', 'get', '/manager-access/me')).body.data;
        expect(me).toMatchObject({ hasAccess: true, scope: { teams: 0, projects: 1 } });
        expect(me.permissions).toHaveLength(11);

        for (const path of ['/dashboard', '/teams', '/projects', `/projects/${projectId}`, `/projects/${projectId}/members`, `/projects/${projectId}/tasks`,
            '/tasks', '/reports/team-performance', '/reports/employee-performance', '/reports/export?reportType=summary']) {
            expect(await get(path), path).toBe(200);
        }
        const listed = await f.as('outsider', 'get', '/manager/projects');
        expect(listed.body.data.projects.map((p: any) => p.id)).toEqual([projectId]);
        for (const path of ['/employees', '/reports/attendance-timesheet', '/reports/escalations']) expect(await get(path), path).toBe(403);

        const created = await f.as('outsider', 'post', '/manager/tasks', { projectId, title: 'Made by the manager', priority: 'HIGH' });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
    });

    const ALL_TASKS = [...VIEW, 'TASKS_CREATE', 'TASKS_ASSIGN', 'TASKS_UPDATE'];
    const newTask = (body: object = {}) => f.as('outsider', 'post', '/manager/tasks', { projectId, title: 'Task', ...body });
    const row = async (id: string) => (await f.as('outsider', 'get', `/manager/tasks?projectId=${projectId}&limit=100`)).body.data.tasks.find((t: any) => t.id === id);

    it('create, change and give a task to someone in the project', async () => {
        await promote(ALL_TASKS, { projectIds: [projectId] });
        const people = (await f.as('outsider', 'get', `/manager/projects/${projectId}/assignees`)).body.data.map((p: any) => p.id);
        expect(people).toContain(f.actors.member.userId);
        expect(people).not.toContain(f.actors.client.userId);

        const created = await newTask({ assignedToId: f.actors.member.userId });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const id = String(created.body.data.task.id);
        expect(await row(id)).toMatchObject({ canUpdate: true, canAssign: true, assignedTo: { id: f.actors.member.userId } });

        const changed = await f.as('outsider', 'put', `/manager/tasks/${id}`, { title: 'Renamed', priority: 'URGENT', deliveryDate: '2027-01-10', companyId: f.companyB._id });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        expect(await row(id)).toMatchObject({ title: 'Renamed', priority: 'URGENT', dueDay: '2027-01-10' });

        const open = await f.models.Status.findOne({ companyId: f.companyA._id, name: 'Cancelled' });
        expect((await f.as('outsider', 'patch', `/manager/tasks/${id}/status`, { statusId: String(open!._id) })).status).toBe(200);
        const foreign = await f.models.Status.create({ companyId: f.companyB._id, name: 'Theirs', createdBy: f.actors.otherAdmin.userId } as any);
        expect((await f.as('outsider', 'patch', `/manager/tasks/${id}/status`, { statusId: String(foreign._id) })).status).toBe(400);

        const give = (to: string) => f.as('outsider', 'patch', `/manager/tasks/${id}/assign`, { assignedToId: to });
        expect((await give(f.actors.admin.userId)).status).toBe(200);
        expect((await give(f.actors.invitedManager.userId)).status).toBe(400);
        expect((await newTask({ assignedToIds: [f.actors.invitedManager.userId] })).status).toBe(400);
    });

    it('a project outside the assignment stays closed', async () => {
        const other = await f.createProject();
        await promote(ALL_TASKS, { projectIds: [projectId] });
        expect((await newTask({ projectId: other })).status).toBe(403);
        expect(await get(`/projects/${other}`)).toBe(403);
        expect(await get(`/projects/${other}/assignees`)).toBe(403);
    });

    it('View only changes nothing, whatever is ticked; Limited only what it lists', async () => {
        const task = await f.createTask(projectId);
        await promote(ALL_TASKS, { projectIds: [projectId] }, 'READ_ONLY');
        expect((await newTask()).status).toBe(403);
        expect((await f.as('outsider', 'put', `/manager/tasks/${task}`, { title: 'No' })).status).toBe(403);
        expect(await row(task)).toMatchObject({ canUpdate: false, canAssign: false });
        expect((await f.as('outsider', 'get', '/manager/projects')).body.data.projects[0]).toMatchObject({ canCreateTask: false });

        await promote(ALL_TASKS, { projectIds: [projectId], assignmentPermissions: ['MANAGER_TASKS_UPDATE'] }, 'LIMITED');
        expect((await newTask()).status).toBe(403);
        expect((await f.as('outsider', 'put', `/manager/tasks/${task}`, { title: 'Yes' })).status).toBe(200);
        expect(await row(task)).toMatchObject({ canUpdate: true, canAssign: false });
    });

    it('people, their attendance, timesheets and escalations follow their own permissions', async () => {
        const one = f.actors.member.userId;
        await promote([...VIEW, 'EMPLOYEE_PROFILE_VIEW', 'ESCALATIONS_VIEW'], { employeeIds: [one] });
        expect((await f.as('outsider', 'get', '/manager/employees')).body.data.employees.map((e: any) => e.id)).toEqual([one]);
        for (const path of ['', '/tasks', '/escalations']) expect(await get(`/employees/${one}${path}`), path).toBe(200);
        for (const path of ['/attendance', '/timesheets', '/performance']) expect(await get(`/employees/${one}${path}`), path).toBe(403);
        expect(await get(`/employees/${f.actors.teamLead.userId}`)).toBe(403);
    });
});
