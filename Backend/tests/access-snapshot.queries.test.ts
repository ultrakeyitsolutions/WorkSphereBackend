/**
 * PR 11L: what application start-up costs for access decisions, before and after the snapshot.
 *
 *   before  the requests screens make today for access at start-up: GET /company/module-access/me,
 *           GET /manager-access/me, GET /access/features, GET /access/capabilities (one key, as the
 *           header's quick-meeting button asks)
 *   after   GET /company/module-access/me with the snapshot (ACCESS_SNAPSHOT_MODE=enforce)
 *
 * Counted with mongoose debug: database operations, response bytes and time, cold caches (the
 * expensive case: entitlement, feature, scope caches cleared) and warm (the same requests again).
 * AuthContextCache is off under tests, so authentication is counted in full on every request.
 * ACCESS_SNAPSHOT_QUERY_REPORT=<file> writes the table (for the PR report).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

type Row = Record<string, string | number>;

describe('access snapshot: database queries, requests and payload, before and after', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/access-control/access-snapshot-rollout');
    let clearCaches: () => void;
    const table: Row[] = [];

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        process.env.ACCESS_SNAPSHOT_MODE = 'off';
        f = await createAccessFixture();
        rollout = await import('../src/modules/access-control/access-snapshot-rollout');
        const { EntitlementService } = await import('../src/services/entitlement.service');
        const { FeatureAccessService } = await import('../src/modules/companyadmin/settings/feature-access.service');
        const { TeamAccessService } = await import('../src/modules/manager/services/team-access.service');
        clearCaches = () => { EntitlementService.clearAllCache(); FeatureAccessService.clearAllCache(); TeamAccessService.clearAllMemoryCache(); };
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        mongoose.set('debug', false);
        rollout.setAccessSnapshotModeForTests('off');
        console.log('\n[PR 11] access start-up cost\n' + JSON.stringify(table, null, 1));
        if (process.env.ACCESS_SNAPSHOT_QUERY_REPORT) {
            const { writeFileSync } = await import('node:fs');
            writeFileSync(process.env.ACCESS_SNAPSHOT_QUERY_REPORT, JSON.stringify(table, null, 1));
        }
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    /** Runs the requests one after another; returns queries, bytes, time and request count. */
    const measure = async (token: string, paths: string[]) => {
        let queries = 0;
        let bytes = 0;
        mongoose.set('debug', () => { queries++; });
        const started = performance.now();
        try {
            for (const path of paths) {
                const res = await f.send(token, 'get', path);
                expect(res.status, path).toBe(200);
                bytes += Buffer.byteLength(JSON.stringify(res.body));
            }
        } finally {
            mongoose.set('debug', false);
        }
        return { queries, bytes, ms: Math.round(performance.now() - started), requests: paths.length };
    };

    const BEFORE = ['/company/module-access/me', '/manager-access/me', '/access/features', '/access/capabilities?keys=meetings.quickMeeting.create'];
    const AFTER = ['/company/module-access/me'];

    const compare = async (label: string, token: string) => {
        rollout.setAccessSnapshotModeForTests('off');
        clearCaches();
        const beforeCold = await measure(token, BEFORE);
        const beforeWarm = await measure(token, BEFORE);
        const moduleOnlyOff = await measure(token, AFTER);

        rollout.setAccessSnapshotModeForTests('enforce');
        clearCaches();
        const afterCold = await measure(token, AFTER);
        const afterWarm = await measure(token, AFTER);
        rollout.setAccessSnapshotModeForTests('off');

        const row: Row = {
            persona: label,
            'before requests': beforeCold.requests,
            'before queries cold': beforeCold.queries,
            'before queries warm': beforeWarm.queries,
            'before bytes': beforeWarm.bytes,
            'before ms cold': beforeCold.ms,
            'before ms warm': beforeWarm.ms,
            'after requests': afterCold.requests,
            'after queries cold': afterCold.queries,
            'after queries warm': afterWarm.queries,
            'after bytes': afterWarm.bytes,
            'after ms cold': afterCold.ms,
            'after ms warm': afterWarm.ms,
            'module-access/me alone (off), warm queries': moduleOnlyOff.queries,
            'module-access/me alone (off), bytes': moduleOnlyOff.bytes,
        };
        table.push(row);
        return { beforeCold, beforeWarm, afterCold, afterWarm, moduleOnlyOff };
    };

    for (const [label, actor] of [['Employee', 'member'], ['Manager (workspace)', 'workspaceManager'], ['Company Admin', 'admin'], ['Client', 'client']] as const) {
        it(`${label}: one request replaces four, and costs no more queries than they did`, async () => {
            const r = await compare(label, f.actors[actor].token);
            expect(r.afterCold.requests).toBe(1);
            expect(r.afterCold.queries).toBeLessThanOrEqual(r.beforeCold.queries);
            expect(r.afterWarm.queries).toBeLessThanOrEqual(r.beforeWarm.queries);
        });
    }

    it('company switching: the first snapshot in the other company (cold for it)', async () => {
        const other = f.actors.otherAdmin;
        const inB = f.tokenFor({ _id: other.userId, email: other.email }, 'COMPANY_ADMIN', f.companyB);
        rollout.setAccessSnapshotModeForTests('enforce');
        await measure(other.token, AFTER); // warm in A
        const switched = await measure(inB, AFTER);
        rollout.setAccessSnapshotModeForTests('off');
        table.push({ persona: 'Company switch A → B (admin of B)', 'after requests': 1, 'after queries cold': switched.queries, 'after bytes': switched.bytes, 'after ms cold': switched.ms });
        expect(switched.queries).toBeLessThan(120);
    });

    it('permission refresh: the snapshot after an administrator changes a permission', async () => {
        rollout.setAccessSnapshotModeForTests('enforce');
        const token = f.actors.member.token;
        await measure(token, AFTER);
        await f.as('admin', 'put', '/company/users/permissions', { userIds: [f.actors.member.userId], changes: { grant: [], revoke: ['QUICK_MEETING_CREATE'], reset: [] } });
        const refreshed = await measure(token, AFTER);
        await f.as('admin', 'put', '/company/users/permissions', { userIds: [f.actors.member.userId], changes: { grant: [], revoke: [], reset: ['QUICK_MEETING_CREATE'] } });
        rollout.setAccessSnapshotModeForTests('off');
        table.push({ persona: 'Permission refresh (Employee)', 'after requests': 1, 'after queries warm': refreshed.queries, 'after bytes': refreshed.bytes, 'after ms warm': refreshed.ms });
    });

    it('concurrent start-up: five components asking at once (the browser shares one request; the server is measured anyway)', async () => {
        rollout.setAccessSnapshotModeForTests('enforce');
        clearCaches();
        let queries = 0;
        mongoose.set('debug', () => { queries++; });
        const started = performance.now();
        const answers = await Promise.all(Array.from({ length: 5 }, () => f.as('member', 'get', '/company/module-access/me')));
        const ms = Math.round(performance.now() - started);
        mongoose.set('debug', false);
        rollout.setAccessSnapshotModeForTests('off');
        expect(answers.every((r) => r.status === 200)).toBe(true);
        expect(new Set(answers.map((r) => r.body.data.access.revision)).size).toBe(1);
        table.push({ persona: 'Five concurrent snapshot requests, cold (Employee)', 'after requests': 5, 'after queries cold': queries, 'after ms cold': ms });
    });

    it('off: GET /module-access/me costs what it did (no snapshot computed)', async () => {
        rollout.setAccessSnapshotModeForTests('off');
        clearCaches();
        const first = await measure(f.actors.member.token, AFTER);
        const again = await measure(f.actors.member.token, AFTER);
        const res = await f.as('member', 'get', '/company/module-access/me');
        expect(res.body.data.access).toBeUndefined();
        table.push({ persona: 'GET /module-access/me, snapshot off (Employee)', 'after requests': 1, 'after queries cold': first.queries, 'after queries warm': again.queries, 'after bytes': again.bytes });
    });
});
