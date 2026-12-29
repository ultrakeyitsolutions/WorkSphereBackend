/**
 * ORG 2: department management (create, edit, move, activate, deactivate, archive, restore,
 * dependencies, history, statistics) through the real Express app, against an isolated
 * in-memory MongoDB replica set (synthetic companies and people only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

describe('ORG 2 department management', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let Department: typeof import('../src/modules/organization/department.model').Department;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let DepartmentHistory: typeof import('../src/modules/organization/department-history.model').DepartmentHistory;
    let M: typeof import('../src/modules/organization/department-membership.service').DepartmentMembershipService;
    let C: typeof import('../src/modules/organization/department-compatibility.service').DepartmentCompatibilityService;
    let V: typeof import('../src/modules/organization/department-validation.service').DepartmentValidationService;
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let a = '';
    let b = '';
    let memberCompanyMemberId = '';
    let seq = 0;
    let tokenB = '';
    /** Company B's admin, signed in to company B. */
    const asB = (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => f.send(tokenB, method, path, body);

    /** A fresh, unique name so tests do not depend on each other. */
    const unique = (prefix: string) => `${prefix} ${++seq}`;
    const create = async (body: Record<string, unknown>, actor: any = 'admin') => f.as(actor, 'post', '/departments', body);
    const createOk = async (body: Record<string, unknown>) => {
        const res = await create(body);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body.data.department as { id: string; version: number; code: string; status: string; parentDepartmentId: string | null };
    };
    const current = async (id: string) => (await Department.findById(id).lean()) as any;
    const history = (id: string) => DepartmentHistory.find({ departmentId: new Types.ObjectId(id) }).sort({ createdAt: 1, _id: 1 }).lean();

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        rollout = await import('../src/modules/organization/organization-rollout');
        ({ Department } = await import('../src/modules/organization/department.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        ({ DepartmentHistory } = await import('../src/modules/organization/department-history.model'));
        ({ DepartmentMembershipService: M } = await import('../src/modules/organization/department-membership.service'));
        ({ DepartmentCompatibilityService: C } = await import('../src/modules/organization/department-compatibility.service'));
        ({ DepartmentValidationService: V } = await import('../src/modules/organization/department-validation.service'));
        ({ Team } = await import('../src/modules/teams/team.model'));
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        await Promise.all([Department.createIndexes(), DepartmentMembership.createIndexes(), DepartmentHistory.createIndexes(), OrganizationLock.createIndexes(), Team.createIndexes()]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        a = f.companyId;
        b = String(f.companyB._id);
        const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: new Types.ObjectId(f.actors.member.userId) }).lean();
        memberCompanyMemberId = String(row._id);
        tokenB = f.tokenFor({ _id: f.actors.otherAdmin.userId, email: f.actors.otherAdmin.email }, 'COMPANY_ADMIN', f.companyB);
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); });

    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    // ── Create ───────────────────────────────────────────────────────────────

    describe('create', () => {
        it('creates with a generated code and records CREATED in history', async () => {
            const res = await create({ name: 'Human Resources', description: 'People team', color: '#123ABC', icon: 'users', sortOrder: 4 });
            expect(res.status).toBe(201);
            const d = res.body.data.department;
            expect(d).toMatchObject({ name: 'Human Resources', code: 'HR', status: 'ACTIVE', color: '#123ABC', icon: 'users', sortOrder: 4, parentDepartmentId: null, version: 0 });
            expect(res.body.data.actions).toMatchObject({ canEdit: true, canDeactivate: true, canActivate: false, canRestore: false });
            const h = await history(d.id);
            expect(h).toHaveLength(1);
            expect(h[0]).toMatchObject({ action: 'CREATED', version: 0 });
            expect(String(h[0].actorId)).toBe(f.actors.admin.userId);
            expect(h[0].changes.map((c: any) => c.field)).toEqual(expect.arrayContaining(['name', 'code', 'status', 'color']));
        });

        it('generates the next free code and accepts a manual code', async () => {
            const first = await createOk({ name: 'Quality Assurance' });
            const second = await createOk({ name: 'Quality Audit' });
            expect(first.code).toBe('QA');
            expect(second.code).toBe('QA-2');
            const manual = await createOk({ name: unique('Manual'), code: 'mnl-1' });
            expect(manual.code).toBe('MNL-1');
            const suggestion = await f.as('admin', 'get', `/departments/code-suggestion?name=${encodeURIComponent('Quality Assurance')}`);
            expect(suggestion.body.data.code).toBe('QA-3');
        });

        it('refuses duplicate codes and duplicate names under the same parent', async () => {
            const parent = await createOk({ name: unique('Parent'), code: 'DUPP' + seq });
            const dupCode = await create({ name: unique('Other'), code: parent.code });
            expect(dupCode.status).toBe(409);
            expect(dupCode.body.message).toMatch(/code is already used/);
            await createOk({ name: 'Payroll', parentDepartmentId: parent.id });
            const dupName = await create({ name: '  payroll ', parentDepartmentId: parent.id });
            expect(dupName.status).toBe(409);
            expect(dupName.body.message).toMatch(/name already exists/);
            // The same name elsewhere is fine.
            await createOk({ name: 'Payroll' });
        });

        it('validates required fields, parents and unknown fields', async () => {
            expect((await create({})).status).toBe(400);
            expect((await create({ name: 'X' })).status).toBe(400);
            expect((await create({ name: 'Bad <b>' })).status).toBe(400);
            expect((await create({ name: unique('Bad code'), code: '!' })).status).toBe(400);
            expect((await create({ name: unique('Ghost parent'), parentDepartmentId: new Types.ObjectId().toString() })).status).toBe(400);
            expect((await create({ name: unique('Archived'), status: 'ARCHIVED' })).status).toBe(400);
            const injected = await create({ name: unique('Injected'), companyId: b });
            expect(injected.status).toBe(400);
            expect(injected.body.message).toMatch(/cannot be changed/);
        });

        it('refuses a parent from another company without revealing it', async () => {
            rollout.setOrganizationFoundationForTests('pilot', [a, b]);
            const foreign = await asB('post', '/departments', { name: unique('Foreign') });
            expect(foreign.status).toBe(201);
            const res = await create({ name: unique('Cross'), parentDepartmentId: foreign.body.data.department.id });
            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Parent department was not found');
        });

        it('keeps an active department from being created under an inactive parent', async () => {
            const parent = await createOk({ name: unique('Dormant'), status: 'INACTIVE' });
            const active = await create({ name: unique('Child'), parentDepartmentId: parent.id });
            expect(active.status).toBe(400);
            expect(active.body.code).toBe('PARENT_INACTIVE');
            expect((await create({ name: unique('Child'), parentDepartmentId: parent.id, status: 'INACTIVE' })).status).toBe(201);
        });

        it('lets only one of two concurrent identical creations through', async () => {
            const name = unique('Concurrent');
            const results = await Promise.all([create({ name }), create({ name }), create({ name })]);
            expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
            expect(await Department.countDocuments({ companyId: f.companyA._id, normalizedName: name.toLowerCase() })).toBe(1);
            const codes = await Promise.all([create({ name: unique('Code race'), code: 'RACE' }), create({ name: unique('Code race'), code: 'RACE' })]);
            expect(codes.map((r) => r.status).sort()).toEqual([201, 409]);
        });
    });

    // ── Edit and move ────────────────────────────────────────────────────────

    describe('edit and move', () => {
        it('updates fields with the current version and records the changes', async () => {
            const d = await createOk({ name: unique('Editable') });
            const res = await f.as('admin', 'patch', `/departments/${d.id}`, { name: unique('Edited'), description: 'New text', color: '#00AA00', version: 0, reason: 'Rename' });
            expect(res.status).toBe(200);
            expect(res.body.data.department.version).toBe(1);
            const [, updated] = await history(d.id);
            expect(updated).toMatchObject({ action: 'UPDATED', reason: 'Rename', version: 1 });
            expect(updated.changes.map((c: any) => c.field).sort()).toEqual(['color', 'description', 'name']);
            // No change: no new version, no history.
            const same = await f.as('admin', 'patch', `/departments/${d.id}`, { color: '#00AA00', version: 1 });
            expect(same.body.message).toBe('No changes');
            expect(await history(d.id)).toHaveLength(2);
        });

        it('requires the version and refuses a stale one with VERSION_CONFLICT', async () => {
            const d = await createOk({ name: unique('Versioned') });
            expect((await f.as('admin', 'patch', `/departments/${d.id}`, { name: unique('No version') })).status).toBe(400);
            await f.as('admin', 'patch', `/departments/${d.id}`, { description: 'one', version: 0 });
            const stale = await f.as('admin', 'patch', `/departments/${d.id}`, { description: 'two', version: 0 });
            expect(stale.status).toBe(409);
            expect(stale.body.code).toBe('VERSION_CONFLICT');
            expect(stale.body.errors.currentVersion).toBe(1);
            expect((await current(d.id)).description).toBe('one');
        });

        it('lets only one of two concurrent edits of the same version win', async () => {
            const d = await createOk({ name: unique('Contended') });
            const results = await Promise.all([
                f.as('admin', 'patch', `/departments/${d.id}`, { description: 'first', version: 0 }),
                f.as('admin', 'patch', `/departments/${d.id}`, { description: 'second', version: 0 }),
            ]);
            expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
            expect((await current(d.id)).version).toBe(1);
            expect((await history(d.id)).filter((h: any) => h.action === 'UPDATED')).toHaveLength(1);
        });

        it('moves under another parent (PARENT_CHANGED) and refuses self, descendants and cycles', async () => {
            const top = await createOk({ name: unique('Top') });
            const mid = await createOk({ name: unique('Mid'), parentDepartmentId: top.id });
            const leaf = await createOk({ name: unique('Leaf'), parentDepartmentId: mid.id });
            const other = await createOk({ name: unique('Other') });
            const self = await f.as('admin', 'patch', `/departments/${top.id}`, { parentDepartmentId: top.id, version: 0 });
            expect(self.status).toBe(400);
            const underDescendant = await f.as('admin', 'patch', `/departments/${top.id}`, { parentDepartmentId: leaf.id, version: 0 });
            expect(underDescendant.status).toBe(400);
            expect(underDescendant.body.message).toMatch(/own subdepartments/);
            const moved = await f.as('admin', 'patch', `/departments/${leaf.id}`, { parentDepartmentId: other.id, version: 0 });
            expect(moved.status).toBe(200);
            const h = (await history(leaf.id)).at(-1) as any;
            expect(h.action).toBe('PARENT_CHANGED');
            expect(h.changes[0]).toEqual({ field: 'parentDepartmentId', from: mid.id, to: other.id });
            const toTop = await f.as('admin', 'patch', `/departments/${leaf.id}`, { parentDepartmentId: null, version: 1 });
            expect(toTop.body.data.department.parentDepartmentId).toBeNull();
        });

        it('never closes a cycle when two admins move departments under each other at once', async () => {
            for (let round = 0; round < 3; round++) {
                const x = await createOk({ name: unique('X') });
                const y = await createOk({ name: unique('Y') });
                const results = await Promise.all([
                    f.as('admin', 'patch', `/departments/${x.id}`, { parentDepartmentId: y.id, version: 0 }),
                    f.as('admin', 'patch', `/departments/${y.id}`, { parentDepartmentId: x.id, version: 0 }),
                ]);
                expect(results.filter((r) => r.status === 200)).toHaveLength(1);
                expect(V.findCycles(await V.loadParentLinks(a)).size).toBe(0);
            }
        });

        it('refuses moving an active department under an inactive one, and editing archived ones', async () => {
            const dormant = await createOk({ name: unique('Dormant'), status: 'INACTIVE' });
            const live = await createOk({ name: unique('Live') });
            const res = await f.as('admin', 'patch', `/departments/${live.id}`, { parentDepartmentId: dormant.id, version: 0 });
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('PARENT_INACTIVE');
            const gone = await createOk({ name: unique('Gone') });
            await f.as('admin', 'delete', `/departments/${gone.id}`, { version: 0 });
            const edit = await f.as('admin', 'patch', `/departments/${gone.id}`, { description: 'x', version: 1 });
            expect(edit.status).toBe(400);
            expect(edit.body.code).toBe('INVALID_STATUS');
        });

        it('refuses a status change through PATCH', async () => {
            const d = await createOk({ name: unique('Status') });
            expect((await f.as('admin', 'patch', `/departments/${d.id}`, { status: 'INACTIVE', version: 0 })).status).toBe(400);
        });
    });

    // ── Activate / deactivate ────────────────────────────────────────────────

    describe('activate and deactivate', () => {
        it('needs subdepartments included, then deactivates the subtree with history for each', async () => {
            const parent = await createOk({ name: unique('Ops') });
            const child = await createOk({ name: unique('Ops child'), parentDepartmentId: parent.id });
            const grandchild = await createOk({ name: unique('Ops grandchild'), parentDepartmentId: child.id });
            const refused = await f.as('admin', 'patch', `/departments/${parent.id}/deactivate`, { version: 0 });
            expect(refused.status).toBe(409);
            expect(refused.body.code).toBe('ACTIVE_SUBDEPARTMENTS');
            expect(refused.body.errors.count).toBe(2);
            const preview = await f.as('admin', 'get', `/departments/${parent.id}/dependencies`);
            expect(preview.body.data.deactivate).toMatchObject({ allowed: true, cascadeCount: 2 });
            const ok = await f.as('admin', 'patch', `/departments/${parent.id}/deactivate`, { version: 0, includeSubdepartments: true, reason: 'Paused' });
            expect(ok.status).toBe(200);
            expect(ok.body.data.affectedIds.sort()).toEqual([child.id, grandchild.id].sort());
            for (const id of [parent.id, child.id, grandchild.id]) {
                expect((await current(id)).status).toBe('INACTIVE');
                expect((await history(id)).at(-1)).toMatchObject({ action: 'DEACTIVATED' });
            }
            expect(((await history(child.id)).at(-1) as any).reason).toMatch(/Deactivated with parent/);
        });

        it('keeps memberships and teams on deactivation, and refuses new assignments to inactive departments', async () => {
            const d = await createOk({ name: unique('Keeps') });
            await M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: memberCompanyMemberId });
            await C.linkTeam(a, f.teamId, d.id);
            await f.as('admin', 'patch', `/departments/${d.id}/deactivate`, { version: 0 });
            expect(await DepartmentMembership.countDocuments({ departmentId: new Types.ObjectId(d.id), status: 'ACTIVE' })).toBe(1);
            expect(String((await Team.findById(f.teamId).lean() as any).organizationDepartmentId)).toBe(d.id);
            const other: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: new Types.ObjectId(f.actors.teamLead.userId) }).lean();
            await expect(M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: String(other._id) })).rejects.toThrow(/inactive department/);
            const spare = await Team.create({ companyId: f.companyA._id, name: unique('Spare team'), memberIds: [], projectIds: [], createdBy: new Types.ObjectId(f.actors.admin.userId) } as any);
            await expect(C.linkTeam(a, String(spare._id), d.id)).rejects.toThrow(/inactive department/);
            // Clean up for other tests: unlink the team, end the membership.
            await C.linkTeam(a, f.teamId, null);
            await DepartmentMembership.updateMany({ departmentId: new Types.ObjectId(d.id) }, { $set: { status: 'ENDED', endDate: new Date() } });
        });

        it('activates only under an active parent', async () => {
            const parent = await createOk({ name: unique('P') });
            const child = await createOk({ name: unique('C'), parentDepartmentId: parent.id });
            await f.as('admin', 'patch', `/departments/${parent.id}/deactivate`, { version: 0, includeSubdepartments: true });
            const refused = await f.as('admin', 'patch', `/departments/${child.id}/activate`, { version: 1 });
            expect(refused.status).toBe(400);
            expect(refused.body.code).toBe('PARENT_INACTIVE');
            expect((await f.as('admin', 'patch', `/departments/${parent.id}/activate`, { version: 1 })).status).toBe(200);
            const ok = await f.as('admin', 'patch', `/departments/${child.id}/activate`, { version: 1 });
            expect(ok.status).toBe(200);
            expect(ok.body.data.department.status).toBe('ACTIVE');
            expect((await history(child.id)).at(-1)).toMatchObject({ action: 'ACTIVATED' });
            const again = await f.as('admin', 'patch', `/departments/${child.id}/activate`, { version: 2 });
            expect(again.body.code).toBe('INVALID_STATUS');
        });
    });

    // ── Archive / restore ────────────────────────────────────────────────────

    describe('archive and restore', () => {
        it('blocks archiving with dependencies, explains them, and writes no history', async () => {
            const d = await createOk({ name: unique('Busy') });
            await createOk({ name: unique('Busy child'), parentDepartmentId: d.id });
            await M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: memberCompanyMemberId });
            const team = await Team.create({ companyId: f.companyA._id, name: unique('Busy team'), memberIds: [], projectIds: [], createdBy: new Types.ObjectId(f.actors.admin.userId) } as any);
            await C.linkTeam(a, String(team._id), d.id);
            const before = (await history(d.id)).length;
            const res = await f.as('admin', 'delete', `/departments/${d.id}`, { version: 0 });
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('DEPENDENCIES');
            expect(res.body.errors.blockers.map((x: any) => x.code).sort()).toEqual(['ACTIVE_MEMBERSHIPS', 'LINKED_TEAMS', 'LIVE_SUBDEPARTMENTS']);
            expect(res.body.errors.blockers.every((x: any) => x.message && x.resolution)).toBe(true);
            expect((await current(d.id)).status).toBe('ACTIVE');
            expect(await history(d.id)).toHaveLength(before);
            const preview = await f.as('admin', 'get', `/departments/${d.id}/dependencies`);
            expect(preview.body.data).toMatchObject({ memberships: { active: 1 }, teams: { total: 1 }, archive: { allowed: false } });
            expect(preview.body.data.subdepartments.items).toHaveLength(1);
            // Nothing was removed automatically.
            expect(await DepartmentMembership.countDocuments({ departmentId: new Types.ObjectId(d.id), status: 'ACTIVE' })).toBe(1);
            await DepartmentMembership.updateMany({ departmentId: new Types.ObjectId(d.id) }, { $set: { status: 'ENDED', endDate: new Date() } });
        });

        it('archives a department without dependencies; its name can be reused, its code stays reserved', async () => {
            const name = unique('Retired');
            const d = await createOk({ name, code: `RT${seq}` });
            const res = await f.as('admin', 'delete', `/departments/${d.id}`, { version: 0, reason: 'Merged' });
            expect(res.status).toBe(200);
            expect(res.body.data.department.status).toBe('ARCHIVED');
            expect(res.body.data.actions).toMatchObject({ canRestore: true, canEdit: false, canArchive: false });
            const doc = await current(d.id);
            expect(doc).toMatchObject({ status: 'ARCHIVED', nameKey: null });
            expect(doc.archivedAt).toBeTruthy();
            expect((await history(d.id)).at(-1)).toMatchObject({ action: 'ARCHIVED', reason: 'Merged' });
            expect((await create({ name })).status).toBe(201);
            expect((await create({ name: unique('Code thief'), code: d.code })).status).toBe(409);
            const again = await f.as('admin', 'delete', `/departments/${d.id}?version=1`);
            expect(again.body.code).toBe('INVALID_STATUS');
        });

        it('restores as INACTIVE, checks the parent and the name', async () => {
            const parent = await createOk({ name: unique('RP') });
            const child = await createOk({ name: unique('RC'), parentDepartmentId: parent.id });
            await f.as('admin', 'delete', `/departments/${child.id}`, { version: 0 });
            await f.as('admin', 'delete', `/departments/${parent.id}`, { version: 0 });
            const blocked = await f.as('admin', 'post', `/departments/${child.id}/restore`, { version: 1 });
            expect(blocked.status).toBe(400);
            expect(blocked.body.code).toBe('PARENT_UNAVAILABLE');
            const preview = await f.as('admin', 'get', `/departments/${child.id}/dependencies`);
            expect(preview.body.data.restore.blockers.map((x: any) => x.code)).toContain('PARENT_UNAVAILABLE');
            const atTop = await f.as('admin', 'post', `/departments/${child.id}/restore`, { version: 1, parentDepartmentId: null });
            expect(atTop.status).toBe(200);
            expect(atTop.body.data.department).toMatchObject({ status: 'INACTIVE', parentDepartmentId: null });
            const h = (await history(child.id)).at(-1) as any;
            expect(h.action).toBe('RESTORED');
            expect(h.changes.map((c: any) => c.field)).toEqual(['status', 'parentDepartmentId']);

            // A live department took the name: restoring is refused with NAME_TAKEN.
            const name = unique('Twin');
            const old = await createOk({ name });
            await f.as('admin', 'delete', `/departments/${old.id}`, { version: 0 });
            await createOk({ name });
            const clash = await f.as('admin', 'post', `/departments/${old.id}/restore`, { version: 1 });
            expect(clash.status).toBe(409);
            expect(clash.body.code).toBe('NAME_TAKEN');
        });

        it('restoring grants nothing and reactivates nothing', async () => {
            const d = await createOk({ name: unique('Quiet') });
            await f.as('admin', 'delete', `/departments/${d.id}`, { version: 0 });
            await f.as('admin', 'post', `/departments/${d.id}/restore`, { version: 1 });
            expect((await current(d.id)).status).toBe('INACTIVE');
            const access = await f.as('member', 'get', '/departments/access');
            expect(access.body.data.capabilities).toMatchObject({ DEPARTMENT_CREATE: false, DEPARTMENT_UPDATE: false });
        });
    });

    // ── History, statistics, details ─────────────────────────────────────────

    describe('history and reads', () => {
        it('pages history newest first with actor names, scoped to the company', async () => {
            const d = await createOk({ name: unique('Logged') });
            for (let v = 0; v < 3; v++) await f.as('admin', 'patch', `/departments/${d.id}`, { description: `v${v}`, version: v });
            const page1 = await f.as('admin', 'get', `/departments/${d.id}/history?limit=2`);
            expect(page1.status).toBe(200);
            expect(page1.body.data.pagination).toMatchObject({ total: 4, totalPages: 2, hasNextPage: true });
            expect(page1.body.data.items[0]).toMatchObject({ action: 'UPDATED', version: 3 });
            expect(page1.body.data.items[0].actor.name).toBeTruthy();
            const page2 = await f.as('admin', 'get', `/departments/${d.id}/history?limit=2&page=2`);
            expect(page2.body.data.items.at(-1).action).toBe('CREATED');
            rollout.setOrganizationFoundationForTests('pilot', [a, b]);
            expect((await asB('get', `/departments/${d.id}/history`)).status).toBe(404);
        });

        it('reports company statistics in one call', async () => {
            const res = await f.as('admin', 'get', '/departments/stats');
            expect(res.status).toBe(200);
            const live = await Department.countDocuments({ companyId: f.companyA._id });
            expect(res.body.data.total).toBe(live);
            expect(res.body.data.active + res.body.data.inactive + res.body.data.archived).toBe(live);
            expect(res.body.data.subdepartments).toBe(await Department.countDocuments({ companyId: f.companyA._id, status: { $ne: 'ARCHIVED' }, parentDepartmentId: { $ne: null } }));
        });

        it('lists teams and members of a department for admins (name and position only)', async () => {
            const d = await createOk({ name: unique('Staffed') });
            await M.assign(a, f.actors.admin.userId, { departmentId: d.id, companyMemberId: memberCompanyMemberId, organizationalPosition: 'MEMBER' });
            const team = await Team.create({ companyId: f.companyA._id, name: unique('Staffed team'), memberIds: [new Types.ObjectId()], projectIds: [], createdBy: new Types.ObjectId(f.actors.admin.userId) } as any);
            await C.linkTeam(a, String(team._id), d.id);
            const members = await f.as('admin', 'get', `/departments/${d.id}/members`);
            expect(members.body.data.items).toHaveLength(1);
            expect(Object.keys(members.body.data.items[0]).sort()).toEqual(['companyMemberId', 'isPrimary', 'membershipId', 'name', 'organizationalPosition', 'startDate']);
            expect(JSON.stringify(members.body)).not.toMatch(/@/);
            const teams = await f.as('admin', 'get', `/departments/${d.id}/teams`);
            expect(teams.body.data.items[0]).toMatchObject({ name: team.name, memberCount: 1 });
            await DepartmentMembership.updateMany({ departmentId: new Types.ObjectId(d.id) }, { $set: { status: 'ENDED', endDate: new Date() } });
            await Team.updateOne({ _id: team._id }, { $set: { isArchived: true } });
        });
    });

    // ── Authorization and rollout ────────────────────────────────────────────

    describe('authorization', () => {
        it('refuses every management operation to employees, team leads, managers and clients', async () => {
            const d = await createOk({ name: unique('Guarded') });
            for (const actor of ['member', 'teamLead', 'workspaceManager', 'roleManager', 'client'] as const) {
                const calls = [
                    f.as(actor, 'post', '/departments', { name: unique('Nope') }),
                    f.as(actor, 'patch', `/departments/${d.id}`, { description: 'x', version: 0 }),
                    f.as(actor, 'patch', `/departments/${d.id}/deactivate`, { version: 0 }),
                    f.as(actor, 'delete', `/departments/${d.id}`, { version: 0 }),
                    f.as(actor, 'post', `/departments/${d.id}/restore`, { version: 0 }),
                    f.as(actor, 'get', `/departments/${d.id}/history`),
                    f.as(actor, 'get', `/departments/${d.id}/dependencies`),
                    f.as(actor, 'get', '/departments/stats'),
                ];
                for (const res of await Promise.all(calls)) {
                    expect(res.status, `${actor} ${res.req?.path}`).toBe(403);
                }
            }
            expect((await current(d.id)).version).toBe(0);
            expect(await history(d.id)).toHaveLength(1);
        });

        it('does not show management actions to non-admins', async () => {
            const list = await f.as('teamLead', 'get', '/departments');
            for (const item of list.body.data.items) expect(item.actions).toBeUndefined();
            const access = await f.as('teamLead', 'get', '/departments/access');
            expect(access.body.data.capabilities).toMatchObject({ DEPARTMENT_CREATE: false, DEPARTMENT_ARCHIVE: false, DEPARTMENT_RESTORE: false });
        });

        it('answers 404 while the foundation is off for the company (pilot targeting)', async () => {
            rollout.setOrganizationFoundationForTests('pilot', [b]);
            const res = await create({ name: unique('Off') });
            expect(res.status).toBe(404);
            expect(res.body.code).toBe('ORGANIZATION_FOUNDATION_DISABLED');
            rollout.setOrganizationFoundationForTests('off');
            expect((await asB('post', '/departments', { name: unique('Off B') })).status).toBe(404);
            rollout.setOrganizationFoundationForTests('on');
            expect((await asB('post', '/departments', { name: unique('On B') })).status).toBe(201);
        });

        it('never acts on another company’s department, whatever the client sends', async () => {
            rollout.setOrganizationFoundationForTests('pilot', [a, b]);
            const mine = await createOk({ name: unique('Mine') });
            for (const res of await Promise.all([
                asB('patch', `/departments/${mine.id}`, { description: 'x', version: 0 }),
                asB('delete', `/departments/${mine.id}`, { version: 0 }),
                asB('get', `/departments/${mine.id}/dependencies`),
            ])) expect(res.status).toBe(404);
            expect((await current(mine.id)).version).toBe(0);
        });

        it('refuses a stale admin session: the token still says COMPANY_ADMIN, the account was demoted', async () => {
            rollout.setOrganizationFoundationForTests('pilot', [a, b]);
            expect((await asB('get', '/departments/stats')).status).toBe(200);
            const { User, Role } = f.models as any;
            const original: any = await User.findById(f.actors.otherAdmin.userId).select('role').lean();
            const plain: any = await Role.findOne({ name: 'User' }).lean();
            await User.updateOne({ _id: original._id }, { $set: { role: plain._id } });
            try {
                const res = await asB('post', '/departments', { name: unique('Stale') });
                expect([401, 403]).toContain(res.status);
                expect(await Department.countDocuments({ companyId: f.companyB._id, normalizedName: `stale ${seq}` })).toBe(0);
            } finally {
                await User.updateOne({ _id: original._id }, { $set: { role: original.role } });
            }
        });
    });

    // ── Legacy compatibility ─────────────────────────────────────────────────

    describe('shared contract', () => {
        it('management responses keep their shapes (ORG_MANAGEMENT_FIXTURE writes them for the web and mobile tests)', async () => {
            const parent = await createOk({ name: unique('Contract parent'), color: '#2563EB', icon: 'code' });
            const created = await create({ name: unique('Contract child'), parentDepartmentId: parent.id, description: 'Synthetic' });
            const child = created.body.data.department;
            const updated = await f.as('admin', 'patch', `/departments/${child.id}`, { description: 'Synthetic, edited', version: child.version, reason: 'Contract check' });
            const conflict = await f.as('admin', 'patch', `/departments/${child.id}`, { description: 'Stale', version: child.version });
            const duplicate = await create({ name: child.name, parentDepartmentId: parent.id });
            const cascadeNeeded = await f.as('admin', 'patch', `/departments/${parent.id}/deactivate`, { version: parent.version });
            await M.assign(a, f.actors.admin.userId, { departmentId: child.id, companyMemberId: memberCompanyMemberId, organizationalPosition: 'MEMBER' });
            const dependencies = await f.as('admin', 'get', `/departments/${child.id}/dependencies`);
            const archiveBlocked = await f.as('admin', 'delete', `/departments/${child.id}`, { version: updated.body.data.department.version });
            const forbidden = await f.as('member', 'post', '/departments', { name: unique('Not allowed') });
            const fixture = {
                created: created.body.data,
                updated: updated.body.data,
                conflict: { status: conflict.status, body: conflict.body },
                duplicate: { status: duplicate.status, body: duplicate.body },
                cascadeNeeded: { status: cascadeNeeded.status, body: cascadeNeeded.body },
                archiveBlocked: { status: archiveBlocked.status, body: archiveBlocked.body },
                forbidden: { status: forbidden.status, body: forbidden.body },
                dependencies: dependencies.body.data,
                history: (await f.as('admin', 'get', `/departments/${child.id}/history`)).body.data,
                stats: (await f.as('admin', 'get', '/departments/stats')).body.data,
                members: (await f.as('admin', 'get', `/departments/${child.id}/members`)).body.data,
                teams: (await f.as('admin', 'get', `/departments/${child.id}/teams`)).body.data,
                adminList: (await f.as('admin', 'get', `/departments?parentId=${parent.id}&includeCounts=true`)).body.data,
                memberList: (await f.as('member', 'get', '/departments')).body.data,
                adminAccess: (await f.as('admin', 'get', '/departments/access')).body.data,
                codeSuggestion: (await f.as('admin', 'get', '/departments/code-suggestion?name=Customer%20Success')).body.data,
            };
            expect(created.status).toBe(201);
            expect(Object.keys(fixture.created).sort()).toEqual(['actions', 'affectedIds', 'department']);
            expect(Object.keys(fixture.created.actions).sort()).toEqual(['canActivate', 'canAddSubdepartment', 'canArchive', 'canDeactivate', 'canEdit', 'canManageLeadership', 'canRestore', 'canViewHistory']);
            expect(fixture.conflict).toMatchObject({ status: 409, body: { code: 'VERSION_CONFLICT' } });
            expect(fixture.duplicate).toMatchObject({ status: 409, body: { code: 'NAME_TAKEN' } });
            expect(fixture.cascadeNeeded).toMatchObject({ status: 409, body: { code: 'ACTIVE_SUBDEPARTMENTS' } });
            expect(fixture.archiveBlocked).toMatchObject({ status: 409, body: { code: 'DEPENDENCIES' } });
            expect(fixture.forbidden.status).toBe(403);
            expect(Object.keys(fixture.dependencies).sort()).toEqual(['activate', 'archive', 'deactivate', 'department', 'leadership', 'memberships', 'restore', 'subdepartments', 'teams']);
            expect(Object.keys(fixture.history).sort()).toEqual(['items', 'pagination']);
            expect(Object.keys(fixture.history.items[0]).sort()).toEqual(['action', 'actor', 'changes', 'createdAt', 'departmentId', 'id', 'leadership', 'reason', 'version']);
            expect(Object.keys(fixture.stats).sort()).toEqual(['active', 'activeAssistantHeads', 'activeHeads', 'archived', 'inactive', 'subdepartments', 'total', 'withHead', 'withoutHead']);
            expect(fixture.memberList.items.every((d: any) => d.actions === undefined)).toBe(true);
            expect(fixture.adminList.items.every((d: any) => d.actions && typeof d.actions.canEdit === 'boolean')).toBe(true);
            if (process.env.ORG_MANAGEMENT_FIXTURE) {
                const { writeFileSync } = await import('node:fs');
                for (const target of process.env.ORG_MANAGEMENT_FIXTURE.split(';').filter(Boolean)) writeFileSync(target, JSON.stringify(fixture, null, 2));
            }
            await DepartmentMembership.updateMany({ departmentId: new Types.ObjectId(child.id) }, { $set: { status: 'ENDED', endDate: new Date() } });
        });
    });

    describe('legacy compatibility', () => {
        it('never touches legacy Team.departmentId (a Designation)', async () => {
            const designation = new Types.ObjectId();
            const team = await Team.create({ companyId: f.companyA._id, name: unique('Legacy team'), departmentId: designation, departmentName: 'Old', memberIds: [], projectIds: [], createdBy: new Types.ObjectId(f.actors.admin.userId) } as any);
            const d = await createOk({ name: unique('New world') });
            await f.as('admin', 'patch', `/departments/${d.id}`, { name: unique('Renamed world'), version: 0 });
            await f.as('admin', 'delete', `/departments/${d.id}`, { version: 1 });
            const after: any = await Team.findById(team._id).lean();
            expect(String(after.departmentId)).toBe(String(designation));
            expect(after.departmentName).toBe('Old');
            expect(after.organizationDepartmentId ?? null).toBeNull();
        });
    });
});
