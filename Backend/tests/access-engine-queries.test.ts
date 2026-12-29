/**
 * PR 8J: database queries per request, before (access-engine off) and after (enforce), for the
 * same requests in one process. Measured with the other seven rules off, then enforced. The
 * engine must never cost more, and the table is printed for the report.
 *
 * AuthContextCache is disabled under tests, so these are the cold-cache numbers: in production
 * part of the "before" column is already served by that 30 s cache.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions'] as const;

describe('database queries per request, engine off vs enforce', () => {
    let f: AccessFixture;
    let rules: typeof import('../src/modules/access-control/access-rules');
    let projectA: string;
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
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        // Printed for the PR report.
        console.log('\n[PR 8J] queries per request\n' + JSON.stringify(table, null, 1));
        if (process.env.ACCESS_QUERY_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ACCESS_QUERY_REPORT, JSON.stringify(table, null, 1));
        }
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    const count = async (send: () => Promise<any>) => {
        await send(); // warm the in-process caches that exist in both modes (plans, features)
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        const res = await send();
        mongoose.set('debug', false);
        return { queries, status: res.status };
    };

    const SCENARIOS: Array<[string, () => Promise<any>]> = [
        ['Project listing (member)', () => f.as('member', 'get', '/company/projects')],
        ['Task listing (member)', () => f.as('member', 'get', `/company/projects/${projectA}/tasks`)],
        ['Manager dashboard (workspace manager)', () => f.as('workspaceManager', 'get', '/manager/dashboard')],
        ['Member permission details (admin)', () => f.as('admin', 'get', `/company/users/permissions/${f.actors.member.userId}`)],
        // Invalid body: the authorization chain runs in full, then validation refuses (no meeting is created).
        ['Meeting creation, authorization (member)', () => f.as('member', 'post', '/meetings/instant', {})],
        ['Resource update (project creator)', () => f.as('member', 'patch', `/company/projects/${projectA}`, { description: 'Same text each time' })],
        ['Permission change (admin)', () => f.as('admin', 'put', '/company/users/permissions', { userIds: [f.actors.outsider.userId], changes: { grant: ['PROJECT_DELETE'] } })],
    ];

    for (const others of ['off', 'enforce'] as const) {
        it(`with the other rules ${others}: the engine never costs more`, async () => {
            const previous = OTHER_RULES.map((rule) => [rule, rules.getRuleMode(rule)] as const);
            const engineBefore = rules.getRuleMode('access-engine');
            try {
                for (const rule of OTHER_RULES) rules.setRuleModeForTests(rule, others);
                const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
                for (const [name, send] of SCENARIOS) {
                    rules.setRuleModeForTests('access-engine', 'off');
                    TeamAccessService.clearAllMemoryCache();
                    const before = await count(send);
                    rules.setRuleModeForTests('access-engine', 'enforce');
                    TeamAccessService.clearAllMemoryCache();
                    const after = await count(send);
                    table.push({ otherRules: others, scenario: name, status: after.status, before: before.queries, after: after.queries, saved: before.queries - after.queries });
                    expect(after.status).toBe(before.status);
                    expect(after.queries).toBeLessThanOrEqual(before.queries);
                }
            } finally {
                for (const [rule, mode] of previous) rules.setRuleModeForTests(rule, mode);
                rules.setRuleModeForTests('access-engine', engineBefore);
                const { User } = f.models as any;
                await User.updateOne({ _id: new Types.ObjectId(f.actors.outsider.userId) }, { $set: { grantedPermissions: [] } });
            }
        }, 300_000);
    }
});
