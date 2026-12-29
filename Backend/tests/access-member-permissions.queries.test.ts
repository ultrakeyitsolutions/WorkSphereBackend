/**
 * PR 9L: database queries per request with company-member-permissions off (before) and
 * enforced (after), for the same requests in one process, with the other rules off and then
 * enforced. Cold caches (AuthContextCache is disabled under tests). Statuses must not change,
 * and reading the permission state of many people must not cost a query per person.
 *
 * ACCESS_QUERY_REPORT=<file> writes the table as JSON.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture, PASSWORD } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const RULE = 'company-member-permissions';
const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions', 'access-engine'] as const;

describe('database queries per request, company-member-permissions off vs enforce', () => {
    let f: AccessFixture;
    let rules: typeof import('../src/modules/access-control/access-rules');
    let projectA: string;
    let multi: { id: string; email: string; token: string };
    const people: string[] = [];
    const table: Array<Record<string, unknown>> = [];

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rules = await import('../src/modules/access-control/access-rules');
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        projectA = await f.createProject({ createdBy: f.actors.member.userId });
        await f.createTask(projectA, f.actors.member.userId);
        await f.createTask(projectA);

        const { User, CompanyMember, Role } = f.models as any;
        const { hashPassword } = await import('../src/utils/password');
        const role = await Role.findOne({ name: 'User' });
        const password = await hashPassword(PASSWORD);
        const user = await User.create({ name: 'Two Companies', email: 'two@pr9q.example', password, role: role._id, companyId: f.companyA._id });
        for (const company of [f.companyA, f.companyB]) {
            await CompanyMember.create({ companyId: company._id, userId: user._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        }
        multi = { id: String(user._id), email: 'two@pr9q.example', token: f.tokenFor(user, 'User', f.companyA) };
        for (let i = 0; i < 50; i++) {
            const u = await User.create({ name: `Bulk ${i}`, email: `bulk${i}@pr9q.example`, password, role: role._id, companyId: f.companyA._id });
            await CompanyMember.create({ companyId: f.companyA._id, userId: u._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
            people.push(String(u._id));
        }
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        console.log('\n[PR 9L] queries per request\n' + JSON.stringify(table, null, 1));
        if (process.env.ACCESS_QUERY_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ACCESS_QUERY_REPORT, JSON.stringify(table, null, 1));
        }
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    /** Queries of one request, after a warm-up run of the same request (`prepare` is not counted). */
    const count = async (send: (prepared: any) => Promise<any>, prepare: () => Promise<any> = async () => null) => {
        await send(await prepare());
        const prepared = await prepare();
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        const res = await send(prepared);
        mongoose.set('debug', false);
        return { queries, status: res.status };
    };

    // The auth routes are mounted at /api/auth (the fixture's send adds /api/v1).
    const auth = async (path: string, body: object, token?: string) => {
        const call = request(f.app).post(`/api${path}`);
        if (token) call.set('Authorization', `Bearer ${token}`);
        return call.send(body);
    };
    const login = (email: string) => auth('/auth/login', { email, password: PASSWORD });
    const SCENARIOS: Array<[string, (prepared: any) => Promise<any>, (() => Promise<any>)?]> = [
        ['Login (member)', () => login(f.actors.member.email)],
        ['Token refresh (member)', (token) => auth('/auth/refresh', { refreshToken: token }), async () => (await login(f.actors.member.email)).body.data.refreshToken],
        ['Company switching (member of two)', () => auth('/auth/switch-workspace', { targetCompanyId: String(f.companyB._id) }, multi.token)],
        ['Member permission details (admin)', () => f.as('admin', 'get', `/company/users/permissions/${f.actors.member.userId}`)],
        ['Bulk permission update, 5 people (admin)', () => f.as('admin', 'put', '/company/users/permissions', { userIds: people.slice(0, 5), changes: { grant: ['PROJECT_DELETE'] } })],
        ['Permission states, 5 people (admin)', () => f.as('admin', 'get', `/company/users/permissions/states?userIds=${people.slice(0, 5).join(',')}`)],
        ['Permission states, 50 people (admin)', () => f.as('admin', 'get', `/company/users/permissions/states?userIds=${people.join(',')}`)],
        ['Project listing (member)', () => f.as('member', 'get', '/company/projects')],
        ['Task listing (member)', () => f.as('member', 'get', `/company/projects/${projectA}/tasks`)],
        ['Manager dashboard (workspace manager)', () => f.as('workspaceManager', 'get', '/manager/dashboard')],
        ['Permission explanation (admin)', () => f.as('admin', 'get', `/company/users/permissions/${f.actors.member.userId}/explain?resourceType=MEETING&action=CREATE&permission=QUICK_MEETING_CREATE`)],
    ];

    for (const others of ['off', 'enforce'] as const) {
        it(`with the other rules ${others}`, async () => {
            const previous = OTHER_RULES.map((rule) => [rule, rules.getRuleMode(rule)] as const);
            try {
                for (const rule of OTHER_RULES) rules.setRuleModeForTests(rule, others);
                const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
                const measured: Record<string, { before: number; after: number }> = {};
                for (const [name, send, prepare] of SCENARIOS) {
                    rules.setRuleModeForTests(RULE, 'off');
                    TeamAccessService.clearAllMemoryCache();
                    const before = await count(send, prepare);
                    rules.setRuleModeForTests(RULE, 'enforce');
                    TeamAccessService.clearAllMemoryCache();
                    const after = await count(send, prepare);
                    measured[name] = { before: before.queries, after: after.queries };
                    table.push({ otherRules: others, scenario: name, status: after.status, before: before.queries, after: after.queries, difference: after.queries - before.queries });
                    expect(after.status, name).toBe(before.status);
                    // Measured at most +3 (membership facts read once more when the engine is off); a guard, not a target.
                    expect(after.queries - before.queries, name).toBeLessThanOrEqual(3);
                }
                // Batched: the permission state of 50 people costs what it costs for 5.
                expect(measured['Permission states, 50 people (admin)'].after).toBe(measured['Permission states, 5 people (admin)'].after);
            } finally {
                for (const [rule, mode] of previous) rules.setRuleModeForTests(rule, mode);
                rules.setRuleModeForTests(RULE, 'off');
            }
        }, 600_000);
    }
});
