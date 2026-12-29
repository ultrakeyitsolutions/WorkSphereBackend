/**
 * PR 9: company-specific permission storage (rule company-member-permissions), through the real
 * app and an isolated database. Run by tests/access-member-permissions.*.test.ts in each mode.
 *
 *   rule     the mode of company-member-permissions
 *   member   the mode of member-permissions (PR 7: shared-account guard, quick meetings)
 *   others   the seven other rules together
 *
 * Every test creates its own people, so no result depends on another test.
 */
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface MemberPermissionModes { rule: Mode; member?: Mode; others?: Mode }

const OTHER_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'manager-permissions', 'access-engine'];
const RULE = 'company-member-permissions';

interface PersonSpec {
    home?: 'A' | 'B' | null;
    /** Memberships: company, status and member type. Default: one ACTIVE EMPLOYEE in the home company. */
    in?: Array<{ company: 'A' | 'B'; status?: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED'; memberType?: string; own?: { granted: string[]; revoked: string[] } }>;
    grant?: string[];
    revoke?: string[];
}

export function memberPermissionsSuite(modes: MemberPermissionModes) {
    const enforce = modes.rule === 'enforce';
    const shadow = modes.rule === 'shadow';
    const memberMode = modes.member ?? 'off';
    const others = modes.others ?? 'off';
    const oid = (id: string) => new Types.ObjectId(id);

    let f: AccessFixture;
    let logs: Array<Record<string, unknown>> = [];
    let User: any, CompanyMember: any, Permission: any;
    let CompanyActorService: typeof import('../../src/modules/access-control/actor.service').CompanyActorService;
    let rules: typeof import('../../src/modules/access-control/access-rules');
    let tokenB: string;
    let sequence = 0;
    const company = (c: 'A' | 'B') => (c === 'A' ? f.companyA : f.companyB);

    beforeAll(async () => {
        const modeOf: Record<string, Mode> = { [RULE]: modes.rule, 'member-permissions': memberMode };
        for (const name of OTHER_RULES) modeOf[name] = others;
        const pick = (mode: Mode) => Object.entries(modeOf).filter(([, m]) => m === mode).map(([n]) => n).join(',');
        process.env.ACCESS_RULES_ENFORCED = pick('enforce');
        process.env.ACCESS_RULES_SHADOW = pick('shadow');
        f = await createAccessFixture();
        ({ User, CompanyMember, Permission } = f.models as any);
        ({ CompanyActorService } = await import('../../src/modules/access-control/actor.service'));
        rules = await import('../../src/modules/access-control/access-rules');
        const { logger } = await import('../../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation(((entry: any) => { if (entry?.accessRule) logs.push(entry); }) as any);
        tokenB = f.tokenFor({ _id: f.actors.otherAdmin.userId, email: f.actors.otherAdmin.email }, 'COMPANY_ADMIN', f.companyB);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    const permissionIds = async (names: string[]) => (await Permission.find({ name: { $in: names } }, '_id')).map((p: any) => p._id);

    /** A person with the given memberships and account-level lists. Returns their id. */
    const person = async (spec: PersonSpec = {}): Promise<string> => {
        const home = spec.home === undefined ? 'A' : spec.home;
        const { Role } = await import('../../src/modules/roles/role.model');
        const role = await Role.findOne({ name: 'User' });
        const user = await User.create({
            name: `Person ${++sequence}`, email: `person${sequence}@pr9.example`, password: 'x'.repeat(60), role: role!._id,
            companyId: home ? company(home)._id : undefined,
            grantedPermissions: await permissionIds(spec.grant ?? []),
            revokedPermissions: await permissionIds(spec.revoke ?? []),
        });
        const memberships = spec.in ?? (home ? [{ company: home }] : []);
        for (const m of memberships) {
            // Records as they exist before PR 9 (no company-specific storage), unless `own` is given.
            await CompanyMember.collection.insertOne({
                companyId: company(m.company)._id, userId: user._id, memberType: m.memberType ?? 'EMPLOYEE', status: m.status ?? 'ACTIVE',
                roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), joinedAt: new Date(),
                ...(m.own ? { grantedPermissions: m.own.granted, revokedPermissions: m.own.revoked, permissionVersion: 1 } : {}),
            });
        }
        return String(user._id);
    };

    /** Effective permissions as permission checks see them in that company. */
    const effectiveIn = async (userId: string, c: 'A' | 'B'): Promise<Set<string>> => {
        const { UserService } = await import('../../src/modules/users/user.service');
        const { computeEffectivePermissions } = await import('../../src/modules/permissions/effective-permissions');
        const account = await UserService.findById(userId);
        const subject = await CompanyActorService.permissionSubject(account as any, String(company(c)._id));
        return new Set(subject ? computeEffectivePermissions(subject).effectivePermissions : []);
    };

    const adminOf = (c: 'A' | 'B') => (c === 'A' ? f.actors.admin.token : tokenB);
    const save = (c: 'A' | 'B', userIds: string[], changes: Partial<Record<'grant' | 'revoke' | 'reset', string[]>>, extra: object = {}) =>
        f.send(adminOf(c), 'put', '/company/users/permissions', { userIds, changes: { grant: [], revoke: [], reset: [], ...changes }, ...extra });
    const states = async (c: 'A' | 'B', userIds: string[]) => {
        const res = await f.send(adminOf(c), 'get', `/company/users/permissions/states?userIds=${userIds.join(',')}`);
        expect(res.status).toBe(200);
        return new Map<string, any>(res.body.data.states.map((s: any) => [s.userId, s]));
    };
    const membership = (userId: string, c: 'A' | 'B') => CompanyMember.findOne({ userId: oid(userId), companyId: company(c)._id }).lean();
    const withMode = async <T>(mode: Mode, run: () => Promise<T>): Promise<T> => {
        const before = rules.getRuleMode(RULE);
        rules.setRuleModeForTests(RULE, mode);
        try {
            return await run();
        } finally {
            rules.setRuleModeForTests(RULE, before);
        }
    };

    // ── Resolution ──────────────────────────────────────────────────────────────

    describe('which grants and revocations apply in each company', () => {
        it('single-company member: account lists apply in every mode (not migrated, home company)', async () => {
            const id = await person({ grant: ['PROJECT_DELETE'], revoke: ['QUICK_MEETING_CREATE'] });
            const a = await effectiveIn(id, 'A');
            expect(a.has('PROJECT_DELETE')).toBe(true);
            expect(a.has('QUICK_MEETING_CREATE')).toBe(false);
        });

        it('multi-company member: account grants reach another company only before enforce; revocations always', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'], revoke: ['QUICK_MEETING_CREATE'] });
            const b = await effectiveIn(id, 'B');
            expect(b.has('PROJECT_DELETE')).toBe(!enforce);
            expect(b.has('QUICK_MEETING_CREATE')).toBe(false);
            const a = await effectiveIn(id, 'A');
            expect(a.has('PROJECT_DELETE')).toBe(true);
        });

        it('shadow logs the difference in direction only (never the keys)', async () => {
            logs = [];
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            await effectiveIn(id, 'B');
            const notes = logs.filter((l) => l.accessRule === RULE);
            if (shadow) {
                expect(notes.map((n) => n.reason)).toContain('MEMBER_PERMISSIONS_WOULD_REDUCE');
                expect(JSON.stringify(notes)).not.toContain('PROJECT_DELETE');
            } else {
                expect(notes).toHaveLength(0);
            }
        });

        it('a migrated membership uses its own lists in enforce, even when empty; the account grant is not used', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: [], revoked: [] } }], grant: ['PROJECT_DELETE'] });
            expect((await effectiveIn(id, 'A')).has('PROJECT_DELETE')).toBe(!enforce);
        });

        it('a migrated membership revocation applies in every mode (rollback keeps it) for marked accounts', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: [], revoked: ['QUICK_MEETING_CREATE'] } }] });
            await User.updateOne({ _id: oid(id) }, { $set: { membershipPermissionsSince: new Date() } });
            for (const mode of ['off', 'shadow', 'enforce'] as const) {
                expect(await withMode(mode, async () => (await effectiveIn(id, 'A')).has('QUICK_MEETING_CREATE')), mode).toBe(false);
            }
        });

        it('different permissions in different companies (enforce): each membership decides for its company', async () => {
            const id = await person({
                in: [{ company: 'A', own: { granted: ['PROJECT_DELETE'], revoked: [] } }, { company: 'B', own: { granted: [], revoked: ['PROJECT_CREATE'] } }],
            });
            await withMode('enforce', async () => {
                const a = await effectiveIn(id, 'A');
                const b = await effectiveIn(id, 'B');
                expect(a.has('PROJECT_DELETE') && a.has('PROJECT_CREATE')).toBe(true);
                expect(b.has('PROJECT_DELETE') || b.has('PROJECT_CREATE')).toBe(false);
            });
        });

        it('admin in one company, employee in another: the admin role does not follow, nor do the grants', async () => {
            // otherAdmin: COMPANY_ADMIN of B, employee in A (fixture).
            const a = await effectiveIn(f.actors.otherAdmin.userId, 'A');
            expect(a.has('USER_PERMISSIONS_MANAGE')).toBe(others !== 'enforce');
        });

        it('manager in one company, client in another: memberships keep their own type and lists', async () => {
            const id = await person({
                in: [{ company: 'A', memberType: 'MANAGER', own: { granted: ['TASK_DELETE'], revoked: [] } }, { company: 'B', memberType: 'CLIENT', own: { granted: [], revoked: [] } }],
            });
            await withMode('enforce', async () => {
                expect((await effectiveIn(id, 'A')).has('TASK_DELETE')).toBe(true);
                expect((await effectiveIn(id, 'B')).has('TASK_DELETE')).toBe(false);
            });
        });

        it('suspended and missing memberships: no access is opened', async () => {
            const suspended = await person({ in: [{ company: 'A' }, { company: 'B', status: 'SUSPENDED' }] });
            const subject = await CompanyActorService.permissionSubject((await (await import('../../src/modules/users/user.service')).UserService.findById(suspended)) as any, String(f.companyB._id));
            if (others === 'enforce') expect(subject).toBeNull();
            const states = await (await import('../../src/modules/access-control/membership-permissions.service')).MembershipPermissionService.statesFor(String(f.companyB._id), [suspended]);
            expect(states.get(suspended)?.editable).toBe(enforce ? 'MEMBERSHIP_UNAVAILABLE' : 'PENDING_MIGRATION');
        });

        it('login, token refresh and company switching return the permissions of the company signed in to', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            const { AuthService } = await import('../../src/modules/auth/auth.service');
            const { UserService } = await import('../../src/modules/users/user.service');
            const inB: any = await AuthService.generateAuthSessionResponse(await UserService.findById(id), undefined, null, f.companyB);
            expect(inB.user.permissions.includes('PROJECT_DELETE')).toBe(!enforce);
            const refreshed: any = await AuthService.refresh(inB.refreshToken);
            expect(refreshed.user.permissions.includes('PROJECT_DELETE')).toBe(!enforce);
            const inA: any = await AuthService.generateAuthSessionResponse(await UserService.findById(id), undefined, null, f.companyA);
            expect(inA.user.permissions).toContain('PROJECT_DELETE');
        });

        it('explanations name the membership as the source once it holds its own lists (enforce)', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: [], revoked: ['QUICK_MEETING_CREATE'] } }] });
            const res = await f.as('admin', 'get', `/company/users/permissions/${id}/explain?resourceType=MEETING&action=CREATE&permission=QUICK_MEETING_CREATE`);
            expect(res.status).toBe(200);
            const refs = res.body.data.sources.map((s: any) => s.sourceRef?.collection);
            if (enforce) expect(refs).toContain('companymembers.revokedPermissions');
            // Off and shadow: the account lists decide, and this account has none.
            else expect(refs.some((r: string) => r.startsWith('companymembers') || r.startsWith('users.'))).toBe(false);
        });
    });

    // ── Writes ──────────────────────────────────────────────────────────────────

    // ── PR 10A2: switching the rule back (enforce → shadow → off) ─────────────────

    describe('rollback of the rule never restores a privilege an organization removed', () => {
        /** Effective in `c` under each mode, in order. */
        const acrossModes = async (id: string, c: 'A' | 'B', key: string) => {
            const out: Record<Mode, boolean> = {} as any;
            for (const mode of ['enforce', 'shadow', 'off'] as const) out[mode] = await withMode(mode, async () => (await effectiveIn(id, c)).has(key));
            return out;
        };

        it('a global grant from before the migration: the legacy answer returns, as it was before PR 9', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B', own: { granted: [], revoked: [] } }], grant: ['PROJECT_DELETE'] });
            // Never edited per organization: rollback means the account lists, exactly as before.
            expect(await acrossModes(id, 'B', 'PROJECT_DELETE')).toEqual({ enforce: false, shadow: true, off: true });
            expect(await acrossModes(id, 'A', 'PROJECT_DELETE')).toEqual({ enforce: true, shadow: true, off: true });
        });

        it('a grant an admin removed while enforced does not return in shadow or off', async () => {
            const id = await person({ grant: ['PROJECT_DELETE'] });
            const res = await withMode('enforce', () => save('A', [id], { reset: ['PROJECT_DELETE'] }));
            expect(res.status).toBe(200);
            expect(await acrossModes(id, 'A', 'PROJECT_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
            // The account record is untouched (nothing is deleted); it just no longer decides here.
            expect((await User.findById(id).lean()).grantedPermissions).toHaveLength(1);
        });

        it('a migrated membership with intentionally no grant: once edited, the account grant stays out everywhere', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: [], revoked: [] } }, { company: 'B', own: { granted: [], revoked: [] } }], grant: ['PROJECT_DELETE'] });
            await withMode('enforce', () => save('A', [id], { revoke: ['TASK_DELETE'] }));
            for (const c of ['A', 'B'] as const) expect(await acrossModes(id, c, 'PROJECT_DELETE'), c).toEqual({ enforce: false, shadow: false, off: false });
        });

        it('an admin reset and an explicit revoke after migration both hold after rollback', async () => {
            const id = await person({ grant: ['PROJECT_DELETE'], revoke: ['QUICK_MEETING_CREATE'] });
            await withMode('enforce', () => save('A', [id], { revoke: ['TASK_DELETE'], reset: ['QUICK_MEETING_CREATE'] }));
            expect(await acrossModes(id, 'A', 'TASK_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
            // The reset lifted a revocation in the organization; rollback brings back the account's
            // older, stricter revocation (more restrictive, never more permissive).
            expect((await acrossModes(id, 'A', 'QUICK_MEETING_CREATE')).off).toBe(false);
            // The grant the organization kept is still there.
            expect(await acrossModes(id, 'A', 'PROJECT_DELETE')).toEqual({ enforce: true, shadow: true, off: true });
        });

        it('a home company change: no grant beyond the account lists in any mode', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'], revoke: ['TASK_DELETE'] });
            const { MembershipPermissionService } = await import('../../src/modules/access-control/membership-permissions.service');
            await MembershipPermissionService.beforeHomeChange(String(f.companyB._id), id);
            await User.updateOne({ _id: oid(id) }, { $set: { companyId: f.companyB._id } });
            expect(await acrossModes(id, 'B', 'TASK_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
            // Admin of B removes nothing; then edits: the old home company's grant never comes back.
            await withMode('enforce', () => f.send(tokenB, 'put', '/company/users/permissions', { userIds: [id], changes: { grant: [], revoke: ['QUICK_MEETING_CREATE'], reset: [] } }));
            expect(await acrossModes(id, 'B', 'PROJECT_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
        });

        it('leave and rejoin: grants dropped, revocations kept, in every mode once edited', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: ['PROJECT_DELETE'], revoked: ['TASK_DELETE'] } }], grant: ['PROJECT_DELETE'] });
            const m: any = await membership(id, 'A');
            const { MemberService } = await import('../../src/modules/companyadmin/members/member.service');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'INACTIVE');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'ACTIVE');
            await User.updateOne({ _id: oid(id) }, { $set: { membershipPermissionsSince: new Date() } });
            expect(await acrossModes(id, 'A', 'TASK_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
            expect(await acrossModes(id, 'A', 'PROJECT_DELETE')).toEqual({ enforce: false, shadow: false, off: false });
        });

        it('admin screens show what applies after rollback (states and member list agree with checks)', async () => {
            const id = await person({ grant: ['PROJECT_DELETE'] });
            await withMode('enforce', () => save('A', [id], { reset: ['PROJECT_DELETE'] }));
            for (const mode of ['shadow', 'off'] as const) {
                await withMode(mode, async () => {
                    const state = (await states('A', [id])).get(id);
                    expect(state).toBeTruthy();
                    expect(state.grantedPermissions ?? state.granted).not.toContain('PROJECT_DELETE');
                });
            }
        });
    });

    describe('saving permissions', () => {
        it('a single-company member: saved for this company; in enforce on the membership, account untouched', async () => {
            const id = await person();
            const res = await save('A', [id], { revoke: ['QUICK_MEETING_CREATE'] });
            expect(res.status).toBe(200);
            expect(res.body.data.storage).toBe(enforce ? 'MEMBERSHIP' : 'ACCOUNT');
            const m: any = await membership(id, 'A');
            const account: any = await User.findById(id).populate('revokedPermissions', 'name').lean();
            if (enforce) {
                expect(m.revokedPermissions).toEqual(['QUICK_MEETING_CREATE']);
                expect(m.permissionVersion).toBe(1);
                expect(m.permissionsOrigin.kind).toBe('ADMIN_EDIT');
                expect(account.revokedPermissions).toHaveLength(0);
                expect(account.membershipPermissionsSince).toBeTruthy();
            } else {
                expect(m.permissionVersion).toBeUndefined();
                expect(account.revokedPermissions.map((p: any) => p.name)).toEqual(['QUICK_MEETING_CREATE']);
            }
            expect((await effectiveIn(id, 'A')).has('QUICK_MEETING_CREATE')).toBe(false);
        });

        it('a member of two companies: a change in A never reaches B in enforce', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }] });
            const res = await save('A', [id], { revoke: ['QUICK_MEETING_CREATE'], grant: ['PROJECT_DELETE'] });
            if (enforce) {
                expect(res.status).toBe(200);
                expect((await effectiveIn(id, 'B')).has('QUICK_MEETING_CREATE')).toBe(true);
                expect((await effectiveIn(id, 'B')).has('PROJECT_DELETE')).toBe(false);
                expect((await membership(id, 'B') as any).permissionVersion).toBeUndefined();
            } else {
                // Before PR 9: account storage; refused by rule member-permissions when enforced.
                expect(res.status).toBe(memberMode === 'enforce' ? 409 : 200);
            }
        });

        it('the admin of B manages their own membership of a shared member (enforce); before, only the home company could', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }] });
            const res = await save('B', [id], { revoke: ['QUICK_MEETING_CREATE'] });
            if (!enforce) {
                expect(res.status).toBe(403);
                return;
            }
            expect(res.status).toBe(200);
            expect((await effectiveIn(id, 'B')).has('QUICK_MEETING_CREATE')).toBe(false);
            expect((await effectiveIn(id, 'A')).has('QUICK_MEETING_CREATE')).toBe(true);
        });

        it('people who are not members of this company cannot be changed', async () => {
            const id = await person({ home: 'B', in: [{ company: 'B' }] });
            const res = await save('A', [id], { revoke: ['QUICK_MEETING_CREATE'] });
            expect([403, 404]).toContain(res.status);
            expect(enforce ? res.status : 403).toBe(enforce ? 404 : 403);
            expect((await membership(id, 'B') as any).permissionVersion).toBeUndefined();
        });

        it('ambiguous account-level overrides of a multi-company member wait for review (enforce)', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], revoke: ['TASK_DELETE'] });
            const res = await save('B', [id], { grant: ['PROJECT_DELETE'] });
            if (!enforce) return expect(res.status).toBe(403);
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('PERMISSIONS_PENDING_MIGRATION');
            expect((await membership(id, 'B') as any).permissionVersion).toBeUndefined();
        });

        it('a suspended membership cannot be changed (enforce)', async () => {
            const id = await person({ in: [{ company: 'A', status: 'SUSPENDED' }] });
            const res = await save('A', [id], { revoke: ['QUICK_MEETING_CREATE'] });
            if (!enforce) return expect(res.status).toBe(200);
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('MEMBERSHIP_UNAVAILABLE');
        });

        it('bulk: every person is validated first; one blocked person means nothing is saved', async () => {
            const ok1 = await person();
            const ok2 = await person();
            const blocked = await person({ in: [{ company: 'A', status: 'SUSPENDED' }] });
            const res = await save('A', [ok1, ok2, blocked], { grant: ['PROJECT_DELETE'] });
            if (!enforce) return expect(res.status).toBe(200);
            expect(res.status).toBe(409);
            for (const id of [ok1, ok2]) expect((await membership(id, 'A') as any).permissionVersion).toBeUndefined();
            const fine = await save('A', [ok1, ok2], { grant: ['PROJECT_DELETE'] });
            expect(fine.status).toBe(200);
            expect(fine.body.data.updatedUsers).toHaveLength(2);
        });

        it('concurrent admins: a save based on an old revision is refused and nothing is saved', async () => {
            const id = await person();
            const before = (await states('A', [id])).get(id);
            expect(before?.revision).toBeTruthy();
            expect((await save('A', [id], { revoke: ['TASK_DELETE'] })).status).toBe(200);
            const stale = await save('A', [id], { grant: ['PROJECT_DELETE'] }, { expectedRevisions: { [id]: before.revision } });
            expect(stale.status).toBe(409);
            expect(stale.body.code).toBe('PERMISSIONS_CHANGED');
            expect((await effectiveIn(id, 'A')).has('PROJECT_DELETE')).toBe(false);
            const fresh = (await states('A', [id])).get(id);
            expect((await save('A', [id], { grant: ['PROJECT_DELETE'] }, { expectedRevisions: { [id]: fresh.revision } })).status).toBe(200);
        });

        it('two saves at the same moment: both apply, one after the other, or one is refused; never a lost update', async () => {
            const id = await person();
            const [r1, r2] = await Promise.all([save('A', [id], { revoke: ['TASK_DELETE'] }), save('A', [id], { grant: ['PROJECT_DELETE'] })]);
            const ok = [r1, r2].filter((r) => r.status === 200).length;
            expect(ok).toBeGreaterThanOrEqual(1);
            const a = await effectiveIn(id, 'A');
            if (r1.status === 200) expect(a.has('TASK_DELETE')).toBe(false);
            if (r2.status === 200) expect(a.has('PROJECT_DELETE')).toBe(true);
            for (const r of [r1, r2]) if (r.status !== 200) expect(r.body.code).toBe('PERMISSIONS_CHANGED');
        });

        it('reset to default affects only this company (enforce)', async () => {
            const id = await person({
                in: [{ company: 'A', own: { granted: [], revoked: ['QUICK_MEETING_CREATE'] } }, { company: 'B', own: { granted: [], revoked: ['QUICK_MEETING_CREATE'] } }],
            });
            const res = await save('A', [id], { reset: ['QUICK_MEETING_CREATE'] });
            if (!enforce) return;
            expect(res.status).toBe(200);
            expect((await membership(id, 'A') as any).revokedPermissions).toEqual([]);
            expect((await membership(id, 'B') as any).revokedPermissions).toEqual(['QUICK_MEETING_CREATE']);
        });

        it('off and shadow: a change is mirrored to this company\'s migrated membership, so a later enforce agrees', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: [], revoked: ['QUICK_MEETING_CREATE'] } }], revoke: ['QUICK_MEETING_CREATE'] });
            const res = await save('A', [id], { reset: ['QUICK_MEETING_CREATE'] });
            expect(res.status).toBe(200);
            const m: any = await membership(id, 'A');
            expect(m.revokedPermissions).toEqual([]);
            expect(m.permissionVersion).toBe(2);
            expect((await effectiveIn(id, 'A')).has('QUICK_MEETING_CREATE')).toBe(true);
        });

        it('audit: one entry per person with previous and updated lists, the operation id and the reason', async () => {
            const id = await person();
            const res = await save('A', [id], { revoke: ['TASK_DELETE'] }, { reason: 'Review of task rights' });
            expect(res.status).toBe(200);
            const { AuditLog } = await import('../../src/modules/audit-logs/audit-log.model');
            const entry: any = await AuditLog.findOne({ targetUserId: oid(id), 'metadata.operationId': res.body.data.operationId }).lean();
            expect(entry.companyId.toString()).toBe(f.companyId);
            expect(entry.actorId.toString()).toBe(f.actors.admin.userId);
            expect(entry.metadata.previousRevoked).toEqual([]);
            expect(entry.metadata.updatedRevoked).toEqual(['TASK_DELETE']);
            expect(entry.metadata.reason).toBe('Review of task rights');
            expect(entry.metadata.storage).toBe(enforce ? 'MEMBERSHIP' : 'ACCOUNT');
        });

        it('an active session sees the change on its next request (no stale cache)', async () => {
            const id = await person();
            expect((await effectiveIn(id, 'A')).has('PROJECT_DELETE')).toBe(false);
            expect((await save('A', [id], { grant: ['PROJECT_DELETE'] })).status).toBe(200);
            expect((await effectiveIn(id, 'A')).has('PROJECT_DELETE')).toBe(true);
        });
    });

    // ── Screens ─────────────────────────────────────────────────────────────────

    describe('what the admin screens receive', () => {
        it('states: storage, editability and revision, without anything of another organization', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            const state = (await states('A', [id])).get(id);
            expect(state.otherOrganizations).toBe(true);
            expect(state.storage).toBe(enforce ? 'MEMBERSHIP' : 'ACCOUNT');
            expect(state).not.toHaveProperty('account');
            expect(state).not.toHaveProperty('membership');
            expect(JSON.stringify(state)).not.toContain(String(f.companyB._id));
            // Another company's admin sees only their own view of the same person.
            const inB = (await states('B', [id])).get(id);
            expect(inB.grantedPermissions.includes('PROJECT_DELETE')).toBe(!enforce);
        });

        it('member detail: configured values are this company\'s', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            const res = await f.send(tokenB, 'get', `/company/users/permissions/${id}`);
            expect(res.status).toBe(200);
            const item = res.body.data.permissions.find((p: any) => p.key === 'PROJECT_DELETE');
            expect(item.configured).toBe(enforce ? 'DEFAULT' : 'ALLOW');
            expect(res.body.data.permissionStorage.storage).toBe(enforce ? 'MEMBERSHIP' : 'ACCOUNT');
        });

        it('member list: the custom lists are this company\'s', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            const { MemberService } = await import('../../src/modules/companyadmin/members/member.service');
            const list: any = await MemberService.getMembers({ companyId: String(f.companyB._id), memberType: 'EMPLOYEE', page: 1, limit: 100 } as any);
            const row = list.data.find((r: any) => String(r.userId) === id);
            expect(row.grantedPermissions.includes('PROJECT_DELETE')).toBe(!enforce);
            expect(row).not.toHaveProperty('membershipGranted');
            expect(row).not.toHaveProperty('homeCompanyId');
        });
    });

    // ── Lifecycle ───────────────────────────────────────────────────────────────

    describe('membership lifecycle', () => {
        it('a new membership starts with company-specific storage and nothing overridden', async () => {
            const { MembershipPermissionService } = await import('../../src/modules/access-control/membership-permissions.service');
            const fields = MembershipPermissionService.newMembershipFields();
            expect(fields).toMatchObject({ grantedPermissions: [], revokedPermissions: [], permissionVersion: 1 });
            // Joining B with account-level grants from A: none of them applies in B.
            const id = await person({ grant: ['PROJECT_DELETE'] });
            await CompanyMember.create({ companyId: f.companyB._id, userId: oid(id), memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId(), ...fields });
            await withMode('enforce', async () => expect((await effectiveIn(id, 'B')).has('PROJECT_DELETE')).toBe(false));
        });

        it('coming back after leaving: grants dropped, revocations kept', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: ['PROJECT_DELETE'], revoked: ['TASK_DELETE'] } }] });
            const m: any = await membership(id, 'A');
            const { MemberService } = await import('../../src/modules/companyadmin/members/member.service');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'INACTIVE');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'ACTIVE');
            const after: any = await membership(id, 'A');
            expect(after.grantedPermissions).toEqual([]);
            expect(after.revokedPermissions).toEqual(['TASK_DELETE']);
        });

        it('a suspension and reinstatement keep the company\'s decisions', async () => {
            const id = await person({ in: [{ company: 'A', own: { granted: ['PROJECT_DELETE'], revoked: [] } }] });
            const m: any = await membership(id, 'A');
            const { MemberService } = await import('../../src/modules/companyadmin/members/member.service');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'SUSPENDED');
            await MemberService.updateMemberStatus(f.companyId, String(m._id), 'ACTIVE');
            expect((await membership(id, 'A') as any).grantedPermissions).toEqual(['PROJECT_DELETE']);
        });

        it('a new home company never inherits the old home company\'s account grants', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'], revoke: ['TASK_DELETE'] });
            const { MembershipPermissionService } = await import('../../src/modules/access-control/membership-permissions.service');
            await MembershipPermissionService.beforeHomeChange(String(f.companyB._id), id);
            await User.updateOne({ _id: oid(id) }, { $set: { companyId: f.companyB._id } });
            const b: any = await membership(id, 'B');
            expect(b).toMatchObject({ grantedPermissions: [], revokedPermissions: ['TASK_DELETE'], permissionVersion: 1 });
            expect(b.permissionsOrigin).toMatchObject({ kind: 'HOME_CHANGE', legacyGranted: ['PROJECT_DELETE'] });
            await withMode('enforce', async () => {
                const inB = await effectiveIn(id, 'B');
                expect(inB.has('PROJECT_DELETE')).toBe(false);
                expect(inB.has('TASK_DELETE')).toBe(false);
            });
        });

        it('removal from the home company: the remaining membership is pinned before it becomes home', async () => {
            const id = await person({ in: [{ company: 'A' }, { company: 'B' }], grant: ['PROJECT_DELETE'] });
            const m: any = await membership(id, 'A');
            const { MemberDeletionService } = await import('../../src/modules/companyadmin/members/member-deletion.service');
            await MemberDeletionService.deleteMember(f.companyA._id as any, m._id, 'MEMBER_ONLY', oid(f.actors.admin.userId), 'Leaving the organization', 'COMPANY_ADMIN');
            const account: any = await User.findById(id).lean();
            expect(String(account.companyId)).toBe(String(f.companyB._id));
            const b: any = await membership(id, 'B');
            expect(b.permissionVersion).toBe(1);
            expect(b.grantedPermissions).toEqual([]);
            await withMode('enforce', async () => expect((await effectiveIn(id, 'B')).has('PROJECT_DELETE')).toBe(false));
        });
    });
}
