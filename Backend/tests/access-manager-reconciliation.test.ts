/**
 * Manager identity reconciliation (PR 6I): a read-only dry run. It must find each kind of
 * inconsistency, point at the right records, and write nothing (nor accept a write flag).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { assertLocalUri, DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import type { ReconciliationReport } from '../src/modules/access-control/manager-reconciliation';

const oid = (id: unknown) => new Types.ObjectId(String(id));
let f: AccessFixture;
const ids: Record<string, string> = {};

beforeAll(async () => {
    f = await createAccessFixture();
    const { User, Role, CompanyMember, ManagerPermission, CompanyModuleAccess } = f.models as any;
    const { ManagerAssignment } = await import('../src/modules/manager/models/manager-assignment.model');
    const admin = oid(f.actors.admin.userId);
    const company = f.companyA._id;
    const managerRole = await Role.findOne({ name: 'MANAGER' });
    const userRole = await Role.findOne({ name: 'User' });
    const person = async (name: string, memberType: string | null, role = userRole) => {
        const user = await User.create({ name, email: `${name.toLowerCase()}@reconcile.example`, password: 'x'.repeat(60), role: role._id, companyId: company });
        if (memberType) await CompanyMember.create({ companyId: company, userId: user._id, memberType, roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
        ids[name] = String(user._id);
        return user._id;
    };
    const assign = (managerId: unknown, extra: object) => ManagerAssignment.create({
        companyId: company, managerId: oid(managerId), accessLevel: 'FULL', isActive: true, startDate: new Date('2026-01-01'), assignedBy: admin, ...extra,
    } as any);

    // System role MANAGER but an ordinary employee here.
    await person('RoleOnly', 'EMPLOYEE', managerRole);
    // A manager with no permission record.
    await person('NoRecord', 'MANAGER');
    // A suspended manager who still has assignments and the workspace.
    const suspended = await person('Suspended', 'MANAGER');
    await ManagerPermission.create({ companyId: company, managerId: suspended, permissions: ['DASHBOARD_VIEW', 'NOT_A_PERMISSION'], isSuspended: true, grantedBy: admin, updatedBy: admin });
    ids.suspendedAssignment = String((await assign(suspended, { assignmentType: 'ADDITIONAL_TEAM', teamId: oid(f.teamId) }))._id);
    // A workspace grant for someone who is not a manager.
    await CompanyModuleAccess.updateOne({ companyId: company }, {
        $push: { employeeOverrides: { $each: [
            { employeeId: oid(f.actors.member.userId), overrides: { manager: 'ENABLED' } },
            { employeeId: suspended, overrides: { manager: 'ENABLED' } },
        ] } },
    });
    // Assignments: of a non-manager, to a missing team, duplicated, expired, by department.
    ids.nonManagerAssignment = String((await assign(f.actors.teamLead.userId, { assignmentType: 'ADDITIONAL_TEAM', teamId: oid(f.teamId) }))._id);
    ids.invalidAssignment = String((await assign(f.actors.workspaceManager.userId, { assignmentType: 'ADDITIONAL_TEAM', teamId: new Types.ObjectId() }))._id);
    await assign(f.actors.workspaceManager.userId, { assignmentType: 'ADDITIONAL_TEAM', teamId: oid(f.teamId) });
    ids.duplicateAssignment = String((await assign(f.actors.workspaceManager.userId, { assignmentType: 'ADDITIONAL_TEAM', teamId: oid(f.teamId) }))._id);
    ids.expiredAssignment = String((await assign(f.actors.roleManager.userId, { assignmentType: 'ADDITIONAL_TEAM', teamId: oid(f.teamId), endDate: new Date('2026-02-01') }))._id);
    ids.departmentAssignment = String((await assign(f.actors.roleManager.userId, { assignmentType: 'DEPARTMENT', departmentId: new Types.ObjectId() }))._id);
    // A permission record in a company the person is not a member of.
    ids.strayRecord = String((await ManagerPermission.create({ companyId: f.companyB._id, managerId: oid(f.actors.outsider.userId), permissions: [], grantedBy: admin, updatedBy: admin }))._id);
}, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await f?.stop(); }, 60_000);

async function snapshot(): Promise<string> {
    const db = mongoose.connection.db!;
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
    return JSON.stringify(await Promise.all(names.map(async (name) => [name, await db.collection(name).find().sort({ _id: 1 }).toArray(), await db.collection(name).indexes()])));
}

const run = async (options?: { sampleSize?: number }): Promise<ReconciliationReport> => {
    const { runManagerReconciliation } = await import('../src/modules/access-control/manager-reconciliation');
    return runManagerReconciliation(mongoose.connection.db! as any, { now: new Date('2026-06-01'), ...options });
};

describe('manager reconciliation (dry run)', () => {
    it('finds each inconsistency and points at the right records', async () => {
        const report = await run();
        expect(report.mode).toBe('dry-run');
        const samples = (id: string) => {
            const found = report.findings.find((item) => item.id === id);
            if (!found) throw new Error(`No finding ${id}`);
            return found.samples;
        };
        expect(samples('manager-role-not-typed-manager')).toContain(ids.RoleOnly);
        expect(samples('typed-manager-other-role')).toEqual(expect.arrayContaining([f.actors.invitedManager.userId, f.actors.workspaceManager.userId]));
        expect(samples('typed-manager-other-role')).not.toContain(f.actors.roleManager.userId);
        expect(samples('team-lead-without-manager-identity')).toEqual([f.actors.teamLead.userId]);
        expect(samples('permission-record-without-active-membership')).toEqual([ids.strayRecord]);
        expect(samples('assignment-of-non-manager')).toEqual([ids.nonManagerAssignment]);
        expect(samples('manager-without-permission-record')).toEqual([ids.NoRecord]);
        expect(samples('manager-on-default-permissions')).toEqual(expect.arrayContaining([f.actors.roleManager.userId, f.actors.workspaceManager.userId]));
        expect(samples('permission-record-unknown-keys').length).toBe(1);
        expect(samples('suspended-manager-with-active-assignments')).toContain(ids.Suspended);
        expect(samples('suspended-manager-with-workspace-grant')).toContain(ids.Suspended);
        expect(samples('assignment-invalid-target')).toContain(ids.invalidAssignment);
        expect(samples('assignment-department')).toEqual([ids.departmentAssignment]);
        expect(samples('workspace-grant-without-manager-identity')).toEqual([f.actors.member.userId]);
        expect(samples('assignment-duplicate')).toEqual([f.actors.workspaceManager.userId]); // reported per manager
        expect(samples('assignment-expired-still-active')).toEqual([ids.expiredAssignment]);
        for (const finding of report.findings) expect(finding.suggestedAction.length, finding.id).toBeGreaterThan(0);
    });

    it('reports the default permission impact (PR 8A): gains under manager-permissions, drops under manager-identity', async () => {
        const report = await run();
        const samples = (id: string) => report.findings.find((item) => item.id === id)!.samples;
        // On the default set and not suspended: would gain the ungated-by-workspace operations.
        expect(samples('default-impact-gain-MANAGER_CALENDAR_MANAGE')).toEqual(expect.arrayContaining([f.actors.roleManager.userId, f.actors.workspaceManager.userId]));
        expect(samples('default-impact-gain-MANAGER_MEETINGS_MANAGE')).toContain(f.actors.workspaceManager.userId);
        // Reviews need the workspace as well.
        expect(samples('default-impact-gain-MANAGER_LEAVES_REVIEW')).toContain(f.actors.workspaceManager.userId);
        expect(samples('default-impact-gain-MANAGER_LEAVES_REVIEW')).not.toContain(f.actors.roleManager.userId);
        // Suspended managers gain nothing.
        for (const k of ['PROJECT_ASSIGN', 'CALENDAR_MANAGE', 'MEETINGS_MANAGE', 'LEAVES_REVIEW', 'ATTENDANCE_CORRECTIONS_REVIEW']) {
            expect(samples(`default-impact-gain-MANAGER_${k}`)).not.toContain(ids.Suspended);
        }
        expect(samples('default-impact-reduced-to-baseline')).toEqual([ids.NoRecord]);
        expect(report.totals.defaultImpactReducedToBaseline).toBe(1);
    });

    it('with --samples=0 it reports counts only', async () => {
        expect(JSON.stringify(await run({ sampleSize: 0 }))).not.toMatch(/[a-f0-9]{24}/);
    });

    it('the command writes nothing, and refuses any write flag', async () => {
        const uri = process.env.MONGODB_URI!;
        assertLocalUri(uri);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const before = await snapshot();
        const root = path.resolve(__dirname, '..');
        const command = (...args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = spawn(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/scripts/reconcile-manager-identity.ts'), ...args], {
                cwd: __dirname, // no .env here
                env: { ...process.env, NODE_ENV: 'development', VITEST: '', MONGODB_URI: uri, JWT_ACCESS_SECRET: 'local-only', JWT_REFRESH_SECRET: 'local-only', BETTERSTACK_SOURCE_TOKEN: '' },
            });
            let output = '';
            let errors = '';
            child.stdout.on('data', (chunk) => { output += chunk; });
            child.stderr.on('data', (chunk) => { errors += chunk; });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, output: code === 0 ? output : errors }));
        });

        const result = await command('--json');
        expect(result.code, result.output).toBe(0);
        expect(JSON.parse(result.output).mode).toBe('dry-run');
        const refused = await command('--apply');
        expect(refused.code).toBe(1);
        expect(refused.output).toMatch(/only reads/);
        expect(await snapshot()).toBe(before);
    }, 120_000);
});
