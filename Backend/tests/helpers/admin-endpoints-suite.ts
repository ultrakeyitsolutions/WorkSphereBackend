/**
 * The `admin-endpoints` rule (calendar credentials and status updates), run once per
 * combination of modes by tests/access-admin-endpoints.<modes>.test.ts.
 *
 * Modes are read when the application is loaded, so each combination needs its own test
 * file (= its own process). `strict` marks what only enforce changes; in off and shadow
 * every response must be today's.
 */
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessFixture, ActorName, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

export type Mode = 'off' | 'shadow' | 'enforce';
export interface SuiteModes { adminEndpoints: Mode; companyRole: Mode }

const CONFIG = '/company/calendar/oauth/google/config';
const CONNECT = '/company/calendar/oauth/google_meet/connect';
const STATUS = '/company/status-updates';
/** Every fixture entry is dated in January 2026. */
const PERIOD = 'startDate=2026-01-01&endDate=2026-01-31';

export function adminEndpointsSuite(modes: SuiteModes): void {
    const strict = modes.adminEndpoints === 'enforce';
    const shadow = modes.adminEndpoints === 'shadow';
    const roleStrict = modes.companyRole === 'enforce';

    let f: AccessFixture;
    let warn: ReturnType<typeof vi.spyOn>;
    let CompanyCalendarConfig: typeof import('../../src/modules/calendar/company-calendar-config.model').CompanyCalendarConfig;
    let CalendarOAuthService: typeof import('../../src/modules/calendar/calendar-oauth.service').CalendarOAuthService;
    let StatusUpdate: typeof import('../../src/modules/status-updates/status-update.model').StatusUpdate;
    let Team: typeof import('../../src/modules/teams/team.model').Team;
    let clearCaches: () => void;
    let STATUS_REVIEW_PERMISSION: string;
    /** Status updates by person. */
    const updates: Record<string, string> = {};
    let sequence = 0;

    beforeAll(async () => {
        const enforced = [modes.adminEndpoints === 'enforce' && 'admin-endpoints', modes.companyRole === 'enforce' && 'company-role'];
        const shadowed = [modes.adminEndpoints === 'shadow' && 'admin-endpoints', modes.companyRole === 'shadow' && 'company-role'];
        process.env.ACCESS_RULES_ENFORCED = enforced.filter(Boolean).join(',');
        process.env.ACCESS_RULES_SHADOW = shadowed.filter(Boolean).join(',');
        f = await createAccessFixture();
        const rules = await import('../../src/modules/access-control/access-rules');
        expect(rules.getRuleMode('admin-endpoints')).toBe(modes.adminEndpoints);
        expect(rules.getRuleMode('company-role')).toBe(modes.companyRole);

        CompanyCalendarConfig = (await import('../../src/modules/calendar/company-calendar-config.model')).CompanyCalendarConfig;
        CalendarOAuthService = (await import('../../src/modules/calendar/calendar-oauth.service')).CalendarOAuthService;
        StatusUpdate = (await import('../../src/modules/status-updates/status-update.model')).StatusUpdate;
        Team = (await import('../../src/modules/teams/team.model')).Team;
        STATUS_REVIEW_PERMISSION = (await import('../../src/modules/access-control/admin-access.service')).STATUS_REVIEW_PERMISSION;
        const { AuthContextCache } = await import('../../src/services/auth-context-cache.service');
        const { TeamAccessService } = await import('../../src/modules/manager/services/team-access.service');
        clearCaches = () => { AuthContextCache.invalidateAll(); TeamAccessService.clearAllMemoryCache(); };

        // roleManager manages `member` (a team they manage); teamLead leads `outsider`.
        await Team.create({
            companyId: f.companyA._id, name: 'Managed', managerIds: [new Types.ObjectId(f.actors.roleManager.userId)],
            memberIds: [new Types.ObjectId(f.actors.member.userId)], projectIds: [], createdBy: new Types.ObjectId(f.actors.admin.userId),
        } as any);
        await Team.updateOne({ _id: f.teamId }, { $set: { memberIds: [new Types.ObjectId(f.actors.outsider.userId)] } });
        for (const name of ['member', 'outsider', 'client', 'roleManager'] as ActorName[]) {
            updates[name] = await f.createStatusUpdate(f.actors[name].userId);
        }
        clearCaches();
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); }, 60_000);

    beforeEach(async () => {
        const { logger } = await import('../../src/config/logger');
        warn = vi.spyOn(logger, 'warn');
    });
    afterEach(() => { vi.restoreAllMocks(); });

    const ruleLogs = (): any[] => warn.mock.calls
        .map((call: unknown[]) => call[0] as any)
        .filter((entry: any) => entry?.accessRule === 'admin-endpoints');
    const reasonsFor = (actor: ActorName): string[] =>
        ruleLogs().filter((entry) => entry.userId === f.actors[actor].userId).map((entry) => entry.reason);
    const employeesIn = (body: any): string[] =>
        (body.data?.updates || []).map((u: any) => String(u.employeeId?._id ?? u.employeeId)).sort();
    const ids = (...names: ActorName[]) => names.map((n) => f.actors[n].userId).sort();

    /** An admin of company A whose account can be changed by a test. */
    const extraAdmin = async () => {
        const { User, Role } = f.models;
        const user: any = await User.create({
            name: `Admin ${++sequence}`, email: `admin${sequence}@access.example`, password: 'not-used',
            role: (await Role.findOne({ name: 'COMPANY_ADMIN' }))!._id, companyId: f.companyA._id,
        } as any);
        const token = f.tokenFor(user, 'COMPANY_ADMIN', f.companyA);
        return { id: String(user._id), token, send: (method: 'get' | 'post', path: string, body?: object) => f.send(token, method, path, body) };
    };

    // ── Calendar ──────────────────────────────────────────────────────────────
    describe('company calendar credentials', () => {
        const NOT_ADMINS: ActorName[] = ['otherAdmin', 'roleManager', 'invitedManager', 'teamLead', 'member', 'client'];

        it('a Company Admin reads and replaces them in every mode', async () => {
            const saved = await f.as('admin', 'post', CONFIG, { clientId: 'admin-client-id', clientSecret: 'admin-secret-value' });
            expect(saved.status).toBe(200);
            const read = await f.as('admin', 'get', CONFIG);
            expect(read.status).toBe(200);
            expect(read.body.data).toMatchObject({ clientId: 'admin-client-id', hasClientSecret: true, isConfigured: true, canManage: true });
            expect(reasonsFor('admin')).toEqual([]);
        });

        it.each(NOT_ADMINS)('%s still reads what connecting needs, never the secret', async (actor) => {
            await CompanyCalendarConfig.deleteMany({});
            await f.as('admin', 'post', CONFIG, { clientId: 'admin-client-id', clientSecret: 'admin-secret-value' });
            const read = await f.as(actor, 'get', CONFIG);
            expect(read.status).toBe(200);
            expect(read.body.data).toMatchObject({ clientId: 'admin-client-id', hasClientSecret: true });
            expect(read.body.data.canManage).toBe(!strict);
            expect(JSON.stringify(read.body)).not.toContain('admin-secret-value');
            expect(Object.keys(read.body.data).sort()).toEqual(['canManage', 'clientId', 'hasClientSecret', 'isConfigured', 'provider', 'redirectUri']);
        });

        it.each(NOT_ADMINS)('%s replaces them only while the rule is not enforced', async (actor) => {
            await CompanyCalendarConfig.deleteMany({});
            await f.as('admin', 'post', CONFIG, { clientId: 'admin-client-id', clientSecret: 'admin-secret-value' });
            const res = await f.as(actor, 'post', CONFIG, { clientId: `${actor}-client-id`, clientSecret: 'not-the-admins' });
            expect(res.status).toBe(strict ? 403 : 200);
            const stored: any = await CompanyCalendarConfig.findOne({ companyId: f.companyA._id, provider: 'google' }).lean();
            expect(stored.clientId).toBe(strict ? 'admin-client-id' : `${actor}-client-id`);
            const logged = reasonsFor(actor).includes('CALENDAR_CREDENTIALS_NOT_ADMIN');
            expect(logged).toBe(strict || shadow);
        });

        it.each(NOT_ADMINS)('%s connects their own calendar; saving credentials while connecting needs an admin', async (actor) => {
            const connect = vi.spyOn(CalendarOAuthService, 'connectProvider')
                .mockResolvedValue({ provider: 'google', isConnected: true, accountEmail: 'calendar@access.example' } as any);
            const own = await f.as(actor, 'post', CONNECT, { code: `code-${++sequence}`, redirectUri: 'https://app.example/oauth/callback', clientId: 'admin-client-id' });
            expect(own.status).toBe(200);
            expect(connect).toHaveBeenCalledTimes(1);

            const withSecret = await f.as(actor, 'post', CONNECT, { code: `code-${++sequence}`, redirectUri: 'https://app.example/oauth/callback', clientId: 'x', clientSecret: 'y' });
            expect(withSecret.status).toBe(strict ? 403 : 200);
            expect(connect).toHaveBeenCalledTimes(strict ? 1 : 2);
        });

        it('personal calendar status stays open to everyone', async () => {
            for (const actor of ['admin', ...NOT_ADMINS] as ActorName[]) {
                expect((await f.as(actor, 'get', '/company/calendar/oauth/status')).status).toBe(200);
            }
        });

        it('an admin who was changed to a member keeps managing on an old session only while the rule is not enforced', async () => {
            const person = await extraAdmin();
            expect((await person.send('post', CONFIG, { clientId: 'still-admin', clientSecret: 'value' })).status).toBe(200);
            const { User, Role } = f.models;
            await User.updateOne({ _id: person.id }, { $set: { role: (await Role.findOne({ name: 'User' }))!._id } });
            clearCaches();
            // Same token as before the change.
            const res = await person.send('post', CONFIG, { clientId: 'after-change', clientSecret: 'value' });
            expect(res.status).toBe(strict ? 403 : 200);
            expect((await person.send('get', CONFIG)).body.data.canManage).toBe(!strict);
        });

        it('a disabled calendar module still refuses members before any of this', async () => {
            const { CompanyModuleAccess } = f.models;
            await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.calendar': false } });
            try {
                expect((await f.as('member', 'get', CONFIG)).status).toBe(403);
                expect((await f.as('member', 'post', CONFIG, { clientId: 'a', clientSecret: 'b' })).status).toBe(403);
                expect((await f.as('admin', 'get', CONFIG)).status).toBe(200);
            } finally {
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $unset: { 'globalSettings.calendar': '' } });
            }
        });

        it('plan features are unchanged: a plan without Google Meet says so, and its admin still manages credentials', async () => {
            const { Plan } = await import('../../src/modules/super-admin/plans/plans.model');
            const { Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model');
            const starter = await Plan.findOne({ code: 'STARTER' });
            await Subscription.updateOne({ companyId: f.companyB._id }, { $set: { planId: starter!._id } });
            const { User } = f.models;
            const owner: any = await User.findById(f.actors.otherAdmin.userId).lean();
            const token = f.tokenFor(owner, 'COMPANY_ADMIN', f.companyB);
            const entitlements = await f.send(token, 'get', '/company/calendar/entitlements');
            expect(entitlements.status).toBe(200);
            expect(entitlements.body.data.providers.google_meet.enabled).toBe(false);
            expect((await f.send(token, 'post', CONFIG, { clientId: 'b-client', clientSecret: 'b-secret' })).status).toBe(200);
        });
    });

    // ── Status updates ────────────────────────────────────────────────────────
    describe('status updates', () => {
        /** Everyone the fixture has, with what enforce gives them on the company-wide endpoints. */
        const REVIEW: Record<string, 'company' | 'scope' | 'refused'> = {
            admin: 'company',
            otherAdmin: 'refused',      // admin of company B, only an employee here
            roleManager: 'scope',       // manages `member`
            invitedManager: 'scope',    // a manager with nobody assigned: only their own
            teamLead: 'refused',        // leads a team, but nobody authorized them
            member: 'refused',
            client: 'refused',
            outsider: 'refused',
        };
        const all = () => ids('member', 'outsider', 'client', 'roleManager');
        const scopeOf: Record<string, () => string[]> = {
            roleManager: () => ids('member', 'roleManager'),
            invitedManager: () => [],
            teamLead: () => ids('outsider'),
        };

        it.each(Object.keys(REVIEW))('%s: the company list', async (actor) => {
            const res = await f.as(actor as ActorName, 'get', `${STATUS}/company?${PERIOD}&limit=100`);
            const expected = strict ? REVIEW[actor] : 'company';
            if (expected === 'refused') {
                expect(res.status).toBe(403);
                expect(res.body.data).toBeUndefined();
                return;
            }
            expect(res.status).toBe(200);
            expect(employeesIn(res.body)).toEqual(expected === 'company' ? all() : scopeOf[actor]());
            if (shadow && REVIEW[actor] !== 'company') expect(reasonsFor(actor as ActorName).length).toBeGreaterThan(0);
        });

        it.each(Object.keys(REVIEW))('%s: the overview counts', async (actor) => {
            const res = await f.as(actor as ActorName, 'get', `${STATUS}/overview?${PERIOD}`);
            const expected = strict ? REVIEW[actor] : 'company';
            if (expected === 'refused') {
                expect(res.status).toBe(403);
                return;
            }
            expect(res.status).toBe(200);
            const counted = expected === 'company' ? all() : scopeOf[actor]();
            expect(res.body.data.totalPeriodUpdates).toBe(counted.length);
            expect(res.body.data.totalAllTimeUpdates).toBe(counted.length);
            expect(res.body.data.employeesSubmitted).toBe(counted.length);
        });

        it('a manager cannot widen the list with filters', async () => {
            const res = await f.as('roleManager', 'get', `${STATUS}/company?${PERIOD}&employeeId=${f.actors.outsider.userId}`);
            expect(res.status).toBe(200);
            expect(employeesIn(res.body)).toEqual(strict ? [] : ids('outsider'));
            const byTeam = await f.as('roleManager', 'get', `${STATUS}/company?${PERIOD}&teamId=${f.teamId}`);
            expect(employeesIn(byTeam.body)).toEqual(strict ? [] : ids('outsider'));
        });

        /** Today: the author and anyone whose session role is an admin role. */
        const VIEW_TODAY: ActorName[] = ['admin', 'otherAdmin', 'member'];
        const VIEW_ENFORCED: ActorName[] = ['admin', 'member', 'roleManager'];
        it.each(Object.keys(REVIEW))("%s: opening member's update", async (actor) => {
            const res = await f.as(actor as ActorName, 'get', `${STATUS}/${updates.member}`);
            // otherAdmin's session role is already "User" when company-role is enforced.
            const today = VIEW_TODAY.includes(actor as ActorName) && !(roleStrict && actor === 'otherAdmin');
            const allowed = strict ? VIEW_ENFORCED.includes(actor as ActorName) : today;
            expect(res.status).toBe(allowed ? 200 : 403);
            if (!allowed) expect(res.body.data).toBeUndefined();
        });

        it.each(Object.keys(REVIEW))("%s: feedback on member's update", async (actor) => {
            const before = ((await StatusUpdate.findById(updates.member).lean()) as any).feedback.length;
            const res = await f.as(actor as ActorName, 'post', `${STATUS}/${updates.member}/feedback`, { comment: 'Looks good' });
            const allowed = !strict || ['admin', 'roleManager'].includes(actor);
            expect(res.status).toBe(allowed ? 201 : 403);
            const after = ((await StatusUpdate.findById(updates.member).lean()) as any).feedback.length;
            expect(after - before).toBe(allowed ? 1 : 0);
            if (shadow && !['admin', 'roleManager'].includes(actor)) {
                expect(reasonsFor(actor as ActorName)).toContain('STATUS_UPDATE_FEEDBACK_OUTSIDE_SCOPE');
            }
        });

        it('employees keep their self-service in every mode', async () => {
            for (const actor of ['member', 'client', 'outsider', 'teamLead'] as ActorName[]) {
                const submitted = await f.as(actor, 'post', STATUS, { todayWork: 'Self-service', date: '2026-02-01' });
                expect(submitted.status).toBe(201);
                const id = submitted.body.data._id;
                expect((await f.as(actor, 'put', `${STATUS}/${id}`, { todayWork: 'Edited' })).status).toBe(200);
                expect((await f.as(actor, 'get', `${STATUS}/${id}`)).status).toBe(200);
                const history = await f.as(actor, 'get', `${STATUS}/my-history?limit=100`);
                expect(history.status).toBe(200);
                const authors = new Set(history.body.data.updates.map((u: any) => String(u.employeeId)));
                expect(authors).toEqual(new Set([f.actors[actor].userId]));
                await StatusUpdate.deleteOne({ _id: id });
            }
        });

        it('clients receive no internal employee information', async () => {
            for (const path of [`${STATUS}/company?${PERIOD}`, `${STATUS}/overview?${PERIOD}`, `${STATUS}/${updates.member}`]) {
                const res = await f.as('client', 'get', path);
                if (strict) {
                    expect(res.status).toBe(403);
                    expect(JSON.stringify(res.body)).not.toContain(f.actors.member.email);
                }
            }
            const own = await f.as('client', 'get', `${STATUS}/${updates.client}`);
            expect(own.status).toBe(200);
        });

        describe('a Team Lead authorized by an admin', () => {
            beforeAll(async () => {
                await f.models.ManagerPermission.create({
                    companyId: f.companyA._id, managerId: new Types.ObjectId(f.actors.teamLead.userId), permissions: [STATUS_REVIEW_PERMISSION],
                    grantedBy: new Types.ObjectId(f.actors.admin.userId), updatedBy: new Types.ObjectId(f.actors.admin.userId),
                } as any);
                clearCaches();
            });
            afterAll(async () => {
                await f.models.ManagerPermission.deleteOne({ managerId: new Types.ObjectId(f.actors.teamLead.userId) });
                clearCaches();
            });

            it('reviews their own team only', async () => {
                const list = await f.as('teamLead', 'get', `${STATUS}/company?${PERIOD}&limit=100`);
                expect(list.status).toBe(200);
                expect(employeesIn(list.body)).toEqual(strict ? scopeOf.teamLead() : all());
                expect((await f.as('teamLead', 'get', `${STATUS}/${updates.outsider}`)).status).toBe(strict ? 200 : 403);
                expect((await f.as('teamLead', 'get', `${STATUS}/${updates.member}`)).status).toBe(403);
                expect((await f.as('teamLead', 'post', `${STATUS}/${updates.outsider}/feedback`, { comment: 'Team lead' })).status).toBe(201);
                expect((await f.as('teamLead', 'post', `${STATUS}/${updates.member}/feedback`, { comment: 'Not my team' })).status).toBe(strict ? 403 : 201);
            });

            it('loses it when the permission is restricted again', async () => {
                await f.models.ManagerPermission.updateOne(
                    { managerId: new Types.ObjectId(f.actors.teamLead.userId) }, { $set: { restrictions: [STATUS_REVIEW_PERMISSION] } }
                );
                clearCaches();
                try {
                    expect((await f.as('teamLead', 'get', `${STATUS}/company?${PERIOD}`)).status).toBe(strict ? 403 : 200);
                } finally {
                    await f.models.ManagerPermission.updateOne(
                        { managerId: new Types.ObjectId(f.actors.teamLead.userId) }, { $set: { restrictions: [] } }
                    );
                    clearCaches();
                }
            });
        });

        describe.each(['SUSPENDED', 'INACTIVE'] as const)('a manager whose membership is %s', (status) => {
            afterEach(async () => {
                await f.models.CompanyMember.updateOne({ userId: f.actors.roleManager.userId, companyId: f.companyA._id }, { $set: { status: 'ACTIVE' } });
                clearCaches();
            });

            it('reviews nobody once the rule applies', async () => {
                await f.models.CompanyMember.updateOne({ userId: f.actors.roleManager.userId, companyId: f.companyA._id }, { $set: { status } });
                clearCaches();
                const res = await f.as('roleManager', 'get', `${STATUS}/company?${PERIOD}`);
                // company-role enforced refuses the session itself; admin-endpoints refuses the review.
                expect(res.status).toBe(strict || roleStrict ? 403 : 200);
                const feedback = await f.as('roleManager', 'post', `${STATUS}/${updates.member}/feedback`, { comment: 'Suspended' });
                expect(feedback.status).toBe(strict || roleStrict ? 403 : 201);
            });
        });

        it('a disabled status-updates module still refuses members and managers in every mode', async () => {
            const { CompanyModuleAccess } = f.models;
            await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.status-updates': false } });
            try {
                for (const actor of ['member', 'roleManager', 'client'] as ActorName[]) {
                    expect((await f.as(actor, 'get', `${STATUS}/my-history`)).status).toBe(403);
                    expect((await f.as(actor, 'get', `${STATUS}/company`)).status).toBe(403);
                }
                expect((await f.as('admin', 'get', `${STATUS}/company`)).status).toBe(200);
            } finally {
                await CompanyModuleAccess.updateOne({ companyId: f.companyA._id }, { $set: { 'globalSettings.status-updates': true } });
            }
        });
    });

    // ── Cost ──────────────────────────────────────────────────────────────────
    it('database queries per decision: none when off; bounded, and fewer once cached, otherwise', async () => {
        const mongoose = (await import('mongoose')).default;
        const { AdminAccessService } = await import('../../src/modules/access-control/admin-access.service');
        const user = (actor: ActorName) => ({ userId: f.actors[actor].userId, companyId: f.companyId, role: f.actors[actor].role });
        const count = async (run: () => Promise<unknown>) => {
            let queries = 0;
            mongoose.set('debug', () => { queries++; });
            try { await run().catch(() => {}); } finally { mongoose.set('debug', false); }
            return queries;
        };
        const decisions: Record<string, () => Promise<unknown>> = {
            adminCredentials: () => AdminAccessService.requireCompanyAdmin(user('admin'), { reason: 'MEASURE', resourceType: 'MEASURE' }),
            memberCredentials: () => AdminAccessService.requireCompanyAdmin(user('member'), { reason: 'MEASURE', resourceType: 'MEASURE' }),
            adminList: () => AdminAccessService.statusUpdateFilter(user('admin'), 'MEASURE'),
            managerList: () => AdminAccessService.statusUpdateFilter(user('roleManager'), 'MEASURE'),
            memberList: () => AdminAccessService.statusUpdateFilter(user('member'), 'MEASURE'),
        };
        const measure = async () => {
            const result: Record<string, number> = {};
            for (const [name, run] of Object.entries(decisions)) result[name] = await count(run);
            return result;
        };
        clearCaches();
        const cacheDisabled = await measure();
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('VITEST', '');
        let cacheCold: Record<string, number>;
        let cacheWarm: Record<string, number>;
        try {
            clearCaches();
            cacheCold = await measure();
            // In a request `authenticate` has already loaded (and cached) the account.
            for (const actor of ['admin', 'member', 'roleManager'] as ActorName[]) await f.as(actor, 'get', '/company/calendar/oauth/status');
            cacheWarm = await measure();
        } finally {
            vi.unstubAllEnvs();
        }
        const measured = { cacheDisabled, cacheCold, cacheWarm };
        // ACCESS_QUERY_REPORT=<file> writes the numbers, for performance notes.
        if (process.env.ACCESS_QUERY_REPORT) {
            (await import('fs')).appendFileSync(process.env.ACCESS_QUERY_REPORT, `admin-endpoints ${JSON.stringify(modes)} ${JSON.stringify(measured)}\n`);
        }
        if (modes.adminEndpoints === 'off') {
            for (const values of Object.values(measured)) for (const value of Object.values(values)) expect(value).toBe(0);
            return;
        }
        // An admin of their own company: decided from the session and account, no membership lookup.
        expect(cacheWarm.adminCredentials).toBe(0);
        expect(cacheWarm.adminList).toBe(0);
        // Warm: only the Team Lead grant check is left for members; managers reuse their cached scope.
        expect(cacheWarm.memberList).toBe(1);
        expect(cacheWarm.managerList).toBe(0);
        for (const name of Object.keys(decisions)) expect(cacheWarm[name]).toBeLessThanOrEqual(cacheCold[name]);
    });

    // ── What is logged ────────────────────────────────────────────────────────
    it('logs only in shadow and enforce, with ids and reason codes only', async () => {
        await f.as('member', 'post', CONFIG, { clientId: 'log-check', clientSecret: 'log-secret' });
        await f.as('roleManager', 'get', `${STATUS}/company?${PERIOD}`);
        await f.as('client', 'get', `${STATUS}/overview?${PERIOD}`);
        const logs = ruleLogs();
        if (!strict && !shadow) {
            expect(logs).toEqual([]);
            return;
        }
        expect(reasonsFor('member')).toContain('CALENDAR_CREDENTIALS_NOT_ADMIN');
        expect(reasonsFor('client')).toContain('STATUS_REVIEW_CLIENT');
        if (shadow) expect(reasonsFor('roleManager')).toContain('STATUS_UPDATES_LIMITED_TO_SCOPE');
        const text = JSON.stringify(logs);
        expect(text).not.toContain('@');
        expect(text).not.toContain('log-secret');
        for (const entry of logs) {
            expect(Object.keys(entry).every((key) => ['accessRule', 'mode', 'reason', 'userId', 'companyId', 'resourceType', 'resourceId'].includes(key))).toBe(true);
        }
    });
}
