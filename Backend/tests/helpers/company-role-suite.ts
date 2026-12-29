/**
 * The `company-role` rule, run once per mode by tests/access-company-role.<mode>.test.ts.
 *
 * The mode is read when the application is loaded, so each mode needs its own test
 * file (= its own process). `strict` marks what only enforce changes; everything
 * else must be identical in all three modes.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture, PASSWORD } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';
import { connectSocket } from './raw-socket';

export type Mode = 'off' | 'shadow' | 'enforce';

interface PersonOptions {
    role: string;
    home?: 'A' | 'B' | null;
    /** CompanyMember record in company A. */
    member?: { type?: 'EMPLOYEE' | 'MANAGER' | 'CLIENT'; status?: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' };
    /** TenantMembership record in company A. */
    tenant?: { role: string; status?: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' };
}

const ADMIN_AREA = '/company/invitations';

export function companyRoleSuite(mode: Mode): void {
    const strict = mode === 'enforce';
    const logs = mode !== 'off';

    let f: AccessFixture;
    let Actor: typeof import('../../src/modules/access-control/actor.service').CompanyActorService;
    let Company: typeof import('../../src/modules/super-admin/companies/company.model').Company;
    let TenantMembership: typeof import('../../src/modules/super-admin/white-label/tenant-membership.model').TenantMembership;
    let Cache: typeof import('../../src/services/auth-context-cache.service').AuthContextCache;
    let warn: ReturnType<typeof vi.spyOn>;
    let A: string;
    let sequence = 0;

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = mode === 'enforce' ? 'company-role' : '';
        process.env.ACCESS_RULES_SHADOW = mode === 'shadow' ? 'company-role' : '';
        f = await createAccessFixture();
        A = f.companyId;
        Actor = (await import('../../src/modules/access-control/actor.service')).CompanyActorService;
        Company = (await import('../../src/modules/super-admin/companies/company.model')).Company;
        TenantMembership = (await import('../../src/modules/super-admin/white-label/tenant-membership.model')).TenantMembership;
        Cache = (await import('../../src/services/auth-context-cache.service')).AuthContextCache;
        expect((await import('../../src/modules/access-control/access-rules')).getRuleMode('company-role')).toBe(mode);
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    beforeEach(async () => {
        const { logger } = await import('../../src/config/logger');
        warn = vi.spyOn(logger, 'warn');
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

    const ruleLogs = (): any[] => warn.mock.calls
        .map((call: unknown[]) => call[0] as any)
        .filter((entry: any) => entry?.accessRule === 'company-role');
    /** Reasons logged by the rule for one person. */
    const reasonsFor = (userId: string): string[] =>
        ruleLogs().filter((entry) => entry.userId === userId).map((entry) => entry.reason);

    const person = async ({ role, home = 'B', member, tenant }: PersonOptions) => {
        const { User, Role, CompanyMember } = f.models;
        const template: any = await User.findById(f.actors.member.userId).select('+password').lean();
        const homeCompany = home === 'A' ? f.companyA : home === 'B' ? f.companyB : null;
        const user: any = await User.create({
            name: `Person ${++sequence}`, email: `person${sequence}@access.example`, password: template.password,
            role: (await Role.findOne({ name: role }))!._id, ...(homeCompany ? { companyId: homeCompany._id } : {}),
        } as any);
        if (member) {
            await CompanyMember.create({
                companyId: f.companyA._id, userId: user._id, memberType: member.type ?? 'EMPLOYEE', status: member.status ?? 'ACTIVE',
                roleId: new Types.ObjectId(), designationId: new Types.ObjectId(),
            } as any);
        }
        if (tenant) {
            await TenantMembership.create({
                tenantId: f.companyA.tenantId, companyId: f.companyA._id, userId: user._id, role: tenant.role, status: tenant.status ?? 'ACTIVE',
            } as any);
        }
        // What a session issued before the rule was switched on looks like: the account role.
        return { id: String(user._id), email: user.email as string, user, token: f.tokenFor(user, role, f.companyA) };
    };
    const crossAdmin = () => person({ role: 'COMPANY_ADMIN', member: {} });
    const setRole = async (id: string, role: string) =>
        f.models.User.updateOne({ _id: id }, { $set: { role: (await f.models.Role.findOne({ name: role }))!._id } });

    const status = async (token: string, path: string) => (await f.send(token, 'get', path)).status;
    const login = (email: string) => request(f.app).post('/api/auth/login').send({ email, password: PASSWORD, workspace: 'access-a' });
    const refresh = (refreshToken: string) => request(f.app).post('/api/auth/refresh').send({ refreshToken });
    const tokenIn = (body: unknown, name: 'accessToken' | 'refreshToken') =>
        new RegExp(`"${name}":"([^"]+)"`).exec(JSON.stringify(body))?.[1] as string;
    const roleIn = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).role;

    describe('admin in one company, employee in another', () => {
        it('a session that already exists', async () => {
            const p = await crossAdmin();
            const areas = [ADMIN_AREA, '/company/org-chart', '/company/managers', '/company/deletion-logs', '/company/module-access/global',
                '/escalations/rules', '/escalations/dashboard', '/manager/dashboard', '/company/live-monitoring/overview', '/company/shifts'];
            for (const path of areas) expect(await status(p.token, path), path).toBe(strict ? 403 : 200);
            expect(reasonsFor(p.id)).toEqual(logs ? ['ADMIN_ROLE_NOT_HELD_IN_COMPANY'] : []); // once, not per request
            expect(JSON.stringify(ruleLogs())).not.toContain('@');
        });

        it('keeps the access of an ordinary employee', async () => {
            const p = await crossAdmin();
            for (const path of ['/company/projects', '/sticky-notes', '/calls', '/company/calendar/oauth/status']) {
                expect(await status(p.token, path), path).toBe(200);
                expect(await status(f.actors.outsider.token, path), path).toBe(200);
            }
        });

        it('projects: only those they are on', async () => {
            const p = await crossAdmin();
            const [theirs, other] = [await f.createProject(), await f.createProject()];
            await f.models.ProjectTeamMember.create({ projectId: theirs, userId: p.id, addedById: f.actors.admin.userId } as any);
            expect(await status(p.token, `/company/projects/${theirs}`)).toBe(200);
            expect(await status(p.token, `/company/projects/${other}`)).toBe(strict ? 403 : 200);
            expect((await f.send(p.token, 'delete', `/company/projects/${other}`, { reason: 'Role test' })).status).toBe(strict ? 403 : 200);
            const task = await f.createTask(await f.createProject());
            expect((await f.send(p.token, 'delete', `/company/tasks/${task}`, { reason: 'Role test' })).status).toBe(strict ? 403 : 200);
        });

        it('sign-in and token refresh carry the role and permissions of this company', async () => {
            const p = await crossAdmin();
            const signedIn = await login(p.email);
            expect(signedIn.status).toBe(200);
            const role = strict ? 'User' : 'COMPANY_ADMIN';
            expect(signedIn.body.data.user.role).toBe(role);
            expect(roleIn(tokenIn(signedIn.body, 'accessToken'))).toBe(role);
            expect(await status(tokenIn(signedIn.body, 'accessToken'), ADMIN_AREA)).toBe(strict ? 403 : 200);

            const refreshed = await refresh(tokenIn(signedIn.body, 'refreshToken'));
            expect(refreshed.status).toBe(200);
            expect(refreshed.body.data.user.role).toBe(role);
            expect(roleIn(tokenIn(refreshed.body, 'accessToken'))).toBe(role);

            const employee = await login(f.actors.outsider.email);
            const same = (list: string[]) => [...list].sort();
            if (strict) {
                expect(same(signedIn.body.data.user.permissions)).toEqual(same(employee.body.data.user.permissions));
                expect(same(refreshed.body.data.user.permissions)).toEqual(same(employee.body.data.user.permissions));
            } else {
                expect(signedIn.body.data.user.permissions.length).toBeGreaterThan(employee.body.data.user.permissions.length);
            }
            // Same response fields for both, whatever the role.
            expect(Object.keys(signedIn.body.data).sort()).toEqual(Object.keys(employee.body.data).sort());
            expect(Object.keys(signedIn.body.data.user).sort()).toEqual(Object.keys(employee.body.data.user).sort());
        });

        it('remains a full admin of their own company', async () => {
            const p = await crossAdmin();
            expect(await status(f.tokenFor(p.user, 'COMPANY_ADMIN', f.companyB), ADMIN_AREA)).toBe(200);
            expect(reasonsFor(p.id)).toEqual([]);
        });

        it('dashboard and manager scopes', async () => {
            const { DashboardScopeService } = await import('../../src/modules/dashboard/scope/dashboard-scope.service');
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            const p = await crossAdmin();
            const dashboard: any = await DashboardScopeService.resolveScope({ userId: p.id, companyId: A, role: 'COMPANY_ADMIN' } as any, {} as any);
            expect(dashboard.scopeType ?? dashboard.scope).toBe(strict ? 'PROJECTS' : 'COMPANY');
            expect((await TeamAccessService.resolveScope(A, p.id)).isCompanyAdmin).toBe(!strict);
            expect((await TeamAccessService.resolveScope(A, f.actors.admin.userId)).isCompanyAdmin).toBe(true);
        });

        it('is not told about deleted items as an admin', async () => {
            const { DeletionLogService } = await import('../../src/modules/deletion-log/deletion-log.service');
            const p = await crossAdmin();
            const ids = await DeletionLogService.companyAdminIds(A);
            expect(ids.includes(p.id)).toBe(!strict);
            expect(ids).toContain(f.actors.admin.userId);
        });
    });

    describe('people who keep their authority in every mode', () => {
        it('an admin authorized by the tenant membership of this company', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN' } });
            expect(await status(p.token, ADMIN_AREA)).toBe(200);
            const signedIn = await login(p.email);
            expect(signedIn.body.data.user.role).toBe('COMPANY_ADMIN');
            expect((await refresh(tokenIn(signedIn.body, 'refreshToken'))).body.data.user.role).toBe('COMPANY_ADMIN');
            expect(await status(f.tokenFor(p.user, 'COMPANY_ADMIN', f.companyB), ADMIN_AREA)).toBe(200);
            expect(reasonsFor(p.id)).toEqual([]);
        });

        it('the recorded admin of this company', async () => {
            const p = await crossAdmin();
            await Company.updateOne({ _id: A }, { $set: { adminId: p.id } });
            try {
                expect(await status(p.token, ADMIN_AREA)).toBe(200);
                expect(await Actor.resolve(p.user, A).then((a) => a.source)).not.toBe('NONE');
                expect(reasonsFor(p.id)).toEqual([]);
                // The first admin belongs to the company, so a new recorded admin does not demote them.
                expect(await status(f.actors.admin.token, ADMIN_AREA)).toBe(200);
            } finally {
                await Company.updateOne({ _id: A }, { $set: { adminId: f.actors.admin.userId } });
            }
        });

        it('the admin of the company, who has no membership record', async () => {
            expect(await f.models.CompanyMember.exists({ userId: f.actors.admin.userId })).toBeNull();
            expect((await login(f.actors.admin.email)).body.data.user.role).toBe('COMPANY_ADMIN');
            expect(await status(f.actors.admin.token, ADMIN_AREA)).toBe(200);
        });

        it('a Super Admin', async () => {
            const p = await person({ role: 'SUPER_ADMIN', home: null });
            expect(await status(p.token, '/super-admin/companies')).toBe(200);
            expect(await Actor.roleForId(p.id, A, 'SUPER_ADMIN')).toEqual({ allowed: true, role: 'SUPER_ADMIN' });
            const populated: any = await f.models.User.findById(p.id).populate('role').lean();
            expect(await Actor.resolve(populated, A)).toMatchObject({ role: 'SUPER_ADMIN', source: 'PLATFORM', hasAccess: true });
        });

        it.each(['member', 'teamLead', 'client', 'invitedManager', 'workspaceManager', 'roleManager'] as const)('%s', async (name) => {
            const actor = f.actors[name];
            expect(await Actor.roleForId(actor.userId, A, actor.role)).toEqual({ allowed: true, role: actor.role });
            expect((await login(actor.email)).body.data.user.role).toBe(actor.role);
            expect(await status(actor.token, '/company/projects')).toBe(200);
            expect(await status(actor.token, ADMIN_AREA)).toBe(403);
            expect(await status(actor.token, '/manager/dashboard')).toBe(name === 'workspaceManager' ? 200 : 403);
            expect(reasonsFor(actor.userId)).toEqual([]);
        });

        it('a team lead: access through the team, no role of their own', async () => {
            const project = await f.createProject();
            expect(await status(f.actors.teamLead.token, `/company/projects/${project}`)).toBe(200);
            expect(await status(f.actors.teamLead.token, `/company/projects/${await f.createProject({ confidential: true })}`)).toBe(403);
            const user: any = await f.models.User.findById(f.actors.teamLead.userId).populate('role').lean();
            expect(await Actor.resolve(user, A)).toMatchObject({ role: 'User', memberType: 'EMPLOYEE' });
        });
    });

    describe('managers from another company', () => {
        it('are managers here only when typed Manager here, and never get the workspace from it', async () => {
            const employee = await person({ role: 'MANAGER', member: { type: 'EMPLOYEE' } });
            expect(await status(employee.token, '/escalations/dashboard')).toBe(strict ? 403 : 200);
            expect(reasonsFor(employee.id)).toEqual(logs ? ['ROLE_NOT_HELD_IN_COMPANY'] : []);
            const manager = await person({ role: 'MANAGER', member: { type: 'MANAGER' } });
            expect(await status(manager.token, '/escalations/dashboard')).toBe(200);
            expect(reasonsFor(manager.id)).toEqual([]);
            expect(await status(employee.token, '/manager/dashboard')).toBe(403);
            expect(await status(manager.token, '/manager/dashboard')).toBe(403);
        });

        it('an ordinary account is never raised, whatever the membership records say', async () => {
            const p = await person({ role: 'User', member: { type: 'MANAGER' }, tenant: { role: 'COMPANY_ADMIN' } });
            expect((await login(p.email)).body.data.user.role).toBe('User');
            expect(await status(p.token, ADMIN_AREA)).toBe(403);
            expect((await Actor.resolve({ _id: p.id, companyId: f.companyB._id, role: { name: 'User' } }, A)).role).toBe('User');
        });
    });

    describe('memberships that are suspended, inactive or missing', () => {
        it.each(['SUSPENDED', 'INACTIVE'] as const)('%s membership in another company', async (memberStatus) => {
            const p = await person({ role: 'COMPANY_ADMIN', member: { status: memberStatus } });
            expect(await status(p.token, '/company/projects')).toBe(403); // already refused today
            expect((await login(p.email)).status).not.toBe(200);
            expect(await Actor.roleForId(p.id, A, 'COMPANY_ADMIN')).toEqual(strict ? { allowed: false, role: 'User' } : { allowed: true, role: 'COMPANY_ADMIN' });
            expect(reasonsFor(p.id)).toEqual(logs ? ['MEMBERSHIP_NOT_ACTIVE'] : []);
        });

        it('a suspended membership beats an admin tenant membership', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: { status: 'SUSPENDED' }, tenant: { role: 'COMPANY_ADMIN' } });
            expect(await status(p.token, ADMIN_AREA)).toBe(403); // already refused today
            expect((await Actor.resolve({ _id: p.id, companyId: f.companyB._id, role: { name: 'COMPANY_ADMIN' } }, A)).hasAccess).toBe(false);
        });

        it('a suspended tenant membership gives no authority', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN', status: 'SUSPENDED' } });
            expect(await status(p.token, ADMIN_AREA)).toBe(strict ? 403 : 200);
        });

        it('no membership in the company at all', async () => {
            const p = await person({ role: 'COMPANY_ADMIN' });
            expect(await status(p.token, '/company/projects')).toBe(403);
            expect((await login(p.email)).status).not.toBe(200);
            expect((await Actor.resolve({ _id: p.id, companyId: f.companyB._id, role: { name: 'COMPANY_ADMIN' } }, A)))
                .toMatchObject({ hasAccess: false, source: 'NONE', reason: 'NO_MEMBERSHIP' });
        });

        it('home company: no record is accepted as today, a suspended one ends existing sessions', async () => {
            const without = await person({ role: 'User', home: 'A' });
            expect(await status(without.token, '/company/projects')).toBe(200);
            expect((await login(without.email)).status).toBe(200);
            expect(reasonsFor(without.id)).toEqual([]);

            const suspended = await person({ role: 'User', home: 'A', member: { status: 'SUSPENDED' } });
            expect((await login(suspended.email)).status).not.toBe(200); // already refused today
            const open = await status(suspended.token, '/company/projects');
            if (strict) expect(open).toBe(403);
            expect(reasonsFor(suspended.id).every((reason) => reason === 'MEMBERSHIP_NOT_ACTIVE')).toBe(true);
        });

        it('a suspended account is refused before any role is looked at', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN' } });
            await f.models.User.updateOne({ _id: p.id }, { $set: { isActive: false, status: 'SUSPENDED' } });
            expect(await status(p.token, ADMIN_AREA)).toBeGreaterThanOrEqual(401);
            expect(reasonsFor(p.id)).toEqual([]);
        });

        it('an account without a home company', async () => {
            const employee = await person({ role: 'COMPANY_ADMIN', home: null, member: {} });
            expect(await status(employee.token, ADMIN_AREA)).toBe(strict ? 403 : 200);
            const admin = await person({ role: 'COMPANY_ADMIN', home: null, tenant: { role: 'COMPANY_ADMIN' } });
            expect(await status(admin.token, ADMIN_AREA)).toBe(200);
        });
    });

    describe('changes while a session is open', () => {
        it('losing the admin role in this company', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN' } });
            const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
            expect(await status(p.token, ADMIN_AREA)).toBe(200);
            expect((await TeamAccessService.resolveScope(A, p.id)).isCompanyAdmin).toBe(true);
            await TenantMembership.updateOne({ userId: p.id, companyId: A }, { $set: { role: 'EMPLOYEE' } });
            expect(await status(p.token, ADMIN_AREA)).toBe(strict ? 403 : 200);
            // This scope is cached for five minutes; the cached "admin" must not outlive the role.
            expect((await TeamAccessService.resolveScope(A, p.id)).isCompanyAdmin).toBe(!strict);
        });

        it('losing the admin role altogether, with the old token', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', home: 'A' });
            expect(await status(p.token, ADMIN_AREA)).toBe(200);
            await setRole(p.id, 'User');
            expect(await status(p.token, ADMIN_AREA)).toBe(strict ? 403 : 200);
            expect(reasonsFor(p.id)).toEqual(logs ? ['SESSION_ROLE_OUTDATED'] : []);
        });

        it('losing the membership: refresh is refused in every mode', async () => {
            const p = await crossAdmin();
            const signedIn = await login(p.email);
            await f.models.CompanyMember.deleteOne({ userId: p.id, companyId: A });
            expect((await refresh(tokenIn(signedIn.body, 'refreshToken'))).status).toBe(401);
            expect(await status(tokenIn(signedIn.body, 'accessToken'), '/company/projects')).toBe(403);
        });
    });

    describe('impersonation', () => {
        const start = (token: string, targetUserId: string) =>
            request(f.app).post('/api/auth/impersonation/start').set('Authorization', `Bearer ${token}`).send({ targetUserId });
        const stop = (token: string) => request(f.app).post('/api/auth/impersonation/stop').set('Authorization', `Bearer ${token}`).send({});

        it('a Company Admin starts it only from a session in their own company', async () => {
            const p = await crossAdmin();
            const target = await person({ role: 'User', home: 'B' });
            // Signed in to A, where they are an employee: the target is a member of B.
            const fromA = await start(p.token, target.id);
            expect(fromA.status).toBe(strict ? 403 : 200);
            expect(reasonsFor(p.id).includes('IMPERSONATION_OUTSIDE_SESSION_COMPANY')).toBe(logs);
            if (fromA.status === 200) await stop(tokenIn(fromA.body, 'accessToken'));

            // Signed in to B, their own company: allowed in every mode.
            const fromB = await start(f.tokenFor(p.user, 'COMPANY_ADMIN', f.companyB), target.id);
            expect(fromB.status).toBe(200);
            await stop(tokenIn(fromB.body, 'accessToken'));
        });

        it("the company's own admin keeps it", async () => {
            const response = await start(f.actors.admin.token, f.actors.member.userId);
            expect(response.status).toBe(200);
            await stop(tokenIn(response.body, 'accessToken'));
            expect(reasonsFor(f.actors.admin.userId)).toEqual([]);
        });

        it('a Super Admin keeps it, with a reason', async () => {
            const superAdmin = await person({ role: 'SUPER_ADMIN', home: null });
            const response = await request(f.app).post('/api/superadmin/impersonation/start')
                .set('Authorization', `Bearer ${superAdmin.token}`)
                .send({ targetUserId: f.actors.member.userId, reason: 'Support request check' });
            expect([200, 201]).toContain(response.status);
        });
    });

    it('admins do not reach projects of another company through the admin shortcut', async () => {
        const { ProjectService } = await import('../../src/modules/companyadmin/projects/project.service');
        const inB = await f.createProject({ company: f.companyB, createdBy: f.actors.otherAdmin.userId });
        expect(await ProjectService.canAccessProject(A, f.actors.admin.userId, inB)).toBe(!strict);
        expect(await ProjectService.canAccessProject(A, f.actors.admin.userId, await f.createProject())).toBe(true);
        const superAdmin = await person({ role: 'SUPER_ADMIN', home: null });
        expect(await ProjectService.canAccessProject(A, superAdmin.id, inB)).toBe(true);
        expect(await ProjectService.canAccessProject('', superAdmin.id, inB)).toBe(true);
        expect(reasonsFor(f.actors.admin.userId)).toEqual(logs ? ['PROJECT_IN_OTHER_COMPANY'] : []);
    });

    describe('cache', () => {
        const asInProduction = () => { vi.stubEnv('NODE_ENV', 'development'); vi.stubEnv('VITEST', ''); };
        const roleNow = async (p: { id: string }, company = A) =>
            (await Actor.resolve({ _id: p.id, companyId: f.companyB._id, role: { name: 'COMPANY_ADMIN' } }, company));

        it('is kept per company and dropped when a membership, role or owner changes', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN' } });
            asInProduction();
            expect(Cache.enabled()).toBe(true);
            const read = vi.spyOn(f.models.CompanyMember, 'findOne');

            expect((await roleNow(p)).role).toBe('COMPANY_ADMIN');
            expect((await roleNow(p)).role).toBe('COMPANY_ADMIN');
            expect(read).toHaveBeenCalledTimes(1);
            expect(Cache.getMembershipFacts(p.id, String(f.companyB._id))).toBeUndefined();
            expect((await roleNow(p, String(new Types.ObjectId()))).hasAccess).toBe(false); // not answered from A's entry

            await TenantMembership.updateOne({ userId: p.id, companyId: A }, { $set: { role: 'EMPLOYEE' } });
            expect((await roleNow(p)).role).toBe('User');
            await Company.updateOne({ _id: A }, { $set: { adminId: p.id } });
            expect((await roleNow(p)).source).toBe('COMPANY_OWNER');
            await Company.updateOne({ _id: A }, { $set: { adminId: f.actors.admin.userId } });
            expect((await roleNow(p)).role).toBe('User');
            await f.models.CompanyMember.updateOne({ userId: p.id, companyId: A }, { $set: { status: 'SUSPENDED' } });
            expect((await roleNow(p)).hasAccess).toBe(false);
        });

        it('does not keep an answer that was read before a change', async () => {
            const p = await crossAdmin();
            asInProduction();
            const epoch = Cache.epoch();
            Cache.invalidateUser(p.id);
            Cache.setMembershipFacts(p.id, A, { memberStatus: 'ACTIVE', memberType: 'EMPLOYEE', tenantRole: 'COMPANY_ADMIN', isOwner: true }, epoch);
            expect(Cache.getMembershipFacts(p.id, A)).toBeUndefined();
        });
    });

    describe('query overhead', () => {
        /** Counts the resolver's own lookups (recognised by the fields it asks for) during `run`. */
        const countLookups = async (run: () => Promise<unknown>) => {
            const { CompanyMember } = f.models;
            const spies = [
                vi.spyOn(CompanyMember, 'findOne'),
                vi.spyOn(TenantMembership, 'findOne'),
                vi.spyOn(Company, 'findById'),
            ];
            await run();
            const ours = (spy: any, fields: string) => spy.mock.calls.filter((call: unknown[]) => call[1] === fields).length;
            // The membership lookup also reads the membership's permission fields since PR 9 (still one query).
            const membershipLookups = spies[0].mock.calls.filter((call: unknown[]) => typeof call[1] === 'string' && /^status memberType( |$)/.test(call[1])).length;
            const counted = membershipLookups + ours(spies[1], 'role') + ours(spies[2], 'adminId');
            spies.forEach((spy) => spy.mockRestore());
            return counted;
        };
        const requests = async () => {
            const p = await crossAdmin();
            return {
                employee: () => status(f.actors.member.token, '/company/projects'),
                ownAdmin: () => status(f.actors.admin.token, ADMIN_AREA),
                otherCompanyAdmin: () => status(p.token, '/company/projects'),
            };
        };

        it('per request: none when off; with the cache warm, none at all', async () => {
            const calls = await requests();
            const measured: Record<string, Record<string, number>> = { cacheDisabled: {}, cacheCold: {}, cacheWarm: {} };
            for (const [name, call] of Object.entries(calls)) measured.cacheDisabled[name] = await countLookups(call);
            vi.stubEnv('NODE_ENV', 'development');
            vi.stubEnv('VITEST', '');
            Cache.invalidateAll();
            for (const [name, call] of Object.entries(calls)) measured.cacheCold[name] = await countLookups(call);
            for (const [name, call] of Object.entries(calls)) measured.cacheWarm[name] = await countLookups(call);
            // ACCESS_QUERY_REPORT=<file> writes the numbers, for performance notes.
            if (process.env.ACCESS_QUERY_REPORT) fs.appendFileSync(process.env.ACCESS_QUERY_REPORT, `${mode} ${JSON.stringify(measured)}\n`);

            const none = { employee: 0, ownAdmin: 0, otherCompanyAdmin: 0 };
            if (mode === 'off') {
                expect(measured).toEqual({ cacheDisabled: none, cacheCold: none, cacheWarm: none });
                return;
            }
            expect(measured.cacheWarm).toEqual(none);
            // An admin of their own company needs no lookup; an employee one, the membership.
            expect(measured.cacheCold.ownAdmin).toBe(0);
            expect(measured.cacheCold.employee).toBe(1);
            // An admin from elsewhere: membership, then tenant membership and recorded admin, once.
            expect(measured.cacheCold.otherCompanyAdmin).toBe(3);
        });
    });

    it('lookups: none when off, harmless failures in shadow, errors in enforce', async () => {
        const p = await crossAdmin();
        const failing = vi.spyOn(TenantMembership, 'findOne').mockImplementation(() => { throw new Error('database unavailable'); });
        const result = Actor.roleForId(p.id, A, 'COMPANY_ADMIN');
        if (strict) await expect(result).rejects.toThrow('database unavailable');
        else expect(await result).toEqual({ allowed: true, role: 'COMPANY_ADMIN' });
        expect(failing).toHaveBeenCalledTimes(logs ? 1 : 0);
        expect(JSON.stringify(ruleLogs())).not.toContain('database unavailable');
    });

    describe('sockets', () => {
        const SNAPSHOT = 'monitoring:snapshot:ready';
        const DENIED = 'monitoring:error';
        let server: http.Server;
        let io: import('socket.io').Server;
        let recheck: typeof import('../../src/sockets/socket-server').recheckConnectedSockets;
        const open = (token: string) => connectSocket((server.address() as AddressInfo).port, token);
        const serverSide = (userId: string) => [...io.of('/').sockets.values()].find((s) => s.data.user?.userId === userId);

        beforeAll(async () => {
            const sockets = await import('../../src/sockets/socket-server');
            recheck = sockets.recheckConnectedSockets;
            server = http.createServer();
            io = sockets.initSocketServer(server);
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        }, 60_000);
        afterAll(async () => { await io?.close(); });

        const subscribe = async (token: string) => {
            const socket = await open(token);
            expect(socket.refused).toBeNull();
            socket.emit('monitoring:subscribe');
            return { socket, answer: await socket.waitFor([SNAPSHOT, DENIED]) };
        };

        it('live monitoring follows the role in this company', async () => {
            const p = await crossAdmin();
            const cross = await subscribe(p.token);
            expect(cross.answer).toBe(strict ? DENIED : SNAPSHOT);
            expect(serverSide(p.id)!.data.user.role).toBe(strict ? 'User' : 'COMPANY_ADMIN');
            const admin = await subscribe(f.actors.admin.token);
            expect(admin.answer).toBe(SNAPSHOT);
            const employee = await subscribe(f.actors.outsider.token);
            expect(employee.answer).toBe(DENIED);
            for (const { socket } of [cross, admin, employee]) socket.close();
        }, 60_000);

        // Signed in while the membership in A was active; then it changed. Every way in is tried.
        const MEMBERSHIP_CHANGES = ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'REVOKED'] as const;
        const tryEveryWayIn = async (role: 'User' | 'COMPANY_ADMIN', change: (typeof MEMBERSHIP_CHANGES)[number]) => {
            const p = await person({ role, member: {} });
            const signedIn = await login(p.email);
            expect(signedIn.status).toBe(200);
            const accessToken = tokenIn(signedIn.body, 'accessToken');
            if (change === 'REVOKED') await f.models.CompanyMember.deleteOne({ userId: p.id, companyId: A });
            else await f.models.CompanyMember.updateOne({ userId: p.id, companyId: A }, { $set: { status: change } });
            const homeToken = f.tokenFor(p.user, role, f.companyB);
            const socket = await open(accessToken);
            socket.close();
            return {
                session: await status(accessToken, '/company/projects'),
                refresh: (await refresh(tokenIn(signedIn.body, 'refreshToken'))).status,
                signIn: (await login(p.email)).status,
                switchWorkspace: (await request(f.app).post('/api/auth/switch-tenant').set('Authorization', `Bearer ${homeToken}`).send({ targetCompanyId: A })).status,
                socket: socket.refused ? 'refused' : 'connected',
            };
        };

        it.each(['User', 'COMPANY_ADMIN'] as const)('membership changes: %s account from another company', async (role) => {
            const results: Record<string, unknown> = {};
            for (const change of MEMBERSHIP_CHANGES) results[change] = await tryEveryWayIn(role, change);
            const open = { session: 200, refresh: 200, signIn: 200, switchWorkspace: 200, socket: 'connected' };
            // Refresh answers 401 for every refusal (AuthController.refresh).
            const closed = { session: 403, refresh: 401, signIn: 403, switchWorkspace: 403, socket: 'refused' };
            // Today an admin token skips the socket membership check [gap: company-role].
            const closedToday = role === 'COMPANY_ADMIN' && !strict ? { ...closed, socket: 'connected' } : closed;
            expect(results).toEqual({ ACTIVE: open, INACTIVE: closedToday, SUSPENDED: closedToday, REVOKED: closedToday });
        }, 120_000);

        it('an admin account without any membership here cannot connect', async () => {
            const p = await person({ role: 'COMPANY_ADMIN' });
            const socket = await open(p.token);
            if (strict) expect(socket.refused).toMatch(/No access to this organization/);
            else expect(socket.refused).toBeNull();
            socket.close();
        });

        it('open connections follow a change at the next re-check', async () => {
            const p = await person({ role: 'COMPANY_ADMIN', member: {}, tenant: { role: 'COMPANY_ADMIN' } });
            const { socket, answer } = await subscribe(p.token);
            expect(answer).toBe(SNAPSHOT);
            const room = `company:${A}:monitoring`;
            await recheck(io);
            expect(serverSide(p.id)!.rooms.has(room)).toBe(true); // nothing changed, nothing lost

            await TenantMembership.deleteOne({ userId: p.id, companyId: A });
            await recheck(io);
            expect(serverSide(p.id)!.rooms.has(room)).toBe(!strict);
            expect(serverSide(p.id)!.rooms.has(`company:${A}`)).toBe(true);
            socket.emit('monitoring:subscribe');
            expect(await socket.waitFor([SNAPSHOT, DENIED])).toBe(strict ? DENIED : SNAPSHOT);

            await f.models.CompanyMember.deleteOne({ userId: p.id, companyId: A });
            await recheck(io);
            if (strict) {
                expect(await socket.waitFor(['session:revoked'])).toBe('session:revoked');
                expect(serverSide(p.id)).toBeUndefined();
            } else {
                expect(serverSide(p.id)).toBeDefined();
            }
            socket.close();
        }, 60_000);
    });
}
