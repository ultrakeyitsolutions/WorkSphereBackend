/**
 * ORG 12.1J: GET /api/v1/company/attendance/status (called by the web and mobile headers on every
 * page) answered 400 "Invalid attendance ID format" because only `/:attendanceId` matched it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccessFixture, AccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('company attendance status route', () => {
    let f: AccessFixture;
    beforeAll(async () => { f = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    it('answers the current status on the company path, as on /v1/attendance', async () => {
        const company = await f.as('member', 'get', '/company/attendance/status');
        const plain = await f.as('member', 'get', '/attendance/status');
        expect(company.status, JSON.stringify(company.body)).toBe(plain.status);
        expect(company.body?.message).not.toMatch(/Invalid attendance ID/);
        if (plain.status === 200) expect(Object.keys(company.body.data ?? {}).sort()).toEqual(Object.keys(plain.body.data ?? {}).sort());
    });

    it('still requires a signed-in user', async () => {
        expect((await f.send(null as any, 'get', '/company/attendance/status')).status).toBe(401);
    });
});
