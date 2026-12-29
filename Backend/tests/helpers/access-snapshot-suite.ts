/**
 * PR 11: the unified access snapshot on GET /company/module-access/me, through the real app, the
 * real services and an isolated database. Run by tests/access-snapshot.*.test.ts in each mode.
 *
 *   snapshot  ACCESS_SNAPSHOT_MODE
 *   others    the ten correction rules together
 *
 * Checks: backward compatibility of the existing body, identity and company isolation, every
 * persona, parity with the endpoints that decide (/access/capabilities, /access/features,
 * /manager-access/me), general capabilities never replacing resource checks, subscriptions
 * (trial, grace, expired, past due, missing plan feature), company features and Module Access,
 * permission changes during a session, impersonation, concurrency, failures that never grant.
 * No payment provider is called: subscriptions are written directly, as the billing code would.
 */
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessFixture, createAccessFixture } from './access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './isolated-database';

type Mode = 'off' | 'shadow' | 'enforce';
export interface SnapshotModes { snapshot: Mode; others?: Mode }

export const TEN_RULES = ['company-role', 'admin-endpoints', 'project-write', 'task-write', 'manager-identity', 'member-permissions', 'manager-permissions', 'access-engine', 'company-member-permissions', 'entitlement-resolution'];
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

export function accessSnapshotSuite(modes: SnapshotModes) {
    const others = modes.others ?? 'off';
    const on = modes.snapshot !== 'off';
    let f: AccessFixture;
    let snapshotRollout: typeof import('../../src/modules/access-control/access-snapshot-rollout');
    let AccessSnapshotService: typeof import('../../src/modules/access-control/access-snapshot.service').AccessSnapshotService;
    let FeatureAvailabilityService: typeof import('../../src/modules/entitlements/feature-availability.service').FeatureAvailabilityService;
    let AccessControlService: typeof import('../../src/modules/access-control/access-control.service').AccessControlService;
    let EntitlementService: typeof import('../../src/services/entitlement.service').EntitlementService;
    let FeatureAccessService: typeof import('../../src/modules/companyadmin/settings/feature-access.service').FeatureAccessService;
    let ModuleAccessService: typeof import('../../src/modules/companyadmin/module-access/module-access.service').ModuleAccessService;
    let TeamAccessService: typeof import('../../src/modules/manager/services/team-access.service').TeamAccessService;
    let Company: any, Subscription: any, Plan: any, CompanySettings: any, User: any, Role: any, CompanyMember: any, ManagerPermission: any;
    const snapshotLogs: Array<Record<string, unknown>> = [];
    let sequence = 0;

    beforeAll(async () => {
        process.env.ACCESS_SNAPSHOT_MODE = modes.snapshot;
        process.env.ACCESS_RULES_ENFORCED = others === 'enforce' ? TEN_RULES.join(',') : '';
        process.env.ACCESS_RULES_SHADOW = others === 'shadow' ? TEN_RULES.join(',') : '';
        f = await createAccessFixture();
        snapshotRollout = await import('../../src/modules/access-control/access-snapshot-rollout');
        ({ AccessSnapshotService } = await import('../../src/modules/access-control/access-snapshot.service'));
        ({ FeatureAvailabilityService } = await import('../../src/modules/entitlements/feature-availability.service'));
        ({ AccessControlService } = await import('../../src/modules/access-control/access-control.service'));
        ({ EntitlementService } = await import('../../src/services/entitlement.service'));
        ({ FeatureAccessService } = await import('../../src/modules/companyadmin/settings/feature-access.service'));
        ({ ModuleAccessService } = await import('../../src/modules/companyadmin/module-access/module-access.service'));
        ({ TeamAccessService } = await import('../../src/modules/manager/services/team-access.service'));
        ({ Company } = await import('../../src/modules/super-admin/companies/company.model'));
        ({ Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model'));
        ({ Plan } = await import('../../src/modules/super-admin/plans/plans.model'));
        ({ CompanySettings } = await import('../../src/modules/companyadmin/settings/company-settings.model'));
        ({ User, Role, CompanyMember, ManagerPermission } = f.models as any);
        const { logger } = await import('../../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation(((entry: any) => { if (entry?.accessSnapshot) snapshotLogs.push(entry); }) as any);
        expect(snapshotRollout.accessSnapshotMode()).toBe(modes.snapshot);
    }, DATABASE_START_TIMEOUT_MS);

    afterAll(async () => {
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    const cold = () => {
        EntitlementService.clearAllCache();
        FeatureAccessService.clearAllCache();
        TeamAccessService.clearAllMemoryCache();
    };
    const me = (token: string) => f.send(token, 'get', '/company/module-access/me');
    const snapshotOf = async (token: string) => {
        const res = await me(token);
        expect(res.status).toBe(200);
        return res.body.data.access;
    };
    const tokenOf = (name: keyof AccessFixture['actors']) => f.actors[name].token;

    /** A company of its own with an admin and a member, on `plan`, with `subscription` fields. */
    const newCompany = async (plan: 'STARTER' | 'GROWTH' | 'ENTERPRISE', subscription: Record<string, unknown> | null) => {
        const n = ++sequence;
        const company = await Company.create({ name: `Snapshot ${n}`, slug: `snapshot-${n}`, tenantId: `tenant-snapshot-${n}`, companyEmail: `office@snapshot-${n}.example` });
        const planDoc = await Plan.findOne({ code: plan });
        if (subscription) {
            await Subscription.create({
                companyId: company._id, planId: planDoc!._id, status: 'ACTIVE', startedAt: inDays(-10),
                currentPeriodStart: inDays(-10), currentPeriodEnd: inDays(20), ...subscription,
            } as any);
        }
        const roles = new Map((await Role.find({})).map((r: any) => [r.name, r._id]));
        const admin = await User.create({ name: `Admin ${n}`, email: `admin${n}@snapshot.example`, password: 'x'.repeat(60), role: roles.get('COMPANY_ADMIN'), companyId: company._id } as any);
        const member = await User.create({ name: `Member ${n}`, email: `member${n}@snapshot.example`, password: 'x'.repeat(60), role: roles.get('User'), companyId: company._id } as any);
        await CompanyMember.create({ companyId: company._id, userId: member._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
        await Company.updateOne({ _id: company._id }, { $set: { adminId: admin._id } });
        EntitlementService.invalidateCache(String(company._id));
        return {
            companyId: String(company._id),
            admin: f.tokenFor(admin, 'COMPANY_ADMIN', company),
            member: f.tokenFor(member, 'User', company),
            memberId: String(member._id),
        };
    };

    if (!on) {
        describe(`access snapshot off (other rules ${others})`, () => {
            it('GET /module-access/me answers exactly as before: no `access` object', async () => {
                for (const name of ['admin', 'member', 'workspaceManager', 'client'] as const) {
                    const res = await me(tokenOf(name));
                    expect(res.status).toBe(200);
                    expect(res.body.data.access).toBeUndefined();
                    expect(Object.keys(res.body.data).sort()).toEqual(['denialReasons', 'effectiveModules', 'modulesMetadata', 'restrictions']);
                }
            });

            it('the snapshot can still be built directly (tests, tools), and changes no decision', async () => {
                const snapshot = await AccessSnapshotService.withContext(() =>
                    AccessSnapshotService.build({ userId: f.actors.member.userId, companyId: f.companyId, role: 'User' }));
                expect(snapshot.rollout.mode).toBe('off');
                expect(snapshot.identity.userId).toBe(f.actors.member.userId);
            });
        });
        return;
    }

    describe(`access snapshot ${modes.snapshot} (other rules ${others})`, () => {
        it('keeps every existing field of GET /module-access/me unchanged and adds `access`', async () => {
            for (const name of ['admin', 'member', 'workspaceManager', 'client', 'teamLead'] as const) {
                const withSnapshot = await me(tokenOf(name));
                const previous = snapshotRollout.setAccessSnapshotModeForTests('off');
                const without = await me(tokenOf(name));
                snapshotRollout.setAccessSnapshotModeForTests(previous);
                expect(without.body.data.access).toBeUndefined();
                const { access, ...rest } = withSnapshot.body.data;
                expect(access).toBeDefined();
                expect(rest).toEqual(without.body.data);
                expect(withSnapshot.headers['cache-control']).toContain('no-store');
            }
        });

        it('schema, revisions and validity', async () => {
            const s = await snapshotOf(tokenOf('member'));
            expect(s.schemaVersion).toBe(1);
            expect(s.rollout.mode).toBe(modes.snapshot);
            expect(s.complete).toBe(true);
            expect(typeof s.revision).toBe('string');
            expect(Object.keys(s.revisions).sort()).toEqual(['configuration', 'manager', 'membership', 'permissions', 'subscription']);
            const ttl = Date.parse(s.expiresAt) - Date.parse(s.generatedAt);
            expect(ttl).toBeGreaterThan(0);
            expect(ttl).toBeLessThanOrEqual(60_000);
            // Unchanged state: the same revision.
            expect((await snapshotOf(tokenOf('member'))).revision).toBe(s.revision);
        });

        it('identity is the session person in the session company, and nobody else', async () => {
            const everyone = Object.values(f.actors);
            for (const name of ['admin', 'member', 'workspaceManager', 'client', 'otherAdmin'] as const) {
                const s = await snapshotOf(tokenOf(name));
                expect(s.identity.userId).toBe(f.actors[name].userId);
                expect(s.identity.companyId).toBe(f.companyId);
                const text = JSON.stringify(s);
                for (const other of everyone.filter((a) => a.userId !== f.actors[name].userId)) {
                    expect(text).not.toContain(other.userId);
                    expect(text).not.toContain(other.email);
                }
                expect(text).not.toContain(String(f.companyB._id));
                expect(text).not.toContain(f.teamId);
                expect(text).not.toMatch(/password|secret|refreshToken|accessToken|clientSecret|oauth/i);
                // Counts only for the manager scope; no lists of people, teams or projects.
                expect(Object.keys(s.manager.scope).sort()).toEqual(['employees', 'projects', 'teams']);
                expect(text.length).toBeLessThan(16_000);
            }
        });

        it('Company Admin: admin capabilities, every permission, billing state', async () => {
            const s = await snapshotOf(tokenOf('admin'));
            expect(s.identity.isCompanyAdmin).toBe(true);
            expect(s.identity.isSuperAdmin).toBe(false);
            expect(s.permissions.all).toBe(true);
            for (const key of ['company.settings.manage', 'billing.manage', 'members.manage', 'moduleAccess.manage', 'permissions.manage', 'projects.create', 'managerWorkspace.access']) {
                expect(s.capabilities[key].allowed, key).toBe(true);
            }
            expect(s.manager.workspace.available).toBe(true);
            expect(s.manager.sections).toContain('dashboard');
            expect(s.subscription).toMatchObject({ active: true, canManageBilling: true, state: 'ACTIVE', inGrace: false });
        });

        it('Employee: no admin capabilities, no billing details, Module Access applies', async () => {
            const s = await snapshotOf(tokenOf('member'));
            expect(s.identity).toMatchObject({ isCompanyAdmin: false, memberType: 'EMPLOYEE', membershipActive: true });
            expect(s.permissions.all).toBe(false);
            for (const key of ['company.settings.manage', 'billing.manage', 'members.manage', 'moduleAccess.manage']) {
                expect(s.capabilities[key]).toMatchObject({ allowed: false, restriction: 'ROLE_REQUIRED' });
            }
            expect(s.subscription).toEqual({ active: true, canManageBilling: false });
            expect(s.manager.workspace).toMatchObject({ available: false });
            expect(s.manager.sections).toEqual([]);
            expect(s.manager.permissions).toEqual([]);
        });

        it('Manager with the Workspace grant: workspace, sections and permissions', async () => {
            const s = await snapshotOf(tokenOf('workspaceManager'));
            expect(s.identity.memberType).toBe('MANAGER');
            expect(s.manager).toMatchObject({ isManager: true, isSuspended: false, workspace: { available: true } });
            expect(s.modules.manager.available).toBe(true);
            expect(s.manager.sections).toEqual(expect.arrayContaining(['dashboard', 'teams', 'projects', 'tasks']));
            expect(s.manager.permissions.length).toBeGreaterThan(0);
        });

        it('Manager without the Workspace grant: identity kept, workspace closed', async () => {
            for (const name of ['invitedManager', 'roleManager'] as const) {
                const s = await snapshotOf(tokenOf(name));
                expect(s.manager.isManager || s.identity.memberType === 'MANAGER').toBe(true);
                expect(s.manager.workspace).toMatchObject({ available: false, restriction: 'WORKSPACE_NOT_GRANTED', reason: 'NO_WORKSPACE_GRANT' });
                expect(s.modules.manager.available).toBe(false);
                expect(s.manager.sections).toEqual([]);
            }
        });

        it('Suspended manager: workspace closed with the suspension reason, module follows', async () => {
            const managerId = f.actors.workspaceManager.userId;
            await ManagerPermission.updateOne({ companyId: f.companyA._id, managerId: new Types.ObjectId(managerId) }, { $set: { isSuspended: true } });
            await TeamAccessService.invalidateScopeCache(f.companyId, managerId);
            try {
                const s = await snapshotOf(tokenOf('workspaceManager'));
                expect(s.manager.isSuspended).toBe(true);
                expect(s.manager.workspace).toMatchObject({ available: false, restriction: 'MANAGER_SUSPENDED', reason: 'SUSPENDED' });
                expect(s.modules.manager).toMatchObject({ available: false, restriction: 'MANAGER_SUSPENDED' });
                expect(s.manager.heldPermissions).toEqual([]);
                expect(s.manager.sections).toEqual([]);
            } finally {
                await ManagerPermission.updateOne({ companyId: f.companyA._id, managerId: new Types.ObjectId(managerId) }, { $set: { isSuspended: false } });
                await TeamAccessService.invalidateScopeCache(f.companyId, managerId);
            }
        });

        it('Team Lead stays a scoped relationship: a hint only, no manager powers', async () => {
            const s = await snapshotOf(tokenOf('teamLead'));
            expect(s.relationships.leadsTeam).toBe(true);
            expect(s.identity.memberType).toBe('EMPLOYEE');
            expect(s.manager.workspace.available).toBe(false);
            expect((await snapshotOf(tokenOf('member'))).relationships.leadsTeam).toBe(false);
        });

        it('Client: typed as client; project creation follows rule project-write', async () => {
            const s = await snapshotOf(tokenOf('client'));
            expect(s.identity.memberType).toBe('CLIENT');
            const create = s.capabilities['projects.create'];
            if (others === 'enforce') expect(create).toMatchObject({ allowed: false, restriction: 'PERMISSION_REQUIRED' });
            else expect(create.allowed).toBe(true);
        });

        it('parity: every capability equals GET /access/capabilities for the same person', async () => {
            const { POLICY_CAPABILITY_KEYS } = await import('../../src/modules/access-control/access-snapshot.service');
            for (const name of ['admin', 'member', 'workspaceManager', 'invitedManager', 'client', 'teamLead', 'otherAdmin'] as const) {
                const s = await snapshotOf(tokenOf(name));
                const res = await f.send(tokenOf(name), 'get', `/access/capabilities?keys=${POLICY_CAPABILITY_KEYS.join(',')}`);
                expect(res.status).toBe(200);
                for (const key of POLICY_CAPABILITY_KEYS) {
                    expect(s.capabilities[key].allowed, `${name} ${key}`).toBe(res.body.data.capabilities[key].allowed);
                    expect(s.capabilities[key].reason ?? null, `${name} ${key}`).toBe(res.body.data.capabilities[key].reason);
                }
            }
        });

        it('parity: modules and features equal GET /access/features; the workspace equals GET /manager-access/me', async () => {
            for (const name of ['admin', 'member', 'workspaceManager', 'invitedManager', 'client'] as const) {
                const s = await snapshotOf(tokenOf(name));
                const features = (await f.send(tokenOf(name), 'get', '/access/features')).body.data;
                for (const m of features.modules) {
                    if (m.key === 'manager') continue;
                    expect(s.modules[m.key].available, `${name} ${m.key}`).toBe(m.available);
                    expect(s.modules[m.key].state, `${name} ${m.key}`).toBe(m.state);
                }
                for (const t of features.features) expect(s.features[t.key].available, `${name} ${t.key}`).toBe(t.available);
                const manager = (await f.send(tokenOf(name), 'get', '/manager-access/me')).body.data;
                expect(s.manager.workspace.available, name).toBe(manager.hasAccess);
                expect(s.modules.manager.available, name).toBe(manager.hasAccess && features.modules.find((m: any) => m.key === 'manager').available);
                expect(s.manager.isSuspended).toBe(manager.isSuspended);
                expect(s.manager.permissions).toEqual(manager.permissions);
                expect(s.subscription.active).toBe(features.subscriptionActive);
            }
        });

        it('shadow comparison finds no difference for any persona', async () => {
            for (const name of ['admin', 'member', 'workspaceManager', 'invitedManager', 'client', 'teamLead', 'otherAdmin'] as const) {
                const res = await me(tokenOf(name));
                expect(AccessSnapshotService.compare(res.body.data.access, res.body.data), name).toEqual([]);
            }
        });

        it('a general capability never replaces the resource check', async () => {
            const s = await snapshotOf(tokenOf('outsider'));
            expect(s.capabilities['projects.edit']).toMatchObject({ allowed: true, requiresResource: true });
            expect(s.capabilities['tasks.create'].requiresResource).toBe(true);
            expect(s.capabilities['tasks.edit'].requiresResource).toBe(true);
            // The outsider is on no project: the server decides per project.
            const projectId = await f.createProject({ confidential: true });
            const res = await f.as('outsider', 'patch', `/company/projects/${projectId}`, { description: 'Edited by outsider' });
            if (others === 'enforce') expect(res.status).toBe(403);
            // Whatever the general answer, a confidential project the person is not on stays closed to reading.
            const view = await AccessControlService.evaluate({
                subject: { userId: f.actors.outsider.userId, companyId: f.companyId, role: 'User' }, resourceType: 'PROJECT', action: 'VIEW', resourceId: projectId,
            });
            expect(view.allowed).toBe(false);
        });

        it('Module Access and company features: restriction categories', async () => {
            const memberId = f.actors.member.userId;
            const override = await f.as('admin', 'patch', `/company/module-access/employees/${memberId}`, { overrides: { chat: 'DENY' } });
            expect(override.status).toBe(200);
            let s = await snapshotOf(tokenOf('member'));
            expect(s.modules.chat).toMatchObject({ available: false, restriction: 'MODULE_RESTRICTED' });
            expect(s.modules.chat.message).toBeTruthy();
            // Admins are not restricted per member.
            expect((await snapshotOf(tokenOf('admin'))).modules.chat.available).toBe(true);

            await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableLiveMonitoring': false } }, { upsert: true });
            EntitlementService.invalidateCache(f.companyId);
            await ModuleAccessService.invalidateMemberAccessCache(f.companyId);
            s = await snapshotOf(tokenOf('member'));
            expect(s.features.enableLiveMonitoring).toMatchObject({ available: false, restriction: 'COMPANY_FEATURE_DISABLED' });
            expect(s.modules['live-monitoring']).toMatchObject({ available: false, restriction: 'COMPANY_FEATURE_DISABLED' });
            expect(s.capabilities['monitoring.live.view'].allowed).toBe(false);
            await CompanySettings.updateOne({ companyId: f.companyA._id }, { $set: { 'features.enableLiveMonitoring': true } });
            EntitlementService.invalidateCache(f.companyId);
            await f.as('admin', 'delete', `/company/module-access/employees/${memberId}/overrides`);
            await ModuleAccessService.invalidateMemberAccessCache(f.companyId);
        });

        it('subscriptions: missing plan feature, trial, grace, expired, past due, none', async () => {
            const starter = await newCompany('STARTER', {});
            let s = await snapshotOf(starter.member);
            expect(s.modules['live-monitoring']).toMatchObject({ available: false, restriction: 'PLAN_NOT_INCLUDED' });
            expect(s.subscription.active).toBe(true);

            const trial = await newCompany('ENTERPRISE', { status: 'TRIALING' });
            s = await snapshotOf(trial.admin);
            expect(s.subscription).toMatchObject({ active: true, state: 'TRIALING' });
            expect(s.modules.chat.available).toBe(true);

            const grace = await newCompany('ENTERPRISE', { currentPeriodEnd: new Date(Date.now() - DAY + 30_000) });
            s = await snapshotOf(grace.admin);
            expect(s.subscription).toMatchObject({ active: true, state: 'GRACE', inGrace: true });
            // Valid until access ends at the latest (period end + 3 days), never longer than the TTL.
            expect(Date.parse(s.expiresAt) - Date.parse(s.generatedAt)).toBeLessThanOrEqual(60_000);
            const almostOver = await newCompany('ENTERPRISE', { currentPeriodEnd: new Date(Date.now() - 3 * DAY + 20_000) });
            s = await snapshotOf(almostOver.member);
            expect(Date.parse(s.expiresAt)).toBeLessThanOrEqual(Date.now() + 21_000);
            expect(s.subscription).toEqual({ active: true, canManageBilling: false });

            for (const sub of [{ currentPeriodEnd: inDays(-10) }, { status: 'PAST_DUE', currentPeriodEnd: inDays(-4) }, null]) {
                const c = await newCompany('ENTERPRISE', sub);
                s = await snapshotOf(c.member);
                expect(s.subscription.active).toBe(false);
                expect(s.modules.chat).toMatchObject({ available: false, restriction: 'SUBSCRIPTION_INACTIVE' });
                expect(s.capabilities['meetings.quickMeeting.create'].allowed).toBe(false);
                // Modules without a plan entitlement follow Module Access as before.
                expect(s.modules.projects.available).toBe(true);
            }
        });

        it('a permission change during the session shows in the next snapshot, with a new revision', async () => {
            const memberId = f.actors.member.userId;
            const before = await snapshotOf(tokenOf('member'));
            expect(before.permissions.keys).toContain('QUICK_MEETING_CREATE');
            const change = await f.as('admin', 'put', '/company/users/permissions', { userIds: [memberId], changes: { grant: [], revoke: ['QUICK_MEETING_CREATE'], reset: [] } });
            expect(change.status).toBe(200);
            try {
                const after = await snapshotOf(tokenOf('member'));
                expect(after.permissions.revoked).toContain('QUICK_MEETING_CREATE');
                expect(after.permissions.keys).not.toContain('QUICK_MEETING_CREATE');
                expect(after.revision).not.toBe(before.revision);
                expect(after.revisions.permissions).not.toBe(before.revisions.permissions);
                expect(after.revisions.membership).toBe(before.revisions.membership);
                // The capability follows the endpoint's own rule (member-permissions).
                const endpoint = await f.as('member', 'get', '/access/capabilities?keys=meetings.quickMeeting.create');
                expect(after.capabilities['meetings.quickMeeting.create'].allowed).toBe(endpoint.body.data.capabilities['meetings.quickMeeting.create'].allowed);
                if (others === 'enforce') expect(after.capabilities['meetings.quickMeeting.create']).toMatchObject({ allowed: false, restriction: 'PERMISSION_REQUIRED' });
            } finally {
                await f.as('admin', 'put', '/company/users/permissions', { userIds: [memberId], changes: { grant: [], revoke: [], reset: ['QUICK_MEETING_CREATE'] } });
            }
        });

        it('multi-company: each company has its own snapshot; nothing carries over', async () => {
            const other = f.actors.otherAdmin;
            const inB = await snapshotOf(f.tokenFor({ _id: other.userId, email: other.email }, 'COMPANY_ADMIN', f.companyB));
            const inA = await snapshotOf(other.token);
            expect(inB.identity.companyId).toBe(String(f.companyB._id));
            expect(inA.identity.companyId).toBe(f.companyId);
            expect(inB.identity.isCompanyAdmin).toBe(true);
            expect(inA.revision).not.toBe(inB.revision);
            expect(JSON.stringify(inA)).not.toContain(String(f.companyB._id));
            if (others === 'enforce') {
                // Rule company-role: an admin of B is an ordinary member in A.
                expect(inA.identity).toMatchObject({ role: 'User', isCompanyAdmin: false, memberType: 'EMPLOYEE' });
                expect(inA.capabilities['company.settings.manage'].allowed).toBe(false);
            }
        });

        it('impersonation: the snapshot is the impersonated person\'s, marked as such', async () => {
            const start = await f.as('admin', 'post', '/company/impersonation/start', { targetUserId: f.actors.member.userId });
            expect(start.status).toBe(200);
            const token = start.body.data.accessToken;
            const s = await snapshotOf(token);
            expect(s.identity).toMatchObject({ userId: f.actors.member.userId, companyId: f.companyId, isCompanyAdmin: false, impersonating: true });
            expect(s.capabilities['company.settings.manage'].allowed).toBe(false);
            expect(JSON.stringify(s)).not.toContain(f.actors.admin.userId);
            await f.send(token, 'post', '/company/impersonation/stop');
            expect((await snapshotOf(tokenOf('admin'))).identity.impersonating).toBe(false);
        });

        it('concurrent requests answer consistently', async () => {
            cold();
            const answers = await Promise.all(Array.from({ length: 6 }, () => me(tokenOf('workspaceManager'))));
            expect(answers.every((r) => r.status === 200)).toBe(true);
            expect(new Set(answers.map((r) => r.body.data.access.revision)).size).toBe(1);
        });

        it('a section that cannot be read is reported as not available, never granted', async () => {
            const spy = vi.spyOn(FeatureAvailabilityService, 'forMember').mockRejectedValueOnce(new Error('settings down'));
            let s = await snapshotOf(tokenOf('member'));
            spy.mockRestore();
            expect(s.complete).toBe(false);
            expect(Object.values(s.modules).every((m: any) => m.available === false)).toBe(true);
            expect(s.subscription.active).toBe(false);

            const caps = vi.spyOn(AccessControlService, 'getCapabilities').mockRejectedValueOnce(new Error('engine down'));
            s = await snapshotOf(tokenOf('admin'));
            caps.mockRestore();
            expect(s.complete).toBe(false);
            expect(s.capabilities['projects.create']).toMatchObject({ allowed: false, restriction: 'LOOKUP_FAILED' });
            expect(s.capabilities['managerWorkspace.access'].allowed).toBe(false);
            expect(snapshotLogs.some((l) => l.accessSnapshot === 'section-failed')).toBe(true);
        });

        it('every capability and module key is present (a missing key would mean "not available")', async () => {
            const { POLICY_CAPABILITY_KEYS, LAYER_CAPABILITIES } = await import('../../src/modules/access-control/access-snapshot.service');
            const { SUPPORTED_MODULES } = await import('../../src/modules/companyadmin/module-access/module-access.constants');
            const s = await snapshotOf(tokenOf('member'));
            expect(Object.keys(s.capabilities).sort()).toEqual([...POLICY_CAPABILITY_KEYS, ...Object.keys(LAYER_CAPABILITIES)].sort());
            expect(Object.keys(s.modules).sort()).toEqual(SUPPORTED_MODULES.map((m) => m.key).sort());
        });
    });
}
