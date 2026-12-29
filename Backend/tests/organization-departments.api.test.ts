/**
 * ORG 1: Department models, memberships, team compatibility and the read-only API, against an
 * isolated in-memory MongoDB and the real Express app (synthetic companies and people only).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Ids = Record<string, string>;

describe('ORG 1 departments', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let D: typeof import('../src/modules/organization/department.service').DepartmentService;
    let M: typeof import('../src/modules/organization/department-membership.service').DepartmentMembershipService;
    let C: typeof import('../src/modules/organization/department-compatibility.service').DepartmentCompatibilityService;
    let Department: typeof import('../src/modules/organization/department.model').Department;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let CompanyMember: any;
    const dep: Ids = {};
    const member: Ids = {};
    let companyB = '';
    let adminId = '';
    let platformTeamId = '';
    let legacyTeamId = '';
    let designationId = '';

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ DepartmentService: D } = await import('../src/modules/organization/department.service'));
        ({ DepartmentMembershipService: M } = await import('../src/modules/organization/department-membership.service'));
        ({ DepartmentCompatibilityService: C } = await import('../src/modules/organization/department-compatibility.service'));
        ({ Department } = await import('../src/modules/organization/department.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ Team } = await import('../src/modules/teams/team.model'));
        CompanyMember = f.models.CompanyMember;
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), Team.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);

        companyB = String(f.companyB._id);
        adminId = f.actors.admin.userId;
        const a = f.companyId;
        const make = async (key: string, input: any, company = a) => { dep[key] = String((await D.createInternal(company, adminId, input))._id); };
        await make('eng', { name: 'Engineering', code: 'ENG', sortOrder: 1, color: '#1E90FF', icon: 'code' });
        await make('fe', { name: 'Frontend', code: 'FE', parentDepartmentId: dep.eng });
        await make('be', { name: 'Backend', code: 'BE', parentDepartmentId: dep.eng });
        await make('design', { name: 'Design', code: 'DSN', sortOrder: 2 });
        await make('finance', { name: 'Finance', code: 'FIN', status: 'INACTIVE', sortOrder: 3 });
        await make('ops', { name: 'Legacy Ops', code: 'OPS', status: 'ARCHIVED' });
        await make('platform', { name: 'Platform', code: 'PLT', sortOrder: 4 });
        await make('bEng', { name: 'Engineering', code: 'ENG' }, companyB);

        for (const name of ['member', 'client', 'outsider', 'teamLead', 'invitedManager', 'otherAdmin'] as const) {
            const row = await CompanyMember.findOne({ companyId: f.companyA._id, userId: new Types.ObjectId(f.actors[name].userId) }).lean();
            member[name] = String(row?._id ?? '');
        }

        // Relationships: the fixture's team (led by teamLead) in Engineering; a Platform team assigned to invitedManager.
        await C.linkTeam(a, f.teamId, dep.eng);
        const platformTeam = await Team.create({ companyId: f.companyA._id, name: 'Platform Team', memberIds: [], projectIds: [], createdBy: new Types.ObjectId(adminId) } as any);
        platformTeamId = String(platformTeam._id);
        await C.linkTeam(a, platformTeamId, dep.platform);
        const { ManagerAssignment } = await import('../src/modules/manager/models/manager-assignment.model');
        await ManagerAssignment.create({
            companyId: f.companyA._id, managerId: new Types.ObjectId(f.actors.invitedManager.userId), assignmentType: 'PRIMARY_TEAM',
            teamId: platformTeam._id, assignedBy: new Types.ObjectId(adminId), permissions: [],
        } as any);

        // Legacy: a designation used as a team "department".
        const { Designation } = await import('../src/modules/companyadmin/invitations/designation/designation.model');
        designationId = String((await Designation.create({ companyId: f.companyA._id, name: 'Frontend Developer', createdBy: new Types.ObjectId(adminId) }))._id);
        legacyTeamId = String((await Team.create({
            companyId: f.companyA._id, name: 'Legacy Team', departmentId: new Types.ObjectId(designationId), departmentName: 'Frontend',
            memberIds: [], projectIds: [], createdBy: new Types.ObjectId(adminId),
        } as any))._id);

        // Memberships: member's primary department is Design; client is (wrongly) in Finance.
        await M.assign(a, adminId, { departmentId: dep.design, companyMemberId: member.member, isPrimary: true });
        await M.assign(a, adminId, { departmentId: dep.eng, companyMemberId: member.member, organizationalPosition: 'MEMBER' });
        // Finance is inactive: since ORG 2 an inactive department takes no new members, so the
        // membership is recorded while it was active, then the department is deactivated.
        await Department.updateOne({ _id: new Types.ObjectId(dep.finance) }, { $set: { status: 'ACTIVE' } });
        await M.assign(a, adminId, { departmentId: dep.finance, companyMemberId: member.client, isPrimary: true });
        await Department.updateOne({ _id: new Types.ObjectId(dep.finance) }, { $set: { status: 'INACTIVE' } });

        rollout.setOrganizationFoundationForTests('pilot', [a]);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    // ── Rollout ──────────────────────────────────────────────────────────────

    describe('rollout', () => {
        it('off: endpoints answer 404 ORGANIZATION_FOUNDATION_DISABLED, /access says disabled, teams unchanged', async () => {
            rollout.setOrganizationFoundationForTests('off');
            try {
                for (const path of ['/departments', '/departments/options', '/departments/hierarchy', '/departments/me', `/departments/${dep.eng}`]) {
                    const res = await f.as('admin', 'get', path);
                    expect(res.status, path).toBe(404);
                    expect(res.body.errors?.code ?? res.body.code, path).toBe('ORGANIZATION_FOUNDATION_DISABLED');
                }
                const access = await f.as('admin', 'get', '/departments/access');
                expect(access.status).toBe(200);
                expect(access.body.data).toMatchObject({ enabled: false, scope: 'NONE', restriction: 'ORGANIZATION_FOUNDATION_DISABLED' });
                expect(Object.values(access.body.data.capabilities).every((v) => v === false)).toBe(true);
                expect((await f.as('admin', 'get', '/teams')).status).toBe(200);
            } finally {
                rollout.setOrganizationFoundationForTests('pilot', [f.companyId]);
            }
        });
        it('pilot: another company stays off', async () => {
            rollout.setOrganizationFoundationForTests('pilot', [companyB]);
            try {
                expect((await f.as('admin', 'get', '/departments')).status).toBe(404);
            } finally {
                rollout.setOrganizationFoundationForTests('pilot', [f.companyId]);
            }
        });
    });

    // ── Company Admin ────────────────────────────────────────────────────────

    describe('company admin', () => {
        it('lists the company\u2019s live departments by default, never another company\u2019s', async () => {
            const res = await f.as('admin', 'get', '/departments?limit=50');
            expect(res.status).toBe(200);
            const ids = res.body.data.items.map((d: any) => d.id);
            expect(ids).not.toContain(dep.ops); // archived: only on request
            expect(ids).not.toContain(dep.bEng); // company B
            expect(ids).toContain(dep.finance); // inactive is listed
            expect(res.body.data.scope).toBe('COMPANY');
            // ORG 2: admins manage departments; ORG 3+ keys stay false.
            expect(res.body.data.capabilities).toMatchObject({ DEPARTMENT_VIEW: true, DEPARTMENT_VIEW_HIERARCHY: true, DEPARTMENT_CREATE: true, DEPARTMENT_ASSIGN_HEAD: true, DEPARTMENT_MANAGE_TEAMS: true, DEPARTMENT_MANAGE_MEMBERS: false });
            expect(res.body.data.pagination).toMatchObject({ page: 1, total: 6, hasNextPage: false });
            const eng = res.body.data.items.find((d: any) => d.id === dep.eng);
            // ORG 2 adds `actions` for callers who may manage departments.
            expect(Object.keys(eng).sort()).toEqual(['actions', 'code', 'color', 'counts', 'createdAt', 'description', 'icon', 'id', 'name', 'parentDepartmentId', 'sortOrder', 'status', 'updatedAt', 'version'].sort());
            expect(eng.counts).toBeNull();
        });
        it('paginates, searches, filters and sorts on the server', async () => {
            const page1 = await f.as('admin', 'get', '/departments?limit=2&sort=name&order=asc');
            const page2 = await f.as('admin', 'get', '/departments?limit=2&page=2&sort=name&order=asc');
            expect(page1.body.data.items.map((d: any) => d.name)).toEqual(['Backend', 'Design']);
            expect(page2.body.data.items.map((d: any) => d.name)).toEqual(['Engineering', 'Finance']);
            expect(page1.body.data.pagination).toMatchObject({ total: 6, totalPages: 3, hasNextPage: true });
            expect((await f.as('admin', 'get', '/departments?search=ENGIN')).body.data.items.map((d: any) => d.id)).toEqual([dep.eng]);
            expect((await f.as('admin', 'get', '/departments?search=fe')).body.data.items.map((d: any) => d.id)).toEqual([dep.fe]);
            expect((await f.as('admin', 'get', '/departments?search=(.*)')).body.data.items).toEqual([]);
            expect((await f.as('admin', 'get', '/departments?status=ARCHIVED')).body.data.items.map((d: any) => d.id)).toEqual([dep.ops]);
            expect((await f.as('admin', 'get', '/departments?status=ALL')).body.data.pagination.total).toBe(7);
            expect((await f.as('admin', 'get', `/departments?parentId=${dep.eng}&sort=name`)).body.data.items.map((d: any) => d.name)).toEqual(['Backend', 'Frontend']);
            expect((await f.as('admin', 'get', '/departments?parentId=root')).body.data.items.map((d: any) => d.id)).not.toContain(dep.fe);
            expect((await f.as('admin', 'get', '/departments?sort=name&order=desc&limit=1')).body.data.items[0].name).toBe('Platform');
        });
        it('returns aggregate counts only when asked, never people', async () => {
            const res = await f.as('admin', 'get', `/departments?includeCounts=true&parentId=root`);
            const eng = res.body.data.items.find((d: any) => d.id === dep.eng);
            expect(eng.counts).toEqual({ activeMembers: 1, teams: 1, subdepartments: 2 });
            expect(JSON.stringify(res.body)).not.toMatch(/@access\.example|userId|companyMemberId/);
        });
        it('refuses invalid query parameters', async () => {
            for (const q of ['limit=1000', 'status=DELETED', 'sort=password', 'parentId=abc', 'page=0']) {
                expect((await f.as('admin', 'get', `/departments?${q}`)).status, q).toBe(400);
            }
        });
        it('returns one department with its path; foreign or unknown ids are 404', async () => {
            const res = await f.as('admin', 'get', `/departments/${dep.fe}?includeCounts=true`);
            expect(res.status).toBe(200);
            expect(res.body.data.department).toMatchObject({ id: dep.fe, name: 'Frontend', parentDepartmentId: dep.eng });
            expect(res.body.data.department.path.map((p: any) => p.id)).toEqual([dep.eng]);
            expect(res.body.data.department.counts).toEqual({ activeMembers: 0, teams: 0, subdepartments: 0 });
            expect((await f.as('admin', 'get', `/departments/${dep.bEng}`)).status).toBe(404);
            expect((await f.as('admin', 'get', `/departments/${new Types.ObjectId()}`)).status).toBe(404);
            expect((await f.as('admin', 'get', '/departments/not-an-id')).status).toBe(404);
        });
        it('returns the hierarchy', async () => {
            const res = await f.as('admin', 'get', '/departments/hierarchy?includeCounts=true');
            expect(res.status).toBe(200);
            const { roots, total, maxDepth } = res.body.data;
            expect(total).toBe(6);
            expect(maxDepth).toBe(1);
            expect(roots.map((r: any) => r.name)).toEqual(['Engineering', 'Design', 'Finance', 'Platform']);
            expect(roots[0].children.map((c: any) => c.name)).toEqual(['Backend', 'Frontend']);
            expect(roots[0].counts.subdepartments).toBe(2);
        });
        it('serves options for selectors and resolves selected ids across pages', async () => {
            const res = await f.as('admin', 'get', '/departments/options?limit=2');
            expect(res.body.data.items).toHaveLength(2);
            expect(Object.keys(res.body.data.items[0]).sort()).toEqual(['code', 'id', 'name', 'parentDepartmentId', 'status']);
            const all = await f.as('admin', 'get', '/departments/options?limit=100');
            expect(all.body.data.items.map((d: any) => d.id)).not.toContain(dep.finance); // ACTIVE only by default
            const picked = await f.as('admin', 'get', `/departments/options?ids=${dep.platform},${dep.finance},${dep.bEng}`);
            expect(picked.body.data.items.map((d: any) => d.id).sort()).toEqual([dep.finance, dep.platform].sort());
        });
        it('response shapes match the shared contract (ORG_CONTRACT_FIXTURE writes them for the web and mobile tests)', async () => {
            const take = async (actor: any, path: string) => (await f.as(actor, 'get', path)).body.data;
            const fixture = {
                access: await take('admin', '/departments/access'),
                accessDisabledClient: await take('client', '/departments/access'),
                list: await take('admin', '/departments?limit=3&includeCounts=true'),
                detail: await take('admin', `/departments/${dep.fe}?includeCounts=true`),
                options: await take('admin', '/departments/options?limit=3'),
                hierarchy: await take('admin', '/departments/hierarchy?includeCounts=true'),
                me: await take('member', '/departments/me'),
            };
            expect(Object.keys(fixture.access).sort()).toEqual(['capabilities', 'enabled', 'message', 'restriction', 'scope']);
            expect(Object.keys(fixture.list).sort()).toEqual(['capabilities', 'items', 'pagination', 'scope']);
            expect(Object.keys(fixture.list.pagination).sort()).toEqual(['hasNextPage', 'limit', 'page', 'total', 'totalPages']);
            expect(Object.keys(fixture.detail).sort()).toEqual(['capabilities', 'department', 'scope']);
            expect(Object.keys(fixture.options).sort()).toEqual(['items', 'pagination']);
            expect(Object.keys(fixture.hierarchy).sort()).toEqual(['maxDepth', 'roots', 'scope', 'total']);
            expect(Object.keys(fixture.hierarchy.roots[0]).sort()).toEqual(['children', 'code', 'counts', 'depth', 'id', 'name', 'parentDepartmentId', 'sortOrder', 'status']);
            expect(Object.keys(fixture.me).sort()).toEqual(['memberships', 'primary', 'restriction']);
            const { DEPARTMENT_CAPABILITY_KEYS } = await import('../src/modules/organization/department.types');
            expect(Object.keys(fixture.access.capabilities).sort()).toEqual([...DEPARTMENT_CAPABILITY_KEYS].sort());
            if (process.env.ORG_CONTRACT_FIXTURE) {
                const { writeFileSync } = await import('node:fs');
                writeFileSync(process.env.ORG_CONTRACT_FIXTURE, JSON.stringify(fixture, null, 2));
            }
        });
        it('an admin without a membership record has no departments of their own', async () => {
            const res = await f.as('admin', 'get', '/departments/me');
            expect(res.status).toBe(200);
            expect(res.body.data).toEqual({ primary: null, memberships: [], restriction: null });
        });
    });

    // ── Employees, team leads, managers, clients ─────────────────────────────

    describe('scoped viewers', () => {
        const listIds = async (actor: any) => (await f.as(actor, 'get', '/departments?limit=100')).body.data?.items.map((d: any) => d.id).sort();

        it('an employee sees their own departments, primary first', async () => {
            const me = await f.as('member', 'get', '/departments/me');
            expect(me.status).toBe(200);
            expect(me.body.data.primary.department).toMatchObject({ id: dep.design, name: 'Design' });
            expect(me.body.data.memberships.map((m: any) => m.department.id)).toEqual([dep.design, dep.eng]);
            // ORG 3 added positionSince (a date only). Still no assigner, reason or other person.
            expect(Object.keys(me.body.data.primary.membership).sort()).toEqual(['assignmentKind', 'departmentId', 'endDate', 'id', 'isPrimary', 'organizationalPosition', 'positionSince', 'startDate', 'status']);
            expect(await listIds('member')).toEqual([dep.design, dep.eng].sort());
            expect((await f.as('member', 'get', `/departments/${dep.platform}`)).status).toBe(404);
        });
        it('a team lead sees the department of the team they lead, without counts', async () => {
            expect(await listIds('teamLead')).toEqual([dep.eng]);
            const counts = await f.as('teamLead', 'get', '/departments?includeCounts=true');
            expect(counts.body.data.items[0].counts).toBeNull();
            expect(counts.body.data.scope).toBe('RELATIONSHIP');
            const tree = await f.as('teamLead', 'get', '/departments/hierarchy?includeCounts=true');
            expect(tree.body.data.roots.map((r: any) => r.id)).toEqual([dep.eng]);
            expect(tree.body.data.roots[0].children).toEqual([]);
            expect(tree.body.data.roots[0].counts).toBeNull();
        });
        it('a manager sees departments of teams in their manager scope', async () => {
            const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
            TeamAccessService.clearAllMemoryCache();
            expect(await listIds('invitedManager')).toEqual([dep.platform]);
        });
        it('the path of a scoped viewer contains only what they may see', async () => {
            const { DepartmentMembershipService } = await import('../src/modules/organization/department-membership.service');
            const m = await DepartmentMembershipService.assign(f.companyId, adminId, { departmentId: dep.fe, companyMemberId: member.outsider });
            try {
                const res = await f.as('outsider', 'get', `/departments/${dep.fe}`);
                expect(res.status).toBe(200);
                expect(res.body.data.department.path).toEqual([]);
            } finally {
                await DepartmentMembershipService.end(f.companyId, String(m._id), adminId);
            }
        });
        it('an employee with no relationships sees no departments', async () => {
            expect(await listIds('outsider')).toEqual([]);
            expect((await f.as('outsider', 'get', '/departments/me')).body.data.primary).toBeNull();
        });
        it('an admin of another company is an ordinary member here', async () => {
            const res = await f.as('otherAdmin', 'get', '/departments');
            expect(res.body.data.scope).toBe('RELATIONSHIP');
            expect(res.body.data.items).toEqual([]);
        });
        it('clients receive no organization data, even with a membership', async () => {
            for (const path of ['/departments', '/departments/me', '/departments/hierarchy', '/departments/options', `/departments/${dep.finance}`]) {
                const res = await f.as('client', 'get', path);
                expect(res.status, path).toBe(403);
                expect(res.body.errors?.code ?? res.body.code, path).toBe('CLIENT_NOT_ELIGIBLE');
            }
            const access = await f.as('client', 'get', '/departments/access');
            expect(access.body.data).toMatchObject({ enabled: true, scope: 'NONE', restriction: 'CLIENT_NOT_ELIGIBLE' });
        });
        it('unauthenticated requests are refused', async () => {
            expect((await f.send(null, 'get', '/departments')).status).toBe(401);
        });
    });

    // ── Centralized engine ───────────────────────────────────────────────────

    describe('access engine integration', () => {
        it('the DEPARTMENT policy answers through AccessControlService', async () => {
            const { AccessControlService } = await import('../src/modules/access-control/access-control.service');
            const subject = (name: keyof typeof f.actors) => ({ userId: f.actors[name].userId, companyId: f.companyId, role: f.actors[name].role });
            expect(await AccessControlService.evaluate({ subject: subject('admin'), resourceType: 'DEPARTMENT', action: 'VIEW', resourceId: dep.design })).toMatchObject({ allowed: true, scope: { kind: 'COMPANY' } });
            expect(await AccessControlService.evaluate({ subject: subject('teamLead'), resourceType: 'DEPARTMENT', action: 'VIEW', resourceId: dep.design })).toMatchObject({ allowed: false, reason: 'OUT_OF_SCOPE' });
            expect(await AccessControlService.evaluate({ subject: subject('client'), resourceType: 'DEPARTMENT', action: 'VIEW' })).toMatchObject({ allowed: false });
            // ORG 2: management is the admin's; for anyone else it is refused; unimplemented actions stay refused.
            expect(await AccessControlService.evaluate({ subject: subject('admin'), resourceType: 'DEPARTMENT', action: 'MANAGE' })).toMatchObject({ allowed: true });
            expect(await AccessControlService.evaluate({ subject: subject('teamLead'), resourceType: 'DEPARTMENT', action: 'MANAGE' })).toMatchObject({ allowed: false, reason: 'INSUFFICIENT_ROLE' });
            // ORG 3: ASSIGN (leadership) is the admin's too; unimplemented actions stay refused.
            expect(await AccessControlService.evaluate({ subject: subject('admin'), resourceType: 'DEPARTMENT', action: 'ASSIGN' })).toMatchObject({ allowed: true });
            expect(await AccessControlService.evaluate({ subject: subject('teamLead'), resourceType: 'DEPARTMENT', action: 'ASSIGN' })).toMatchObject({ allowed: false, reason: 'INSUFFICIENT_ROLE' });
            expect(await AccessControlService.evaluate({ subject: subject('admin'), resourceType: 'DEPARTMENT', action: 'EXPORT' })).toMatchObject({ allowed: false, reason: 'NOT_IMPLEMENTED' });
        });
        it('GET /access/capabilities answers departments.view; the snapshot is unchanged', async () => {
            const res = await f.as('member', 'get', '/access/capabilities?keys=departments.view');
            expect(res.body.data.capabilities['departments.view']).toMatchObject({ allowed: true });
            const client = await f.as('client', 'get', '/access/capabilities?keys=departments.view');
            expect(client.body.data.capabilities['departments.view'].allowed).toBe(false);
            const { POLICY_CAPABILITY_KEYS } = await import('../src/modules/access-control/access-snapshot.service');
            expect((POLICY_CAPABILITY_KEYS as readonly string[]).some((k) => k.startsWith('departments'))).toBe(false);
        });
        it('Department grant sources are implemented since ORG 5 (inheritance behind rule organization-permissions)', async () => {
            const sources = await import('../src/modules/access-control/grant-source.types');
            // ORG 5: department policies are an implemented source (applied under rule organization-permissions).
        expect(sources.isImplementedSource('DEPARTMENT')).toBe(true);
            expect(sources.isImplementedSource('SUB_DEPARTMENT')).toBe(true);
        });
    });

    // ── Model rules ──────────────────────────────────────────────────────────

    describe('department model', () => {
        it('every department belongs to exactly one company', async () => {
            await expect(Department.create({ name: 'Nowhere', normalizedName: 'nowhere', createdBy: new Types.ObjectId(adminId) } as any)).rejects.toThrow(/companyId/);
        });
        it('codes are unique within a company, shared across companies, and stay reserved when archived', async () => {
            await expect(D.createInternal(f.companyId, adminId, { name: 'Engineering Two', code: 'eng' })).rejects.toMatchObject({ statusCode: 409 });
            await expect(D.createInternal(f.companyId, adminId, { name: 'Ops Again', code: 'OPS' })).rejects.toMatchObject({ statusCode: 409 });
            const bDup = await Department.findById(dep.bEng).lean();
            expect(bDup?.normalizedCode).toBe('ENG');
            // The database index refuses a duplicate even if the service check is bypassed.
            await expect(Department.create({ companyId: f.companyA._id, name: 'Raw', normalizedName: 'raw', code: 'ENG', normalizedCode: 'ENG', createdBy: new Types.ObjectId(adminId) } as any)).rejects.toMatchObject({ code: 11000 });
        });
        it('names are unique among live siblings only', async () => {
            await expect(D.createInternal(f.companyId, adminId, { name: '  design ' })).rejects.toMatchObject({ statusCode: 409 });
            const sub = await D.createInternal(f.companyId, adminId, { name: 'Design', parentDepartmentId: dep.platform });
            expect(sub.parentDepartmentId?.toString()).toBe(dep.platform);
            const reused = await D.createInternal(f.companyId, adminId, { name: 'Legacy Ops' }); // the archived one does not block
            expect(reused.status).toBe('ACTIVE');
        });
        it('validates parents: same company, not archived, not itself, no cycle', async () => {
            await expect(D.createInternal(f.companyId, adminId, { name: 'Cross', parentDepartmentId: dep.bEng })).rejects.toMatchObject({ statusCode: 400 });
            await expect(D.createInternal(f.companyId, adminId, { name: 'Under Archived', parentDepartmentId: dep.ops })).rejects.toMatchObject({ statusCode: 400 });
            await expect(D.moveInternal(f.companyId, dep.eng, adminId, dep.eng)).rejects.toMatchObject({ statusCode: 400 });
            await expect(D.moveInternal(f.companyId, dep.eng, adminId, dep.fe)).rejects.toMatchObject({ statusCode: 400 });
            const own = await Department.findById(dep.eng);
            own!.parentDepartmentId = own!._id as any;
            await expect(own!.validate()).rejects.toThrow(/own parent/);
        });
        it('validates color and icon values', async () => {
            await expect(D.createInternal(f.companyId, adminId, { name: 'Bad Color', color: 'red' })).rejects.toThrow();
            await expect(D.createInternal(f.companyId, adminId, { name: 'Bad Icon', icon: '<svg>' })).rejects.toThrow();
        });
        it('uses optimistic concurrency', async () => {
            const created = await D.createInternal(f.companyId, adminId, { name: 'Movable', code: 'MOV' });
            const version = created.version!;
            const moved = await D.moveInternal(f.companyId, String(created._id), adminId, dep.eng, version);
            expect(moved.version).toBe(version + 1);
            await expect(D.moveInternal(f.companyId, String(created._id), adminId, null, version)).rejects.toMatchObject({ statusCode: 409 });
            const a = await Department.findById(created._id);
            const b = await Department.findById(created._id);
            a!.sortOrder = 5; await a!.save();
            b!.sortOrder = 6;
            await expect(b!.save()).rejects.toThrow(/version|No matching document/i);
            // A department of another company cannot be moved through this company.
            await expect(D.moveInternal(companyB, String(created._id), adminId, null)).rejects.toMatchObject({ statusCode: 404 });
        });
        it('reports archival dependencies and availability', async () => {
            expect(await D.archivalDependencies(f.companyId, dep.eng)).toMatchObject({ teams: 1, subdepartments: 3, hasDependents: true });
            expect(await D.isAvailable(f.companyId, dep.eng)).toBe(true);
            expect(await D.isAvailable(f.companyId, dep.finance)).toBe(false);
            expect(await D.isAvailable(f.companyId, dep.bEng)).toBe(false);
        });
    });

    // ── Memberships ──────────────────────────────────────────────────────────

    describe('department membership', () => {
        it('prevents duplicate active memberships and a second primary', async () => {
            await expect(M.assign(f.companyId, adminId, { departmentId: dep.design, companyMemberId: member.member })).rejects.toMatchObject({ statusCode: 409 });
            await expect(M.assign(f.companyId, adminId, { departmentId: dep.platform, companyMemberId: member.member, isPrimary: true })).rejects.toMatchObject({ statusCode: 409 });
            // The partial unique indexes hold even when the checks are bypassed (concurrent requests).
            const base = { companyId: f.companyA._id, companyMemberId: new Types.ObjectId(member.member), organizationalPosition: 'MEMBER', assignedBy: new Types.ObjectId(adminId) };
            await expect(DepartmentMembership.create({ ...base, departmentId: new Types.ObjectId(dep.design) } as any)).rejects.toMatchObject({ code: 11000 });
            await expect(DepartmentMembership.create({ ...base, departmentId: new Types.ObjectId(dep.be), isPrimary: true } as any)).rejects.toMatchObject({ code: 11000 });
        });
        it('allows secondary memberships and keeps ended ones as history', async () => {
            const secondary = await M.assign(f.companyId, adminId, { departmentId: dep.be, companyMemberId: member.member, organizationalPosition: 'assistant_head' });
            expect(secondary.organizationalPosition).toBe('ASSISTANT_HEAD');
            await expect(M.end(f.companyId, String(secondary._id), adminId, { expectedVersion: secondary.version! + 7 })).rejects.toMatchObject({ statusCode: 409 });
            await M.end(f.companyId, String(secondary._id), adminId, { reason: 'Reorganized' });
            await expect(M.end(f.companyId, String(secondary._id), adminId)).rejects.toMatchObject({ statusCode: 409 });
            const again = await M.assign(f.companyId, adminId, { departmentId: dep.be, companyMemberId: member.member });
            const history = await M.historyFor(f.companyId, member.member);
            const be = history.filter((h: any) => String(h.departmentId) === dep.be);
            expect(be.map((h: any) => h.status).sort()).toEqual(['ACTIVE', 'ENDED']);
            expect(be.find((h: any) => h.status === 'ENDED').endReason).toBe('Reorganized');
            await M.end(f.companyId, String(again._id), adminId);
        });
        it('refuses other companies, inactive members, archived departments and unknown positions', async () => {
            await expect(M.assign(companyB, adminId, { departmentId: dep.bEng, companyMemberId: member.member })).rejects.toMatchObject({ statusCode: 404 });
            await expect(M.assign(f.companyId, adminId, { departmentId: dep.bEng, companyMemberId: member.outsider })).rejects.toMatchObject({ statusCode: 404 });
            await expect(M.assign(f.companyId, adminId, { departmentId: dep.ops, companyMemberId: member.outsider })).rejects.toMatchObject({ statusCode: 400 });
            await expect(M.assign(f.companyId, adminId, { departmentId: dep.eng, companyMemberId: member.outsider, organizationalPosition: 'CEO' })).rejects.toMatchObject({ statusCode: 400 });
            await CompanyMember.updateOne({ _id: member.otherAdmin }, { $set: { status: 'INACTIVE' } });
            try {
                await expect(M.assign(f.companyId, adminId, { departmentId: dep.eng, companyMemberId: member.otherAdmin })).rejects.toMatchObject({ statusCode: 400 });
            } finally {
                await CompanyMember.updateOne({ _id: member.otherAdmin }, { $set: { status: 'ACTIVE' } });
            }
        });
        it('a HEAD position grants nothing beyond seeing the department', async () => {
            const head = await M.assign(f.companyId, adminId, { departmentId: dep.platform, companyMemberId: member.outsider, organizationalPosition: 'HEAD' });
            try {
                const access = await f.as('outsider', 'get', '/departments/access');
                expect(access.body.data.scope).toBe('RELATIONSHIP');
                const granted = Object.entries(access.body.data.capabilities).filter(([, v]) => v).map(([k]) => k).sort();
                expect(granted).toEqual(['DEPARTMENT_VIEW', 'DEPARTMENT_VIEW_HIERARCHY']);
                expect((await f.as('outsider', 'get', '/company/members')).status).toBe(403);
            } finally {
                await M.end(f.companyId, String(head._id), adminId);
            }
        });
    });

    // ── Teams and designations ───────────────────────────────────────────────

    describe('team and designation compatibility', () => {
        it('legacy team department (a designation) is preserved in team responses', async () => {
            const res = await f.as('admin', 'get', `/teams/${legacyTeamId}`);
            expect(res.status).toBe(200);
            expect(res.body.data.department).toMatchObject({ id: designationId, name: 'Frontend Developer' });
            expect(res.body.data.departmentName).toBe('Frontend');
            const list = await f.as('admin', 'get', `/teams?departmentId=${designationId}`);
            expect(list.body.data.teams?.map((t: any) => String(t._id ?? t.id)) ?? []).toContain(legacyTeamId);
        });
        it('linking a team to a department leaves the legacy reference untouched; unassigned teams stay valid', async () => {
            await C.linkTeam(f.companyId, legacyTeamId, dep.fe);
            const team: any = await Team.findById(legacyTeamId).lean();
            expect(String(team.departmentId)).toBe(designationId);
            expect(String(team.organizationDepartmentId)).toBe(dep.fe);
            expect(C.describeTeam(team).state).toBe('LINKED');
            await expect(C.linkTeam(f.companyId, legacyTeamId, dep.bEng)).rejects.toMatchObject({ statusCode: 400 });
            await expect(C.linkTeam(f.companyId, legacyTeamId, dep.ops)).rejects.toMatchObject({ statusCode: 400 });
            expect(await C.linkTeam(f.companyId, legacyTeamId, null)).toMatchObject({ previous: dep.fe, changed: true });
            const unlinked: any = await Team.findById(legacyTeamId).lean();
            expect('organizationDepartmentId' in unlinked).toBe(false);
            expect(String(unlinked.departmentId)).toBe(designationId);
        });
        it('a new team created through the API has no department link field', async () => {
            const res = await f.as('admin', 'post', '/teams', { name: 'Fresh Team' });
            expect(res.status).toBe(201);
            expect('organizationDepartmentId' in res.body.data).toBe(false);
        });
        it('designations are unchanged and not turned into departments', async () => {
            expect(await Department.countDocuments({ companyId: f.companyA._id, normalizedName: 'frontend developer' })).toBe(0);
            const res = await f.as('admin', 'get', '/company/designations');
            expect(res.status).toBe(200);
        });
    });
});
