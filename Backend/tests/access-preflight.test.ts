import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { assertLocalUri, DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import type { PreflightReport } from '../src/modules/access-control/access-preflight';

let f: AccessFixture;
let blockedTask: string;
beforeAll(async () => {
    f = await createAccessFixture();
    const { User, Permission, CompanyMember, ManagerPermission } = f.models;
    const id = async (name: string) => (await Permission.findOne({ name }))!._id;
    const set = (actor: keyof AccessFixture['actors'], changes: object) => User.updateOne({ _id: f.actors[actor].userId }, { $set: changes });

    await set('outsider', { grantedPermissions: [await id('PROJECT_DELETE'), await id('LIVE_MONITORING_READ')], revokedPermissions: [await id('QUICK_MEETING_CREATE')] });
    await set('member', { revokedPermissions: [await id('PROJECT_UPDATE'), await id('TASK_UPDATE')] });
    // task-write groups: a Team Lead and a client granted task rights; tasks of and for a client;
    // a confidential project with one task for someone on it and one for someone who is not.
    await set('teamLead', { grantedPermissions: [await id('TASK_UPDATE')] });
    await set('client', { grantedPermissions: [await id('TASK_ASSIGN')] });
    const open = await f.createProject();
    const clientTask = await f.createTask(open, f.actors.client.userId);
    await f.models.Task.updateOne({ _id: clientTask }, { $set: { createdBy: new Types.ObjectId(f.actors.client.userId) } });
    const secret = await f.createProject({ confidential: true });
    await f.createTask(secret, f.actors.member.userId);
    blockedTask = await f.createTask(secret, f.actors.outsider.userId);
    await CompanyMember.create({ companyId: f.companyB._id, userId: f.actors.outsider.userId, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
    await ManagerPermission.create({ companyId: f.companyA._id, managerId: f.actors.teamLead.userId, permissions: [], grantedBy: f.actors.admin.userId, updatedBy: f.actors.admin.userId } as any);
    await Permission.updateOne({ name: 'PROJECT_DELETE' }, { $set: { assignableBy: [] } });
    await f.createProject({ createdBy: f.actors.client.userId });
    // Credentials a member saved before admin-endpoints was enforced (written directly: enforce refuses the request).
    const { CompanyCalendarConfig } = await import('../src/modules/calendar/company-calendar-config.model');
    await CompanyCalendarConfig.create({ companyId: f.companyA._id, provider: 'google', clientId: 'baseline-id', clientSecretEncrypted: 'not-a-real-secret', updatedBy: f.actors.member.userId } as any);
}, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await f?.stop(); }, 60_000);

/** Every document and index in the database, to prove nothing was written. */
async function snapshot(): Promise<string> {
    const db = mongoose.connection.db!;
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
    const contents = await Promise.all(names.map(async (name) => [
        name,
        await db.collection(name).find().sort({ _id: 1 }).toArray(),
        await db.collection(name).indexes(),
    ]));
    return JSON.stringify(contents);
}

const run = async (options?: { sampleSize?: number }): Promise<PreflightReport> => {
    const { runAccessPreflight } = await import('../src/modules/access-control/access-preflight');
    return runAccessPreflight(mongoose.connection.db! as any, options);
};

describe('access preflight', () => {
    it('counts each risk and points at the right records', async () => {
        const report = await run();
        const finding = (id: string) => {
            const found = report.findings.find((item) => item.id === id);
            if (!found) throw new Error(`No finding ${id}`);
            return { count: found.count, samples: [...found.samples].sort() };
        };
        const people = (...names: Array<keyof AccessFixture['actors']>) => ({ count: names.length, samples: names.map((name) => f.actors[name].userId).sort() });

        expect(finding('admin-role-carried-to-other-company')).toEqual(people('otherAdmin'));
        expect(finding('admin-designated-in-other-company').count).toBe(0);
        expect(finding('multi-company-users')).toEqual(people('outsider', 'otherAdmin'));
        expect(finding('member-account-without-membership').count).toBe(0);
        for (const id of ['member-account-membership-not-active', 'member-account-switched-off', 'member-account-removed-from-company']) {
            expect(finding(id).count, id).toBe(0);
        }
        expect(finding('calendar-credentials-saved-by-non-admin').count).toBe(1);

        expect(finding('manager-member-without-manager-role')).toEqual(people('invitedManager', 'workspaceManager'));
        expect(finding('manager-role-without-manager-member').count).toBe(0);
        expect(finding('manager-member-without-workspace-grant')).toEqual(people('roleManager', 'invitedManager'));
        expect(finding('workspace-grant-without-manager-member').count).toBe(0);
        expect(finding('manager-member-without-permission-record').count).toBe(0);
        expect(finding('manager-permission-record-for-non-manager').count).toBe(1);

        expect(finding('overrides-on-multi-company-users')).toEqual(people('outsider'));
        expect(finding('ineffective-quick-meeting-revokes')).toEqual(people('outsider'));
        expect(finding('ineffective-project-delete-grants')).toEqual(people('outsider'));
        expect(finding('live-monitoring-read-without-module')).toEqual(people('outsider'));
        expect(finding('clients-who-can-edit-projects')).toEqual(people('client'));
        expect(finding('projects-created-by-clients').count).toBe(1);

        expect(finding('task-write-grants')).toEqual(people('teamLead'));
        expect(finding('clients-with-task-write-grants')).toEqual(people('client'));
        expect(finding('task-update-revocations')).toEqual(people('member'));
        expect(finding('tasks-created-by-clients').count).toBe(1);
        expect(finding('tasks-assigned-to-clients').count).toBe(1);
        expect(finding('confidential-tasks-assigned-without-project-access')).toEqual({ count: 1, samples: [blockedTask] });

        expect(finding('permission-not-assignable-by-admin')).toEqual({ count: 1, samples: ['PROJECT_DELETE'] });
        expect(finding('module-feature-missing')).toEqual({ count: 1, samples: ['USER_REVIEW_LINKS'] });
        expect(finding('plan-without-user-reviews').samples).toContain('ENTERPRISE');
        expect(report.overrides.find((o) => o.permission === 'PROJECT_UPDATE')).toMatchObject({ granted: 0, revoked: 1 });
        expect(report.totals).toMatchObject({ companies: 2, users: 9, managers: 3, clients: 1 });
    });

    it('treats a recorded admin of the second company as legitimate', async () => {
        await f.models.CompanyMember.db.collection('companies').updateOne({ _id: f.companyA._id }, { $set: { adminId: new Types.ObjectId(f.actors.otherAdmin.userId) } });
        const counts = Object.fromEntries((await run()).findings.map((item) => [item.id, item.count]));
        expect(counts['admin-role-carried-to-other-company']).toBe(0);
        expect(counts['admin-designated-in-other-company']).toBe(1);
        await f.models.CompanyMember.db.collection('companies').updateOne({ _id: f.companyA._id }, { $set: { adminId: new Types.ObjectId(f.actors.admin.userId) } });
    });

    it('tells missing memberships apart from suspended, inactive and deliberately removed ones', async () => {
        const { User, Role, CompanyMember } = f.models;
        const roleId = (await Role.findOne({ name: 'User' }))!._id;
        const account = async (name: string, changes: object = {}, memberStatus?: string) => {
            const user: any = await User.create({ name, email: `${name}@access.example`, password: 'unused', role: roleId, companyId: f.companyA._id, ...changes } as any);
            if (memberStatus) {
                await CompanyMember.create({ companyId: f.companyA._id, userId: user._id, memberType: 'EMPLOYEE', status: memberStatus, roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
            }
            return String(user._id);
        };
        const ids = {
            missing: await account('preflight-missing'),
            suspendedMember: await account('preflight-suspended-member', {}, 'SUSPENDED'),
            inactiveMember: await account('preflight-inactive-member', {}, 'INACTIVE'),
            suspendedAccount: await account('preflight-suspended-account', { isActive: false, status: 'SUSPENDED' }),
            removed: await account('preflight-removed', { isActive: false, status: 'SUSPENDED', accountStatus: 'SUSPENDED', deletionReason: 'REMOVED_FROM_COMPANY' }, 'INACTIVE'),
        };
        try {
            const samples = Object.fromEntries((await run()).findings.map((item) => [item.id, [...item.samples].sort()]));
            expect(samples['member-account-without-membership']).toEqual([ids.missing]);
            expect(samples['member-account-membership-not-active']).toEqual([ids.suspendedMember, ids.inactiveMember].sort());
            expect(samples['member-account-switched-off']).toEqual([ids.suspendedAccount]);
            expect(samples['member-account-removed-from-company']).toEqual([ids.removed]);
        } finally {
            await User.deleteMany({ _id: { $in: Object.values(ids) } });
            await CompanyMember.deleteMany({ userId: { $in: Object.values(ids) } });
        }
    });

    it('contains no names or emails, and --samples=0 leaves record ids out', async () => {
        const { formatPreflightReport } = await import('../src/modules/access-control/access-preflight');
        const full = await run();
        for (const output of [JSON.stringify(full), formatPreflightReport(full)]) {
            expect(output).not.toMatch(/@/);
            expect(output).not.toContain('baseline-id');
            expect(output).not.toContain('Test access-a');
        }
        const countsOnly = await run({ sampleSize: 0 });
        expect(JSON.stringify(countsOnly)).not.toMatch(/[a-f0-9]{24}/);
    });

    it('works on an empty database without creating anything', async () => {
        const { runAccessPreflight } = await import('../src/modules/access-control/access-preflight');
        const empty = mongoose.connection.getClient().db('worksphere_access_empty');
        const report = await runAccessPreflight(empty as any);
        expect(report.totals.users).toBe(0);
        expect(await empty.listCollections().toArray()).toEqual([]);
    });

    it('the command writes nothing: every document and index is identical afterwards', async () => {
        const uri = process.env.MONGODB_URI!;
        assertLocalUri(uri);
        // Let audit entries and notifications from the setup requests finish first.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const before = await snapshot();

        const root = path.resolve(__dirname, '..');
        const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = spawn(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/scripts/access-preflight.ts'), '--json'], {
                cwd: __dirname, // no .env here, so the developer's settings are not loaded
                env: { ...process.env, NODE_ENV: 'development', VITEST: '', MONGODB_URI: uri, JWT_ACCESS_SECRET: 'local-only', JWT_REFRESH_SECRET: 'local-only', BETTERSTACK_SOURCE_TOKEN: '' },
            });
            let output = '';
            let errors = '';
            child.stdout.on('data', (chunk) => { output += chunk; });
            child.stderr.on('data', (chunk) => { errors += chunk; });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, output: code === 0 ? output : errors }));
        });
        expect(result.code, result.output).toBe(0);
        const report: PreflightReport = JSON.parse(result.output);
        expect(report.totals.companies).toBe(2);

        expect(await snapshot()).toBe(before);
    }, 90_000);
});

describe('isolation of the access tests', () => {
    it('accepts only a database on this machine', () => {
        expect(() => assertLocalUri('mongodb://127.0.0.1:27017/x')).not.toThrow();
        expect(() => assertLocalUri('mongodb+srv://cluster.example.net/x')).toThrow();
        expect(() => assertLocalUri('mongodb://127.0.0.1:27017,db.example.net:27017/x')).toThrow();
        expect(() => assertLocalUri('mongodb://user@db.example.net/x')).toThrow();
    });

    it('cannot reach outside hosts', async () => {
        const net = await import('net');
        const error = await new Promise<Error>((resolve) => {
            net.connect({ host: 'example.com', port: 80 }).on('error', resolve);
        });
        expect(error.message).toContain('blocked');
    });
});
