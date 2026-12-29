/**
 * Members list: a promoted person is listed as a manager, whatever their company role is called,
 * so the screen can offer to demote them; demoting puts them back among the employees.
 * Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('members: promote and demote', () => {
    let f: AccessFixture;
    beforeAll(async () => { f = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => { await f?.stop(); });

    const row = async (list: 'employees' | 'managers') => {
        const res = await f.as('admin', 'get', `/companyadmin/${list}?limit=100`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const people = res.body.data.managers || res.body.data; // the managers list has its own shape
        return people.find((m: any) => String(m.userId || m.managerId) === f.actors.member.userId);
    };
    const setRole = async (role: string) => {
        const res = await f.as('admin', 'post', `/companyadmin/users/${f.actors.member.userId}/role`, { role });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
    };

    it('lists the person where they belong after each change', async () => {
        expect((await row('employees')).memberType).toBe('EMPLOYEE');
        await setRole('MANAGER');
        expect((await row('managers')).memberType).toBe('MANAGER');
        expect(await row('employees')).toBeUndefined();
        await setRole('EMPLOYEE');
        expect((await row('employees')).memberType).toBe('EMPLOYEE');
        expect(await row('managers')).toBeUndefined();
    });

    const id = () => f.actors.member.userId;
    /** What decides the Manager link and what the workspace answers. */
    const workspace = async () => {
        const [me, dashboard] = [await f.as('member', 'get', '/manager-access/me'), await f.as('member', 'get', '/manager/dashboard')];
        return [me.body.data.hasAccess, dashboard.status];
    };
    const permissions = async () => (await f.as('admin', 'get', `/companyadmin/managers/${id()}/permissions`)).body.data;
    const promote = async (body: object) => {
        const res = await f.as('admin', 'post', `/companyadmin/users/${id()}/role`, { role: 'MANAGER', permissions: ['MANAGER_DASHBOARD_VIEW'], ...body });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
    };

    it('tells the admin when saved permissions cannot work, and works once the workspace opens', async () => {
        await promote({});
        expect(await workspace()).toEqual([false, 403]);
        expect(await permissions()).toMatchObject({ workspace: { open: false, reason: 'NO_WORKSPACE_GRANT' }, assigned: 0 });
        const opened = await f.as('admin', 'patch', `/company/module-access/employees/${id()}`, { overrides: { manager: 'ALLOW' } });
        expect(opened.status, JSON.stringify(opened.body)).toBe(200);
        expect(await permissions()).toMatchObject({ workspace: { open: true, reason: null } });
        expect(await workspace()).toEqual([true, 200]);
    });

    it('closes the workspace on demotion, and does not reopen it by itself', async () => {
        await setRole('EMPLOYEE');
        expect(await workspace()).toEqual([false, 403]);
        await promote({ workspaceAccess: true });
        expect(await workspace()).toEqual([true, 200]);
        const demoted = await f.as('admin', 'post', `/companyadmin/managers/${id()}/demote`, {});
        expect(demoted.status, JSON.stringify(demoted.body)).toBe(200);
        expect(await workspace()).toEqual([false, 403]);
    });

    it('does the same when the type is changed in Edit member', async () => {
        const edit = async (memberType: string) => {
            const member = await row(memberType === 'MANAGER' ? 'employees' : 'managers');
            const list = memberType === 'MANAGER' ? 'employees' : 'managers';
            const res = await f.as('admin', 'put', `/companyadmin/${list}/${member.companyMemberId || member.id || member._id}`, { memberType });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
        };
        await edit('MANAGER');
        expect((await row('managers')).memberType).toBe('MANAGER');
        expect(await workspace()).toEqual([true, 200]);
        expect((await permissions()).permissions).not.toContain('MANAGER_REPORTS_EXPORT');
        await edit('EMPLOYEE');
        expect((await row('employees')).memberType).toBe('EMPLOYEE');
        expect(await workspace()).toEqual([false, 403]);
    });
});
