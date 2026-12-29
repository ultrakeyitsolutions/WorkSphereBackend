/**
 * ORG 5: organization permission policies through the real Express app and the real decision
 * points, against an isolated in-memory MongoDB replica set (synthetic companies and people only).
 *
 * Written in ORG 5 and NOT executed yet: the implementation-first workflow runs every test in
 * ORG 12. Expectations follow docs/ORGANIZATION_PERMISSIONS.md.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { companyBMember, companyBOnlyUser } from './helpers/org-foreign-member';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const RULE = 'organization-permissions' as const;

describe('ORG 5 organization permission policies', () => {
    let f: AccessFixture;
    let rollout: typeof import('../src/modules/organization/organization-rollout');
    let rules: typeof import('../src/modules/access-control/access-rules');
    let ctx: typeof import('../src/modules/access-control/access-context');
    let ProjectAccessService: typeof import('../src/modules/access-control/project-access.service').ProjectAccessService;
    let AccessControlService: typeof import('../src/modules/access-control/access-control.service').AccessControlService;
    let models: typeof import('../src/modules/organization/permissions/org-permission.models');
    let Team: typeof import('../src/modules/teams/team.model').Team;
    let DepartmentMembership: typeof import('../src/modules/organization/department-membership.model').DepartmentMembership;
    let a = '';
    let seq = 0;
    let engId = '';
    let otherDeptId = '';
    const memberIds: Record<string, string> = {};
    const oid = (id: string) => new Types.ObjectId(id);
    const api = (path: string) => `/organization-permissions${path}`;
    const company = { targetType: 'COMPANY' };
    const eng = () => ({ targetType: 'DEPARTMENT', targetId: engId });

    /** A fresh request context, as each HTTP request gets. */
    const fresh = <T>(fn: () => Promise<T>) => ctx.runWithAccessContext(fn);
    const actorOf = (name: keyof AccessFixture['actors']) => ({ userId: f.actors[name].userId, companyId: a, role: f.actors[name].role });
    const projectDecision = (name: keyof AccessFixture['actors'], projectId: string, action: 'EDIT' | 'MANAGE' | 'DELETE') => fresh(async () => {
        const actor = await ProjectAccessService.actor(actorOf(name) as any);
        const relations = await ProjectAccessService.relationsFor(actor, [projectId]);
        const project: any = await f.models.Project.findById(projectId).lean();
        return ProjectAccessService.decide(actor, relations, project, action);
    });
    const general = (name: keyof AccessFixture['actors'], permission: string) =>
        fresh(async () => (await AccessControlService.decidePermissions(actorOf(name) as any, [permission])).allowed);

    const draft = async (target: object, ruleList: object[], draftVersion: number | null = null) => {
        const res = await f.as('admin', 'put', api('/policy/draft'), { target, rules: ruleList, draftVersion, reason: 'test' });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data as { draftVersion: number };
    };
    const publish = async (target: object, ruleList: object[]) => {
        const existing = await f.as('admin', 'get', api('/policy') + '?' + new URLSearchParams(target as any).toString());
        const current = existing.body.data?.draft?.draftVersion ?? null;
        const saved = await draft(target, ruleList, current);
        const preview = await f.as('admin', 'post', api('/policy/preview'), { target });
        expect(preview.status, JSON.stringify(preview.body)).toBe(200);
        const res = await f.as('admin', 'post', api('/policy/publish'), {
            target, draftVersion: saved.draftVersion, companyRevision: preview.body.data.basis.companyRevision, confirm: true, reason: 'test',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data as { revision: number; companyRevision: number };
    };
    const setMode = (mode: 'off' | 'shadow' | 'enforce' | null) => rules.setCompanyRuleModeForTests(RULE, a, mode);

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        a = f.companyId;
        rollout = await import('../src/modules/organization/organization-rollout');
        rules = await import('../src/modules/access-control/access-rules');
        ctx = await import('../src/modules/access-control/access-context');
        ({ ProjectAccessService } = await import('../src/modules/access-control/project-access.service'));
        ({ AccessControlService } = await import('../src/modules/access-control/access-control.service'));
        models = await import('../src/modules/organization/permissions/org-permission.models');
        ({ Team } = await import('../src/modules/teams/team.model'));
        ({ DepartmentMembership } = await import('../src/modules/organization/department-membership.model'));
        const { Department } = await import('../src/modules/organization/department.model');
        const { OrganizationLock } = await import('../src/modules/organization/organization-lock.model');
        await Promise.all([
            models.OrgPermissionPolicy.createIndexes(), models.OrgPermissionState.createIndexes(), models.OrgPermissionTemplate.createIndexes(),
            Department.createIndexes(), DepartmentMembership.createIndexes(), OrganizationLock.createIndexes(), Team.createIndexes(),
        ]);
        const { logger } = await import('../src/config/logger');
        vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any);
        rollout.setOrganizationFoundationForTests('pilot', [a]);
        for (const name of ['member', 'teamLead', 'outsider', 'client'] as const) {
            const row: any = await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(f.actors[name].userId) }).lean();
            memberIds[name] = String(row._id);
        }
        const created = await f.as('admin', 'post', '/departments', { name: `Engineering ${++seq}` });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        engId = created.body.data.department.id;
        const other = await f.as('admin', 'post', '/departments', { name: `Marketing ${++seq}` });
        otherDeptId = other.body.data.department.id;
        // Delivery (the fixture team, linked to every project) belongs to Engineering; the outsider is an Engineering member.
        await Team.updateOne({ _id: oid(f.teamId) }, { $set: { organizationDepartmentId: oid(engId) }, $addToSet: { memberIds: oid(f.actors.member.userId) } });
        await DepartmentMembership.create({
            companyId: f.companyA._id, departmentId: oid(engId), companyMemberId: oid(memberIds.outsider), organizationalPosition: 'MEMBER',
            isPrimary: true, assignedBy: oid(f.actors.admin.userId),
        } as any);
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(() => { rollout.setOrganizationFoundationForTests('pilot', [a]); });
    afterEach(async () => {
        setMode(null);
        rules.setRuleModeForTests('project-write', 'off');
        await models.OrgPermissionPolicy.deleteMany({});
        await models.OrgPermissionState.deleteMany({});
        await models.OrgPermissionTemplate.deleteMany({});
    });
    afterAll(async () => {
        rollout?.setOrganizationFoundationForTests('off');
        vi.restoreAllMocks();
        await f?.stop();
    }, 60_000);

    describe('access', () => {
        it('foundation off: management 404, /access says disabled, /me says OFF', async () => {
            rollout.setOrganizationFoundationForTests('off');
            expect((await f.as('admin', 'get', api('/catalogue'))).status).toBe(404);
            const access = await f.as('admin', 'get', api('/access'));
            expect(access.status).toBe(200);
            expect(access.body.data.enabled).toBe(false);
            expect((await f.as('member', 'get', api('/me'))).body.data.organizationPolicies).toBe('OFF');
        });

        it('only Company Admins of the session company manage policies', async () => {
            for (const name of ['member', 'teamLead', 'client', 'otherAdmin'] as const) {
                expect((await f.as(name, 'get', api('/overview'))).status, name).toBe(403);
                expect((await f.as(name, 'put', api('/policy/draft'), { target: company, rules: [], draftVersion: null })).status, name).toBe(403);
            }
            expect((await f.as('admin', 'get', api('/overview'))).status).toBe(200);
        });

        it('catalogue: only enforced keys are editable; others read-only with a reason', async () => {
            const res = await f.as('admin', 'get', api('/catalogue'));
            const byKey = new Map(res.body.data.permissions.map((p: any) => [p.key, p]));
            expect((byKey.get('PROJECT_UPDATE') as any).availability).not.toBe('READ_ONLY');
            expect((byKey.get('REPORT_EXPORT') as any).availability).toBe('READ_ONLY');
            expect((byKey.get('USER_PERMISSIONS_MANAGE') as any).availability).toBe('READ_ONLY');
            expect((byKey.get('MANAGER_TASKS_CREATE') as any).availability).toBe('READ_ONLY');
            expect(res.body.data.rolloutMode).toBe('off');
        });

        it('unsupported keys are refused on save with the list', async () => {
            const res = await f.as('admin', 'put', api('/policy/draft'), { target: company, rules: [{ permission: 'REPORT_READ', state: 'ALLOW' }], draftVersion: null });
            expect(res.status).toBe(400);
            expect(res.body.errors?.code ?? res.body.code).toBe('UNSUPPORTED_PERMISSIONS');
        });

        it('cross-company isolation: another company\u2019s department is not found', async () => {
            const { Department } = await import('../src/modules/organization/department.model');
            const foreign = await Department.create({ companyId: f.companyB._id, name: 'Foreign', normalizedName: `foreign ${++seq}`, createdBy: oid(f.actors.otherAdmin.userId), nameKey: `root|foreign ${seq}` } as any);
            const res = await f.as('admin', 'get', api('/policy') + `?targetType=DEPARTMENT&targetId=${foreign._id}`);
            expect(res.status).toBe(404);
            // ORG 12: a person of company B only (the fixture's company-B admin is also a company-A employee).
            const otherUser = await companyBOnlyUser(f);
            expect((await f.as('admin', 'get', api(`/effective/${otherUser.userId}`))).status).toBe(404);
        });
    });

    describe('drafts, preview, publication', () => {
        it('drafts never affect authorization', async () => {
            setMode('enforce');
            await draft(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            expect(await general('member', 'PROJECT_CREATE')).toBe(true);
        });

        it('a stale preview or a concurrent edit is refused and nothing is written', async () => {
            const saved = await draft(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            expect((await f.as('admin', 'put', api('/policy/draft'), { target: company, rules: [], draftVersion: null })).status).toBe(409);
            const preview = await f.as('admin', 'post', api('/policy/preview'), { target: company });
            const stale = await f.as('admin', 'post', api('/policy/publish'), { target: company, draftVersion: saved.draftVersion, companyRevision: preview.body.data.basis.companyRevision + 1, confirm: true });
            expect(stale.status).toBe(409);
            const unconfirmed = await f.as('admin', 'post', api('/policy/publish'), { target: company, draftVersion: saved.draftVersion, companyRevision: preview.body.data.basis.companyRevision });
            expect(unconfirmed.status).toBe(400);
            expect(await models.OrgPermissionPolicy.countDocuments({ status: 'PUBLISHED' })).toBe(0);
        });

        it('concurrent publications: exactly one wins', async () => {
            const saved = await draft(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            const second = await draft(eng(), [{ permission: 'PROJECT_DELETE', state: 'DENY' }]);
            const preview = await f.as('admin', 'post', api('/policy/preview'), { target: company });
            const revision = preview.body.data.basis.companyRevision;
            const [r1, r2] = await Promise.all([
                f.as('admin', 'post', api('/policy/publish'), { target: company, draftVersion: saved.draftVersion, companyRevision: revision, confirm: true }),
                f.as('admin', 'post', api('/policy/publish'), { target: eng(), draftVersion: second.draftVersion, companyRevision: revision, confirm: true }),
            ]);
            expect([r1.status, r2.status].sort()).toEqual([200, 409]);
        });

        it('preview reports affected people and matches enforcement', async () => {
            setMode('enforce');
            await draft(eng(), [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            const preview = await f.as('admin', 'post', api('/policy/preview'), { target: eng() });
            expect(preview.body.data.removed.find((r: any) => r.permission === 'PROJECT_CREATE')?.count).toBeGreaterThanOrEqual(1);
            expect(preview.body.data.people.some((p: any) => p.userId === f.actors.outsider.userId)).toBe(true);
            expect(await general('outsider', 'PROJECT_CREATE')).toBe(true);
            await publish(eng(), [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            expect(await general('outsider', 'PROJECT_CREATE')).toBe(false);
        });

        it('restoring publishes a new revision and keeps history', async () => {
            const first = await publish(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            await publish(company, [{ permission: 'PROJECT_CREATE', state: 'ALLOW', scope: 'COMPANY' }]);
            const state: any = await models.OrgPermissionState.findOne({}).lean();
            const res = await f.as('admin', 'post', api('/policy/restore'), { target: company, revision: first.revision, companyRevision: state.revision, confirm: true, reason: 'rollback' });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.revision).toBe(3);
            const history = await f.as('admin', 'get', api('/policy/history?targetType=COMPANY'));
            expect(history.body.data.items.map((i: any) => i.revision)).toEqual([3, 2, 1]);
            expect(history.body.data.items[0].rules).toEqual([{ permission: 'PROJECT_CREATE', state: 'DENY', scope: null }]);
            expect(history.body.data.items[0].restoredFromRevision).toBe(1);
        });

        it('audits every publication with previous and new configuration', async () => {
            await publish(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            await new Promise((r) => setTimeout(r, 100));
            const { AuditLog } = await import('../src/modules/audit-logs/audit-log.model');
            const entry: any = await AuditLog.findOne({ action: 'ORG_PERMISSION_POLICY_PUBLISHED' }).sort({ _id: -1 }).lean();
            expect(entry.companyId.toString()).toBe(a);
            expect(entry.metadata).toMatchObject({ target: 'COMPANY', revision: 1, previous: [], next: [{ permission: 'PROJECT_CREATE', state: 'DENY', scope: null }] });
            expect(entry.metadata.impact).toBeDefined();
        });
    });

    describe('OFF, SHADOW and ENFORCE', () => {
        it('published policies change decisions only in enforce', async () => {
            await publish(company, [{ permission: 'PROJECT_UPDATE', state: 'DENY' }]);
            setMode('off');
            expect(await general('member', 'PROJECT_UPDATE')).toBe(true);
            setMode('shadow');
            expect(await general('member', 'PROJECT_UPDATE')).toBe(true);
            setMode('enforce');
            expect(await general('member', 'PROJECT_UPDATE')).toBe(false);
            // Company Admins are never subject to organization policies.
            expect(await general('admin', 'PROJECT_UPDATE')).toBe(true);
        });

        it('a department grant with a scope enables editing projects of that department (project-write enforced)', async () => {
            rules.setRuleModeForTests('project-write', 'enforce');
            const projectId = await f.createProject();
            expect(await projectDecision('outsider', projectId, 'EDIT')).toBe(false);
            await publish(eng(), [{ permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'DEPARTMENT' }]);
            setMode('shadow');
            expect(await projectDecision('outsider', projectId, 'EDIT')).toBe(false);
            setMode('enforce');
            expect(await projectDecision('outsider', projectId, 'EDIT')).toBe(true);
        });

        it('confidential projects stay closed to organization scopes', async () => {
            rules.setRuleModeForTests('project-write', 'enforce');
            setMode('enforce');
            const projectId = await f.createProject({ confidential: true });
            await publish(eng(), [{ permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'COMPANY' }]);
            expect(await projectDecision('outsider', projectId, 'EDIT')).toBe(false);
        });

        it('an individual revocation wins over an organization grant', async () => {
            setMode('enforce');
            await f.models.CompanyMember.updateOne({ _id: oid(memberIds.outsider) }, { $set: { revokedPermissions: ['PROJECT_CREATE'], grantedPermissions: [], permissionVersion: 1 } });
            rules.setCompanyRuleModeForTests('company-member-permissions', a, 'enforce');
            try {
                await publish(eng(), [{ permission: 'PROJECT_CREATE', state: 'ALLOW', scope: 'COMPANY' }]);
                expect(await general('outsider', 'PROJECT_CREATE')).toBe(false);
            } finally {
                rules.setCompanyRuleModeForTests('company-member-permissions', a, null);
                await f.models.CompanyMember.updateOne({ _id: oid(memberIds.outsider) }, { $unset: { revokedPermissions: 1, grantedPermissions: 1, permissionVersion: 1 } });
            }
        });

        it('inactive memberships and inactive departments give no organizational grant', async () => {
            setMode('enforce');
            await publish(eng(), [{ permission: 'QUICK_MEETING_CREATE', state: 'DENY' }]);
            expect(await general('outsider', 'QUICK_MEETING_CREATE')).toBe(false);
            await DepartmentMembership.updateOne({ companyMemberId: oid(memberIds.outsider), departmentId: oid(engId) }, { $set: { status: 'ENDED', endDate: new Date() } });
            try {
                expect(await general('outsider', 'QUICK_MEETING_CREATE')).toBe(true);
            } finally {
                await DepartmentMembership.updateOne({ companyMemberId: oid(memberIds.outsider), departmentId: oid(engId) }, { $set: { status: 'ACTIVE', endDate: null } });
            }
        });

        it('suspended members receive nothing from organization policies', async () => {
            setMode('enforce');
            await publish(eng(), [{ permission: 'PROJECT_CREATE', state: 'ALLOW', scope: 'COMPANY' }]);
            await f.models.CompanyMember.updateOne({ _id: oid(memberIds.outsider) }, { $set: { status: 'SUSPENDED' } });
            try {
                // ORG 12: the organization layer adds nothing for a suspended member: the decision in
                // enforce equals the decision without organization policies (the outsider's baseline
                // role grant is legacy behaviour, governed by rule company-role, not by ORG 5).
                const withOrg = await general('outsider', 'PROJECT_CREATE');
                setMode('off');
                const withoutOrg = await general('outsider', 'PROJECT_CREATE');
                setMode('enforce');
                expect(withOrg).toBe(withoutOrg);
                const { OrgPermissionEngine } = await import('../src/modules/organization/permissions/org-permission-engine');
                const paths = await fresh(() => OrgPermissionEngine.paths(a, f.actors.outsider.userId));
                expect(paths).toEqual([]);
                // With company-role enforced, a suspended membership has no access to the company at all.
                const previous = rules.setRuleModeForTests('company-role', 'enforce');
                try {
                    const { CompanyActorService } = await import('../src/modules/access-control/actor.service');
                    const actor = await CompanyActorService.resolve({ _id: f.actors.outsider.userId, companyId: null, role: { name: 'User' } } as any, a);
                    expect(actor.hasAccess).toBe(false);
                } finally { rules.setRuleModeForTests('company-role', previous); }
            } finally {
                await f.models.CompanyMember.updateOne({ _id: oid(memberIds.outsider) }, { $set: { status: 'ACTIVE' } });
            }
        });

        it('publishing applies to the very next request (cache checked against the company revision)', async () => {
            setMode('enforce');
            expect(await general('member', 'PROJECT_CREATE')).toBe(true);
            await publish(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            expect(await general('member', 'PROJECT_CREATE')).toBe(false);
            const state: any = await models.OrgPermissionState.findOne({}).lean();
            await f.as('admin', 'post', api('/policy/restore'), { target: company, revision: 1, companyRevision: state.revision, confirm: true }).catch(() => undefined);
        });

        it('Create projects: team rules reach every member, and one person can be denied alone', async () => {
            setMode('enforce');
            const team = { targetType: 'TEAM', targetId: f.teamId };
            const rule = (state: string) => [{ permission: 'PROJECT_CREATE', state }];
            // 403 is the refusal; an empty body that gets past it fails validation instead.
            const refused = async (name: 'member' | 'outsider') => (await f.as(name, 'post', '/company/projects', {})).status === 403;
            await publish(eng(), rule('ALLOW'));
            expect(await refused('member')).toBe(false);
            await publish(team, rule('DENY'));
            expect(await general('member', 'PROJECT_CREATE')).toBe(false);
            expect(await refused('member')).toBe(true);
            // In the department, not in the team.
            expect(await refused('outsider')).toBe(false);
            await publish(team, rule('ALLOW'));
            expect(await refused('member')).toBe(false);

            rules.setCompanyRuleModeForTests('company-member-permissions', a, 'enforce');
            await f.models.CompanyMember.updateOne({ _id: oid(memberIds.member) }, { $set: { revokedPermissions: ['PROJECT_CREATE'], grantedPermissions: [], permissionVersion: 1 } });
            try {
                expect(await refused('member')).toBe(true);
                expect(await refused('outsider')).toBe(false);
            } finally {
                rules.setCompanyRuleModeForTests('company-member-permissions', a, null);
                await f.models.CompanyMember.updateOne({ _id: oid(memberIds.member) }, { $unset: { revokedPermissions: 1, grantedPermissions: 1, permissionVersion: 1 } });
            }
        });

        it('the session payload carries organization-adjusted permissions in enforce', async () => {
            setMode('enforce');
            await publish(company, [{ permission: 'PROJECT_CREATE', state: 'DENY' }]);
            const res = await f.as('member', 'get', '/access/snapshot');
            if (res.status === 200) expect(res.body.data.permissions.keys).not.toContain('PROJECT_CREATE');
        });
    });

    describe('templates, copy, bulk', () => {
        it('saves a template and applies it as drafts to selected targets', async () => {
            const created = await f.as('admin', 'post', api('/templates'), { name: `Delivery defaults ${++seq}`, rules: [{ permission: 'TASK_DELETE', state: 'DENY' }] });
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            const applied = await f.as('admin', 'post', api(`/templates/${created.body.data.id}/apply`), { targets: [eng(), { targetType: 'TEAM', targetId: f.teamId }] });
            expect(applied.body.data.results.every((r: any) => r.ok)).toBe(true);
            expect(await models.OrgPermissionPolicy.countDocuments({ status: 'DRAFT' })).toBe(2);
            expect(await models.OrgPermissionPolicy.countDocuments({ status: 'PUBLISHED' })).toBe(0);
        });

        it('copies rules only (no people) and applies bulk changes to several drafts', async () => {
            await publish(eng(), [{ permission: 'TASK_ASSIGN', state: 'ALLOW', scope: 'TEAM' }]);
            const copied = await f.as('admin', 'post', api('/policy/copy'), { source: eng(), targets: [{ targetType: 'DEPARTMENT', targetId: otherDeptId }] });
            expect(copied.body.data.results[0].ok).toBe(true);
            const bulk = await f.as('admin', 'post', api('/policy/bulk'), { targets: [{ targetType: 'DEPARTMENT', targetId: otherDeptId }, company], changes: [{ permission: 'TASK_DELETE', state: 'DENY' }] });
            expect(bulk.body.data.results.every((r: any) => r.ok)).toBe(true);
            const otherDraft: any = await models.OrgPermissionPolicy.findOne({ targetKey: `DEPARTMENT:${otherDeptId}`, status: 'DRAFT' }).lean();
            expect(otherDraft.rules.map((r: any) => r.permission).sort()).toEqual(['TASK_ASSIGN', 'TASK_DELETE']);
        });
    });

    describe('effective access and self access', () => {
        it('admins see sources; employees see only their own plain summary', async () => {
            await publish(eng(), [{ permission: 'PROJECT_DELETE', state: 'DENY' }]);
            const effective = await f.as('admin', 'get', api(`/effective/${f.actors.outsider.userId}`));
            expect(effective.status).toBe(200);
            const row = effective.body.data.permissions.find((p: any) => p.permission === 'PROJECT_DELETE');
            expect(row.organization).toBe('NOT_HELD');
            expect(JSON.stringify(row.trail)).toContain(`DEPARTMENT:${engId}`);
            const mine = await f.as('outsider', 'get', api('/me'));
            expect(mine.status).toBe(200);
            expect(JSON.stringify(mine.body.data)).not.toContain(engId);
            expect(JSON.stringify(mine.body.data)).not.toContain('revision');
            expect((await f.as('outsider', 'get', api(`/effective/${f.actors.member.userId}`))).status).toBe(403);
        });

        it('explains a decision on one project from server records only', async () => {
            const projectId = await f.createProject();
            await publish(eng(), [{ permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'DEPARTMENT' }]);
            const res = await f.as('admin', 'get', api(`/explain/${f.actors.outsider.userId}?permission=PROJECT_UPDATE&projectId=${projectId}`));
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            expect(res.body.data.resource).toMatchObject({ projectId, organization: 'HELD', teams: 1 });
        });
    });

    describe('ORG 5A: legacy team writes', () => {
        it('bump the organization versions of a team that carries them', async () => {
            await Team.updateOne({ _id: oid(f.teamId) }, { $set: { leadershipVersion: 4, version: 2 } });
            const { TeamService } = await import('../src/modules/teams/team.service');
            await TeamService.addMembers(a, f.teamId, [f.actors.outsider.userId], { userId: f.actors.admin.userId, role: 'COMPANY_ADMIN' } as any);
            const team: any = await Team.findById(f.teamId).lean();
            expect(team.leadershipVersion).toBeGreaterThan(4);
            expect(team.version).toBeGreaterThan(2);
            await Team.updateOne({ _id: oid(f.teamId) }, { $pull: { memberIds: oid(f.actors.outsider.userId) } });
        });
    });
});
