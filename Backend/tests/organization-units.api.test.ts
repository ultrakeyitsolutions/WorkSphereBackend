/**
 * My Department and My Team through the real Express app (isolated in-memory MongoDB, synthetic
 * people): leaders see the units they lead and nothing else, every organization change counts on
 * the next request, and department-wide reports still need their switch.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { asCompanyBAdmin } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Who = keyof AccessFixture['actors'];

describe('organization units (My Department, My Team)', () => {
    let f: AccessFixture;
    let a = '';
    let seq = 0;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let Seat: any; let Position: any; let Department: any; let Team: any;
    const cm: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const ok = (res: any) => { expect(res.status, JSON.stringify(res.body)).toBe(200); return res.body.data; };
    const units = (who: Who, path: string) => f.as(who, 'get', `/organization-units${path}`);
    const status = async (who: Who, path: string) => (await units(who, path)).status;
    const names = async (who: Who, path: string) => (ok(await units(who, path)).items as any[]).map((p) => p.userId).sort();
    const uid = (...who: Who[]) => who.map((w) => f.actors[w].userId).sort();

    const dept = async (parentDepartmentId: string | null = null) => {
        const name = `Unit ${++seq}`;
        const res = await f.as('admin', 'post', '/departments', { name, ...(parentDepartmentId ? { parentDepartmentId } : {}) });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department.id as string;
    };
    const seat = (departmentId: string, who: Who, organizationalPosition = 'MEMBER', isPrimary = true) =>
        Seat.create({ companyId: oid(a), departmentId: oid(departmentId), companyMemberId: oid(cm[who]), organizationalPosition, isPrimary, assignedBy: oid(f.actors.admin.userId) });
    const team = async (departmentId: string | null, lead: Who | null, members: Who[] = [], projectIds: string[] = []) => String((await Team.create({
        companyId: oid(a), name: `Squad ${++seq}`, organizationDepartmentId: departmentId ? oid(departmentId) : null, leadId: lead ? oid(f.actors[lead].userId) : null,
        memberIds: members.map((m) => oid(f.actors[m].userId)), projectIds: projectIds.map(oid), createdBy: oid(f.actors.admin.userId),
    }))._id);
    const operator = (teamId: string, who: Who) => Position.create({
        companyId: oid(a), teamId: oid(teamId), companyMemberId: oid(cm[who]), userId: oid(f.actors[who].userId), position: 'TEAM_OPERATOR', assignedBy: oid(f.actors.admin.userId),
    });
    const turn = async (who: Who, key: string, value: string, kind = 'ACTION') =>
        ok(await f.as('admin', 'post', '/organization-permissions/switches/apply', { targetType: 'MEMBER', targetId: f.actors[who].userId, kind, key, value }));

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        const rules = await import('../src/modules/access-control/access-rules');
        const models = await import('../src/modules/organization/permissions/org-permission.models');
        ({ DepartmentMembership: Seat } = await import('../src/modules/organization/department-membership.model') as any);
        ({ TeamMembership: Position } = await import('../src/modules/teams/organization/team-membership.model') as any);
        ({ Department } = await import('../src/modules/organization/department.model') as any);
        ({ Team } = await import('../src/modules/teams/team.model') as any);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        await Promise.all([Seat, Position, Department, models.OrgPermissionPolicy, models.OrgPermissionState].map((m: any) => m.createIndexes()));
        rules.setCompanyRuleModeForTests('organization-permissions', a, 'enforce');
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        for (const who of ['member', 'teamLead', 'outsider', 'invitedManager', 'workspaceManager', 'client'] as const) {
            cm[who] = String((await (f.models.CompanyMember as any).findOne({ companyId: f.companyA._id, userId: oid(f.actors[who].userId) }).lean())._id);
        }
        const preview = ok(await f.as('admin', 'post', '/organization-permissions/switches/mode/preview', { precedence: 'CLOSEST' }));
        ok(await f.as('admin', 'post', '/organization-permissions/switches/mode', { precedence: 'CLOSEST', confirm: true, companyRevision: preview.companyRevision }));
    }, DATABASE_START_TIMEOUT_MS);
    beforeEach(async () => {
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        await Promise.all([Seat.deleteMany({ companyId: oid(a) }), Position.deleteMany({ companyId: oid(a) }), Team.deleteMany({ companyId: oid(a), _id: { $ne: oid(f.teamId) } })]);
    });
    afterAll(async () => { rollout?.setOrganizationFoundationForTests('off'); await f?.stop(); });

    it('a head sees every team and person of the department and its sub-departments, never another department', async () => {
        const [d, other] = [await dept(), await dept()];
        const sub = await dept(d);
        const [t1, t2, foreign] = [await team(d, 'teamLead', ['member']), await team(sub, null, ['invitedManager']), await team(other, null, ['workspaceManager'])];
        await seat(d, 'outsider', 'HEAD');
        await seat(d, 'member');

        expect(ok(await units('outsider', '/access'))).toMatchObject({ departments: [{ id: d, position: 'HEAD', acting: false }], teams: [] });
        const view = ok(await units('outsider', `/departments/${d}`));
        expect(view.teams.map((t: any) => t.id).sort()).toEqual([t1, t2].sort());
        expect(view.teams.find((t: any) => t.id === t1)).toMatchObject({ memberCount: 2, leads: [{ userId: f.actors.teamLead.userId }] });
        expect(view.heads.map((h: any) => h.userId)).toEqual(uid('outsider'));
        expect(view.subDepartments).toMatchObject([{ id: sub, teamCount: 1, memberCount: 1 }]);
        expect(view.totals).toMatchObject({ people: 4, teams: 2, subDepartments: 1, teamsWithoutLead: 1 });
        // A person of both the department and a team counts once; contact data is never sent.
        const members = await units('outsider', `/departments/${d}/members`);
        expect((ok(members).items as any[]).map((p) => p.userId).sort()).toEqual(uid('outsider', 'member', 'teamLead', 'invitedManager'));
        expect(members.text).not.toMatch(/@|email|phone/i);
        expect(await names('outsider', `/departments/${d}/members?teamId=${t1}`)).toEqual(uid('teamLead', 'member'));
        expect(ok(await units('outsider', `/departments/${d}/members?limit=1&page=2`))).toMatchObject({ pagination: { total: 4, totalPages: 4 }, items: [{}] });
        expect(await names('outsider', `/teams/${t2}/members`)).toEqual(uid('invitedManager'));

        for (const path of [`/departments/${other}`, `/departments/${other}/members`, `/teams/${foreign}`, `/teams/${foreign}/members`, `/departments/${d}/members?teamId=${foreign}`]) {
            expect(await status('outsider', path), path).toBe(404);
        }
        expect(await status('outsider', '/departments/not-an-id')).toBe(400);
        // Seeing the department does not make the head a manager or give any write access.
        expect((await f.as('outsider', 'patch', `/departments/${d}`, { name: 'Mine' })).status).toBeGreaterThanOrEqual(403);
        expect((await f.as('outsider', 'get', '/manager/teams')).status).toBe(403);
    });

    it('an assistant head sees the assigned department only', async () => {
        const [d, other] = [await dept(), await dept()];
        await seat(d, 'outsider', 'ASSISTANT_HEAD');
        await seat(other, 'member', 'HEAD');
        expect(ok(await units('outsider', '/access')).departments).toMatchObject([{ id: d, position: 'ASSISTANT_HEAD' }]);
        expect(await status('outsider', `/departments/${d}`)).toBe(200);
        expect(await status('outsider', `/departments/${other}`)).toBe(404);
    });

    it('a team lead and a team operator see their own team, never the department', async () => {
        const d = await dept();
        const [mine, sibling] = [await team(d, 'teamLead', ['outsider', 'member']), await team(d, null, ['invitedManager'])];
        await seat(d, 'outsider');
        await operator(mine, 'outsider');
        for (const [who, position] of [['outsider', 'TEAM_OPERATOR'], ['teamLead', 'TEAM_LEAD']] as const) {
            const access = ok(await units(who, '/access'));
            expect(access.departments).toEqual([]);
            expect(access.teams.find((t: any) => t.id === mine)).toMatchObject({ position });
            expect(await names(who, `/teams/${mine}/members`)).toEqual(uid('teamLead', 'outsider', 'member'));
            for (const path of [`/teams/${sibling}`, `/teams/${sibling}/members`, `/departments/${d}`, `/departments/${d}/members`]) expect(await status(who, path), path).toBe(404);
        }
        // Replaced operator: access moves with the position.
        await Position.updateMany({ teamId: oid(mine), companyMemberId: oid(cm.outsider) }, { $set: { status: 'ENDED' } });
        await operator(mine, 'member');
        expect(await status('outsider', `/teams/${mine}`)).toBe(404);
        expect(await status('member', `/teams/${mine}`)).toBe(200);
    });

    it('members, clients and other companies get nothing; a Company Admin opens every unit', async () => {
        const d = await dept();
        const t = await team(d, null, ['member']);
        await seat(d, 'member');
        expect(ok(await units('member', '/access'))).toMatchObject({ departments: [], teams: [] });
        expect(ok(await units('client', '/access'))).toMatchObject({ departments: [], teams: [] });
        for (const who of ['member', 'client'] as const) for (const path of [`/departments/${d}`, `/departments/${d}/members`, `/teams/${t}`, `/teams/${t}/members`]) expect(await status(who, path), `${who} ${path}`).toBe(404);
        expect(await status('admin', `/departments/${d}`)).toBe(200);
        expect(await names('admin', `/teams/${t}/members`)).toEqual(uid('member'));
        expect((await asCompanyBAdmin(f, 'get', `/organization-units/departments/${d}`)).status).toBe(404);
        rollout.setOrganizationFoundationForTests('pilot', [a, String(f.companyB._id)]);
        expect((await asCompanyBAdmin(f, 'get', `/organization-units/departments/${d}`)).status).toBe(404);
        rollout.setOrganizationFoundationForTests('off');
        expect(ok(await units('admin', '/access'))).toMatchObject({ departments: [], teams: [] });
        expect(await status('admin', `/departments/${d}`)).toBe(404);
    });

    it('every organization change counts on the next request', async () => {
        const [d, other] = [await dept(), await dept()];
        const version = async () => { const data = ok(await f.as('admin', 'get', `/departments/${d}/leadership`)); return (data.leadership ?? data).leadershipVersion ?? data.department?.leadershipVersion ?? 0; };
        const assign = async (who: Who) => {
            const res = await f.as('admin', 'post', `/departments/${d}/leadership/head`, { companyMemberId: cm[who], leadershipVersion: await version(), reason: 'test' });
            expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
        };
        await seat(d, 'outsider');
        await seat(d, 'teamLead');
        await assign('outsider');
        const teams = async () => (ok(await units('outsider', `/departments/${d}`)).teams as any[]).map((t) => t.id);
        const people = () => names('outsider', `/departments/${d}/members`);
        expect(await teams()).toEqual([]);

        const t = await team(d, null, ['member']);
        expect(await teams()).toEqual([t]);
        expect(await people()).toEqual(uid('outsider', 'teamLead', 'member'));
        await seat(d, 'invitedManager');
        expect(await people()).toContain(f.actors.invitedManager.userId);
        await Seat.updateOne({ companyMemberId: oid(cm.invitedManager), status: 'ACTIVE' }, { $set: { departmentId: oid(other) } });
        expect(await people()).not.toContain(f.actors.invitedManager.userId);
        await Team.updateOne({ _id: oid(t) }, { $set: { organizationDepartmentId: oid(other) } });
        expect(await teams()).toEqual([]);
        expect(await status('outsider', `/teams/${t}`)).toBe(404);

        // A new head: the previous one loses the department at once.
        await Seat.updateMany({ departmentId: oid(d), organizationalPosition: 'HEAD' }, { $set: { organizationalPosition: 'MEMBER' } });
        expect(await status('outsider', `/departments/${d}`)).toBe(404);
        await assign('teamLead');
        expect(await status('teamLead', `/departments/${d}`)).toBe(200);
        await Department.updateOne({ _id: oid(d) }, { $set: { status: 'ARCHIVED' } });
        expect(await status('teamLead', `/departments/${d}`)).toBe(404);
    });

    it('department reports need the Reports module and their own switch', async () => {
        const [d, other] = [await dept(), await dept()];
        const [project, secret, foreign] = [await f.createProject(), await f.createProject({ confidential: true }), await f.createProject()];
        await (f.models.ProjectTeamMember as any).deleteMany({ projectId: { $in: [project, secret, foreign].map(oid) } });
        const t = await team(d, null, ['member'], [project, secret]);
        const away = await team(other, null, ['invitedManager'], [foreign]);
        await seat(d, 'outsider', 'HEAD');
        await seat(d, 'teamLead');
        await seat(other, 'invitedManager');
        for (const p of [project, secret]) await f.createTask(p, f.actors.member.userId);
        await f.createTask(foreign, f.actors.invitedManager.userId);
        const report = (path: string) => f.as('outsider', 'get', `/reports${path}`);

        await turn('outsider', 'reports', 'OFF', 'PAGE');
        expect((await report('')).status).toBe(403);
        await turn('outsider', 'reports', 'ON', 'PAGE');
        expect((await report('/employee_performance')).status).toBe(403);
        await turn('outsider', 'REPORT_EMPLOYEE_PERFORMANCE_VIEW', 'ON');
        await turn('outsider', 'REPORT_TASK_MANAGEMENT_VIEW', 'ON');
        const page = ok(await report(''));
        expect([page.covers, page.teams.map((x: any) => x.id)]).toEqual(['DEPARTMENT', [t]]);
        const records = (await report('/employee_performance?period=this_month')).body.data.records as any[];
        expect(records.map((r) => String(r.employeeId ?? r.id)).sort()).toEqual(uid('outsider', 'teamLead', 'member'));
        const tasks = (await report('/tasks')).body.data.metrics.totalTasks;
        const secretTasks = await (f.models.Task as any).countDocuments({ projectId: oid(secret) });
        expect(secretTasks).toBe(1);
        const visible = await (f.models.Task as any).countDocuments({ companyId: f.companyA._id, projectId: { $ne: oid(secret) }, $or: [{ projectId: oid(project) }, { assignedToId: { $in: uid('outsider', 'teamLead', 'member').map(oid) } }] });
        expect(tasks).toBe(visible);
        expect((await report(`/tasks?teamId=${away}`)).status).toBe(403);
        expect((await report(`/employee_performance?employeeId=${f.actors.invitedManager.userId}`)).status).toBe(403);

        await turn('outsider', 'REPORT_TASK_MANAGEMENT_VIEW', 'OFF');
        expect((await report('/tasks')).status).toBe(403);
        await Seat.updateMany({ departmentId: oid(d), organizationalPosition: 'HEAD' }, { $set: { organizationalPosition: 'MEMBER' } });
        expect(ok(await report('')).covers).toBe('OWN_TEAMS');
        expect((await report(`/employee_performance?employeeId=${f.actors.teamLead.userId}`)).status).toBe(403);
    });

    it('a manager who leads a department gets it only in reports switched on for them', async () => {
        const d = await dept();
        const t = await team(d, null, ['member']);
        await seat(d, 'workspaceManager', 'HEAD');
        await turn('workspaceManager', 'reports', 'ON', 'PAGE');
        const read = async (path: string) => (await f.as('workspaceManager', 'get', `/reports${path}`)).status;
        expect(await read('/tasks')).toBe(200);
        expect(await read(`/tasks?teamId=${t}`)).toBe(403);
        await turn('workspaceManager', 'REPORT_TASK_MANAGEMENT_VIEW', 'ON');
        expect(await read(`/tasks?teamId=${t}`)).toBe(200);
        expect(await read(`/deadlines?teamId=${t}`)).toBe(403);
        await turn('workspaceManager', 'REPORT_TASK_MANAGEMENT_VIEW', 'DEFAULT');
        expect(await read(`/tasks?teamId=${t}`)).toBe(403);
    });

    describe('workspace: work, attendance and approvals', () => {
        const DAY = 86_400_000;
        const ymd = (offset = 0) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
        let Attendance: any; let Leave: any; let Correction: any;
        let d = ''; let other = ''; let mine = ''; let foreign = ''; let project = '';
        const at = (path: string) => `/departments/${d}${path}`;
        const doneStatus = async () => (await (f.models.Status as any).findOneAndUpdate({ companyId: f.companyA._id, name: 'Completed' }, { $setOnInsert: { orderIndex: 5, isMaster: true, createdBy: oid(f.actors.admin.userId) } }, { upsert: true, returnDocument: 'after' }))._id;
        const leaveOf = async (who: Who, status = 'PENDING') => String((await Leave.create({
            companyId: f.companyA._id, employeeId: oid(f.actors[who].userId), leaveType: 'CASUAL', durationType: 'FULL_DAY', startDate: ymd(20 + (++seq % 300)), endDate: ymd(20 + (seq % 300)), totalDays: 1, reason: 'Family event', status,
        }))._id);
        const decide = (who: Who, unit: string, type: string, id: string, decision = 'approve') => f.as(who, 'patch', `/organization-units/${unit}/approvals/${type}/${id}`, { decision });

        beforeAll(async () => {
            ({ Attendance } = await import('../src/modules/attendance/attendance.model') as any);
            ({ LeaveRequest: Leave } = await import('../src/modules/attendance/leave.model') as any);
            ({ AttendanceAdjustment: Correction } = await import('../src/modules/attendance/attendance-adjustment.model') as any);
        });
        // teamLead heads the department, outsider assists, member is in its team; invitedManager is elsewhere.
        beforeEach(async () => {
            await Promise.all([Attendance, Leave, Correction].map((m) => m.deleteMany({ companyId: f.companyA._id })));
            await (f.models.Task as any).deleteMany({ companyId: f.companyA._id });
            await Team.updateOne({ _id: oid(f.teamId) }, { $set: { leadId: null, memberIds: [] } });
            [d, other] = [await dept(), await dept()];
            [project] = [await f.createProject()];
            mine = await team(d, 'outsider', ['member'], [project]);
            foreign = await team(other, null, ['invitedManager']);
            await seat(d, 'teamLead', 'HEAD');
            await seat(d, 'outsider', 'ASSISTANT_HEAD');
            for (const who of ['teamLead', 'outsider'] as const) for (const key of ['UNIT_WORK_VIEW', 'UNIT_ATTENDANCE_VIEW', 'UNIT_LEAVE_REVIEW', 'UNIT_CORRECTION_REVIEW']) await turn(who, key, 'ON');
        });
        afterAll(async () => { await Team.updateOne({ _id: oid(f.teamId) }, { $set: { leadId: oid(f.actors.teamLead.userId) } }); });

        it('nothing beyond the structure opens without its switch, its module and the unit', async () => {
            const id = await leaveOf('member');
            const sections = ['/work', '/tasks', '/activity', '/attendance'];
            for (const path of sections) expect(await status('teamLead', at(path)), path).toBe(200);
            expect(ok(await units('teamLead', '/access')).can).toMatchObject({ work: true, attendance: true, leaveReview: true });
            // Another department and its team, with every switch on.
            for (const path of [...sections, '/approvals', '/members', `/members/${f.actors.invitedManager.userId}`]) {
                expect(await status('teamLead', `/departments/${other}${path}`), path).toBe(404);
                expect(await status('teamLead', `/teams/${foreign}${path}`), path).toBe(404);
            }
            expect(await status('teamLead', at(`/members/${f.actors.invitedManager.userId}`))).toBe(404);
            // The switch alone opens nothing for someone who leads nothing.
            await turn('member', 'UNIT_WORK_VIEW', 'ON');
            for (const path of sections) expect(await status('member', at(path)), path).toBe(404);
            await turn('member', 'UNIT_WORK_VIEW', 'DEFAULT');

            for (const key of ['UNIT_WORK_VIEW', 'UNIT_ATTENDANCE_VIEW', 'UNIT_LEAVE_REVIEW']) await turn('teamLead', key, 'DEFAULT');
            for (const path of sections) expect(await status('teamLead', at(path)), path).toBe(403);
            expect((await decide('teamLead', `departments/${d}`, 'leave', id)).status).toBe(403);
            expect(await status('teamLead', at(''))).toBe(200);
            const seen = ok(await units('teamLead', at(`/members/${f.actors.member.userId}`)));
            expect([seen.person.userId, seen.work, seen.attendance]).toEqual([f.actors.member.userId, null, null]);
            expect(ok(await units('teamLead', at('/members'))).items[0]).not.toHaveProperty('availability');
            expect(ok(await units('teamLead', at('/approvals'))).leave).toBeNull();

            await turn('outsider', 'attendance', 'OFF', 'PAGE');
            expect(await status('outsider', at('/attendance'))).toBe(403);
            expect(ok(await units('outsider', '/access')).can).toMatchObject({ work: true, attendance: false, correctionReview: false });
            await turn('outsider', 'attendance', 'DEFAULT', 'PAGE');
            // Company Admins need no switch.
            for (const path of sections) expect(await status('admin', at(path)), path).toBe(200);
        });

        it('task figures match the records and follow the period', async () => {
            const Task: any = f.models.Task;
            const add = async (who: Who | null, set: object = {}, projectId = project) => {
                const id = await f.createTask(projectId, who ? f.actors[who].userId : undefined);
                await Task.collection.updateOne({ _id: oid(id) }, { $set: set });
                return id;
            };
            const done = await doneStatus();
            await add('member');
            const late = await add('member', { dueDate: new Date(Date.now() - 3 * DAY) });
            await add(null);
            await add('member', { statusId: done, completedDate: new Date(), createdAt: new Date(Date.now() - 40 * DAY) });
            await add('member', { statusId: done, completedDate: new Date(Date.now() - 10 * DAY), createdAt: new Date(Date.now() - 40 * DAY) });
            // Not this department's: another team's task, and a confidential project nobody here is in.
            const [away, secret] = [await f.createProject(), await f.createProject({ confidential: true })];
            await (f.models.ProjectTeamMember as any).deleteMany({ projectId: oid(secret) });
            await add('invitedManager', {}, away);
            await add('member', {}, secret);

            const work = async (period: string) => ok(await units('teamLead', at(`/work?${period}`)));
            const today = await work('period=today');
            expect(today.totals).toMatchObject({ total: 5, open: 3, completed: 2, overdue: 1, unassigned: 1, completionRate: 40, completedInPeriod: 1 });
            expect((await work('period=last_30_days')).totals).toMatchObject({ total: 5, completedInPeriod: 2 });
            expect((await work('period=yesterday')).totals.completedInPeriod).toBe(0);
            expect((await work(`period=custom&startDate=${ymd(-12)}&endDate=${ymd(-8)}`)).totals.completedInPeriod).toBe(1);
            expect(today.teams).toMatchObject([{ id: mine, total: 5, open: 3, completed: 2, overdue: 1 }]);
            expect(today.people.find((p: any) => p.userId === f.actors.member.userId)).toMatchObject({ open: 2, overdue: 1, completedInPeriod: 1 });
            expect(today.projects.map((p: any) => p.projectId)).toEqual([project]);
            const list = async (query: string) => ok(await units('teamLead', at(`/tasks?${query}`)));
            expect((await list('state=overdue')).items).toMatchObject([{ id: late, overdue: true, assignee: { userId: f.actors.member.userId } }]);
            expect((await list('state=unassigned')).pagination.total).toBe(1);
            expect((await list('state=completed')).pagination.total).toBe(2);
            expect(await status('teamLead', at(`/tasks?teamId=${foreign}`))).toBe(403);
            expect(await status('teamLead', at(`/tasks?userId=${f.actors.invitedManager.userId}`))).toBe(403);
            expect(ok(await units('teamLead', at(`/members/${f.actors.member.userId}`))).work).toMatchObject({ total: 4, open: 2, overdue: 1 });
            // A project's health is the project's, not the person's share of it: it reads the same everywhere.
            const theirs = ok(await units('teamLead', at(`/members/${f.actors.member.userId}`))).work.projects;
            expect(theirs).toMatchObject([{ id: project, health: today.projects[0].health }]);
            // Reports of this one department, with their own switch.
            await turn('teamLead', 'reports', 'ON', 'PAGE');
            await turn('teamLead', 'REPORT_TASK_MANAGEMENT_VIEW', 'ON');
            expect((await f.as('teamLead', 'get', `/reports/tasks?departmentId=${d}`)).body.data.metrics.totalTasks).toBe(5);
            expect((await f.as('teamLead', 'get', `/reports/tasks?departmentId=${other}`)).status).toBe(404);
            expect((await f.as('teamLead', 'get', `/reports/workload?departmentId=${d}`)).status).toBe(403);
            await turn('teamLead', 'REPORT_TASK_MANAGEMENT_VIEW', 'DEFAULT');
        });

        it('attendance counts everyone once, for the chosen day', async () => {
            const at9 = (offset: number) => new Date(Date.now() + offset * DAY);
            const record = (who: Who, offset: number, set: object) => Attendance.create({ companyId: f.companyA._id, employeeId: oid(f.actors[who].userId), date: ymd(offset), ...set });
            await record('member', 0, { status: 'PRESENT', actual: { firstCheckIn: at9(0) }, activeBreak: { startedAt: new Date(), startEventId: new Types.ObjectId() } });
            await record('outsider', 0, { status: 'PRESENT', actual: { firstCheckIn: at9(0) }, metrics: { lateMinutes: 12 } });
            await record('invitedManager', 0, { status: 'PRESENT', actual: { firstCheckIn: at9(0) } });
            await record('member', -1, { status: 'ABSENT' });
            const read = async (query: string) => ok(await units('teamLead', at(`/attendance?${query}`)));
            const today = await read('period=today');
            const { summary } = today;
            expect(summary).toMatchObject({ total: 3, present: 2, late: 1, WORKING: 1, ON_BREAK: 1 });
            expect(['WORKING', 'ON_BREAK', 'CHECKED_OUT', 'NOT_CHECKED_IN', 'ABSENT', 'ON_LEAVE', 'DAY_OFF'].reduce((n, k) => n + summary[k], 0)).toBe(3);
            expect(JSON.stringify(today)).not.toMatch(/@/);
            expect(today.items.map((p: any) => p.userId)).not.toContain(f.actors.invitedManager.userId);
            expect((await read('period=today&late=true')).items).toMatchObject([{ userId: f.actors.outsider.userId, lateMinutes: 12 }]);
            const before = await read('period=yesterday');
            expect(before.summary.present).toBe(0);
            expect(before.items.find((p: any) => p.userId === f.actors.member.userId).availability).toBe('ABSENT');
            expect((await read('period=last_7_days')).trend.at(-1)).toMatchObject({ present: 2 });
            const people = ok(await units('teamLead', at('/members'))).items;
            expect(people.find((p: any) => p.userId === f.actors.outsider.userId).availability).toBe('WORKING');
        });

        it('approvals: only this unit, never one’s own, never a higher position', async () => {
            const [theirs, own, assistant, away] = [await leaveOf('member'), await leaveOf('teamLead'), await leaveOf('outsider'), await leaveOf('invitedManager')];
            const waiting = async (who: Who) => (ok(await units(who, at('/approvals'))).leave.items as any[]).map((r) => r.id).sort();
            expect(await waiting('teamLead')).toEqual([theirs, assistant].sort());
            expect(await waiting('outsider')).toEqual([theirs]);
            expect((await decide('teamLead', `departments/${d}`, 'leave', own)).status).toBe(403);
            expect((await decide('outsider', `departments/${d}`, 'leave', own)).status).toBe(403);
            expect((await decide('teamLead', `departments/${d}`, 'leave', away)).status).toBe(404);
            expect((await decide('teamLead', `departments/${other}`, 'leave', away)).status).toBe(404);
            expect((await decide('member', `departments/${d}`, 'leave', theirs)).status).toBe(404);
            const done = await decide('outsider', `departments/${d}`, 'leave', theirs, 'reject');
            expect(done.status, JSON.stringify(done.body)).toBe(200);
            expect(await Leave.findById(theirs).lean()).toMatchObject({ status: 'REJECTED' });
            const approved = await decide('teamLead', `departments/${d}`, 'leave', assistant);
            expect(approved.status, JSON.stringify(approved.body)).toBe(200);
            expect(await Leave.findById(assistant).lean()).toMatchObject({ status: 'APPROVED' });
            expect(await waiting('teamLead')).toEqual([]);
        });

        it('people can be narrowed to those without a team or by status', async () => {
            await seat(d, 'workspaceManager');
            expect(await names('teamLead', at('/members?withoutTeam=true&position=MEMBER'))).toEqual(uid('workspaceManager'));
            expect(await names('teamLead', at('/members?status=SUSPENDED'))).toEqual([]);
        });
    });
});
