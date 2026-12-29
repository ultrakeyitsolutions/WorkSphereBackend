/**
 * Member module overrides (fixed in PR 6, bulk path in PR 6.1): a first override for a member
 * was lost because Mongoose's push() stores a copy and the code edited the original. Through
 * the real API, an isolated database, and a fresh read each time ("save and refresh").
 *
 * Not behind an access rule: the same in off, shadow and enforce (the full suite runs it in each).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

let f: AccessFixture;
beforeAll(async () => { f = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await f?.stop(); }, 60_000);

const admin = () => f.actors.admin.token;
const base = '/company/module-access';
/** What the member's own screen loads after a refresh. */
const effective = async (who: 'member' | 'outsider' | 'client' | 'teamLead') =>
    (await f.send(f.actors[who].token, 'get', `${base}/me`)).body.data.effectiveModules as Record<string, boolean>;
/** What is stored for the member (no cache in between). */
const stored = async (who: string) => {
    const doc: any = await (f.models as any).CompanyModuleAccess.findOne({ companyId: f.companyA._id }).lean();
    const entry = (doc.employeeOverrides || []).find((o: any) => String(o.employeeId) === (f.actors as any)[who].userId);
    return entry ? entry.overrides : undefined;
};

describe('member module overrides', () => {
    it('a first grant is saved and applies after a refresh', async () => {
        expect(await stored('member')).toBeUndefined();
        expect((await effective('member')).manager).toBe(false);
        const res = await f.send(admin(), 'patch', `${base}/employees/${f.actors.member.userId}`, { overrides: { manager: 'ALLOW' } });
        expect(res.status).toBe(200);
        expect((await stored('member')).manager).toBe('ALLOW');
        expect((await effective('member')).manager).toBe(true);
    });

    it('a first denial is saved and applies after a refresh', async () => {
        // status-updates is on for the company (fixture): a denial takes it away from this member only.
        expect((await effective('outsider'))['status-updates']).toBe(true);
        const res = await f.send(admin(), 'patch', `${base}/employees/${f.actors.outsider.userId}`, { overrides: { 'status-updates': 'DENY' } });
        expect(res.status).toBe(200);
        expect((await stored('outsider'))['status-updates']).toBe('DENY');
        expect((await effective('outsider'))['status-updates']).toBe(false);
        expect((await effective('client'))['status-updates']).toBe(true);
    });

    it('updating an existing override replaces it', async () => {
        await f.send(admin(), 'patch', `${base}/employees/${f.actors.member.userId}`, { overrides: { manager: 'DENY' } });
        expect((await stored('member')).manager).toBe('DENY');
        expect((await effective('member')).manager).toBe(false);
    });

    it('removing an override returns to the company default', async () => {
        const res = await f.send(admin(), 'delete', `${base}/employees/${f.actors.member.userId}/overrides/manager`);
        expect(res.status).toBe(200);
        expect((await stored('member'))?.manager).toBeUndefined();
        expect((await effective('member')).manager).toBe(false); // the company default for manager is off
    });

    it('a bulk update saves a first override for each member', async () => {
        expect(await stored('client')).toBeUndefined();
        const res = await f.send(admin(), 'post', `${base}/bulk`, {
            employeeIds: [f.actors.client.userId, f.actors.teamLead.userId], overrides: { calendar: 'DENY' },
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect((await stored('client')).calendar).toBe('DENY');
        expect((await stored('teamLead')).calendar).toBe('DENY');
        expect((await effective('client')).calendar).toBe(false);
    });

    it('members without an override follow the company default when it changes', async () => {
        const res = await f.send(admin(), 'patch', `${base}/global`, { modules: { 'status-updates': false } });
        expect(res.status).toBe(200);
        expect((await effective('member'))['status-updates']).toBe(false);
        await f.send(admin(), 'patch', `${base}/global`, { modules: { 'status-updates': true } });
        expect((await effective('member'))['status-updates']).toBe(true);
        expect((await effective('outsider'))['status-updates']).toBe(false); // their own denial still applies
    });

    it('admins saving at the same time: every change is kept (no 500)', async () => {
        const people = ['member', 'outsider', 'client', 'teamLead'] as const;
        const results = await Promise.all(people.map((who) =>
            f.send(admin(), 'patch', `${base}/employees/${f.actors[who].userId}`, { overrides: { chat: 'DENY' } })));
        expect(results.map((r) => r.status), JSON.stringify(results.map((r) => r.body?.message))).toEqual([200, 200, 200, 200]);
        for (const who of people) expect((await stored(who))?.chat, who).toBe('DENY');
    });
});
