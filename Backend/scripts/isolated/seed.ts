/**
 * ORG 12.1G: synthetic organization for the isolated environment (never real data).
 *
 *   base          (before the backend starts) plans, companies A and B, people, projects, tasks, a legacy
 *                 team without a department, company B's departments and teams — through the models.
 *   organization  (backend running) company A's departments, sub-departments, memberships,
 *                 leadership, teams, policies, delegations, workflows and requests — through the real
 *                 API, signed in as the Company Admin, so every validation and history entry is real.
 *
 * Runs only inside the isolated environment (scripts/isolated/start.ts spawns it with preload.cjs).
 * Writes the ids it created to Backend/.isolated/seed.json for the browser verification.
 */
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { API_URL, IDS, PASSWORD, STATE_DIR } from './config';

if (process.env.ISOLATED_ENVIRONMENT !== 'true') throw new Error('seed.ts runs only inside the isolated environment');
const SEED_FILE = path.join(STATE_DIR, 'seed.json');
const oid = (id: string) => new Types.ObjectId(id);
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);
const log = (m: string) => console.log(`[seed] ${m}`);

type Person = { key: string; name: string; email: string; userId: string; companyMemberId: string | null; company: 'A' | 'B'; role: string; memberType: string | null };

/** Company A's people: key → [name, global role, member type]. */
const PEOPLE_A: Array<[string, string, string, string | null]> = [
    ['admin', 'Aarav Admin', 'COMPANY_ADMIN', null],
    ['managerMaya', 'Maya Manager', 'User', 'MANAGER'],
    ['managerMohan', 'Mohan Manager', 'User', 'MANAGER'],
    ['clientClara', 'Clara Client', 'User', 'CLIENT'],
    ['clientColin', 'Colin Client', 'User', 'CLIENT'],
    ['engHead', 'Erin Engineering', 'User', 'EMPLOYEE'],
    ['engAssistant', 'Ethan Assistant', 'User', 'EMPLOYEE'],
    ['platformHead', 'Priya Platform', 'User', 'EMPLOYEE'],
    ['feLead', 'Fiona Frontend', 'User', 'EMPLOYEE'],
    ['feOperator', 'Felix Operator', 'User', 'EMPLOYEE'],
    ['feMember', 'Farah Frontend', 'User', 'EMPLOYEE'],
    ['beLead', 'Ben Backend', 'User', 'EMPLOYEE'],
    ['beOperator', 'Bruno Operator', 'User', 'EMPLOYEE'],
    ['beMember', 'Bianca Backend', 'User', 'EMPLOYEE'],
    ['mobileLead', 'Mila Mobile', 'User', 'EMPLOYEE'],
    ['mobileMember', 'Marco Mobile', 'User', 'EMPLOYEE'],
    ['hrHead', 'Hana HR', 'User', 'EMPLOYEE'],
    ['hrAssistant', 'Hugo HR', 'User', 'EMPLOYEE'],
    ['recLead', 'Rita Recruiter', 'User', 'EMPLOYEE'],
    ['recMember', 'Raj Recruiter', 'User', 'EMPLOYEE'],
    ['mktHead', 'Mia Marketing', 'User', 'EMPLOYEE'],
    ['digitalHead', 'Dev Digital', 'User', 'EMPLOYEE'],
    ['digitalMember', 'Dana Digital', 'User', 'EMPLOYEE'],
    ['multi', 'Sam Multi', 'User', 'EMPLOYEE'],
    ['suspendedSeat', 'Sue Seat-Suspended', 'User', 'EMPLOYEE'],
    ['suspendedMember', 'Victor Suspended', 'User', 'EMPLOYEE'],
    ['unassigned', 'Uma Unassigned', 'User', 'EMPLOYEE'],
    ['legacyMember', 'Leo Legacy', 'User', 'EMPLOYEE'],
];
const PEOPLE_B: Array<[string, string, string, string | null]> = [
    ['bAdmin', 'Bob B-Admin', 'COMPANY_ADMIN', null],
    ['bEmployee', 'Bella B-Employee', 'User', 'EMPLOYEE'],
    ['bLead', 'Boris B-Lead', 'User', 'EMPLOYEE'],
];
const emailOf = (key: string, company: 'A' | 'B') => `${key.replace(/[A-Z]/g, (c) => `.${c.toLowerCase()}`)}@${company === 'A' ? 'alpha' : 'beta'}.isolated.local`;

// ── base ─────────────────────────────────────────────────────────────────────
async function base() {
    await mongoose.connect(process.env.MONGODB_URI!, { autoIndex: false });
    await import('../../src/app'); // registers every model
    const { ensureIndexes } = await import('../../src/database/ensure-indexes');
    const indexes = await ensureIndexes((m) => log(m));
    if (indexes.failed) throw new Error(`${indexes.failed} model(s) failed to install their indexes`);
    const { seedPermissions } = await import('../../src/database/seeds/seed-permissions');
    const { seedRoles } = await import('../../src/database/seeds/seed-roles');
    const { seedFeatures } = await import('../../src/database/seeds/seed-features');
    const { seedPlans } = await import('../../src/database/seeds/seed-plans');
    const { Role } = await import('../../src/modules/roles/role.model');
    const { User } = await import('../../src/modules/users/user.model');
    const { Company } = await import('../../src/modules/super-admin/companies/company.model');
    const { Plan } = await import('../../src/modules/super-admin/plans/plans.model');
    const { Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model');
    const { CompanyMember } = await import('../../src/modules/companyadmin/invitations/company-member.model');
    const { ManagerPermission } = await import('../../src/modules/manager/models/manager-permission.model');
    const { DEFAULT_MANAGER_PERMISSIONS } = await import('../../src/modules/manager/constants/manager.constants');
    const { Team } = await import('../../src/modules/teams/team.model');
    const { Task } = await import('../../src/modules/tasks/task.model');
    const { Status } = await import('../../src/modules/tasks/status.model');
    const projects = await import('../../src/modules/companyadmin/projects/project.model');
    const { Department } = await import('../../src/modules/organization/department.model');
    const { DepartmentMembership } = await import('../../src/modules/organization/department-membership.model');
    const { hashPassword } = await import('../../src/utils/password');

    await seedPermissions();
    await seedRoles();
    await seedFeatures();
    await seedPlans();
    const roleIds = new Map((await Role.find({})).map((r: any) => [r.name, r._id]));
    const enterprise: any = await Plan.findOne({ code: 'ENTERPRISE' });
    if (!enterprise) throw new Error('ENTERPRISE plan missing after seedPlans');
    const password = await hashPassword(PASSWORD);

    const companies: Record<'A' | 'B', any> = {} as any;
    for (const [key, id, name, slug] of [['A', IDS.companyA, 'Alpha Synthetic Ltd', 'alpha'], ['B', IDS.companyB, 'Beta Synthetic Ltd', 'beta']] as const) {
        companies[key] = await Company.create({ _id: oid(id), name, slug, tenantId: `tenant-${slug}`, companyEmail: `office@${slug}.isolated.local`, timezone: 'Asia/Kolkata' } as any);
        await Subscription.create({ companyId: companies[key]._id, planId: enterprise._id, status: 'ACTIVE', startedAt: inDays(-30), currentPeriodStart: inDays(-30), currentPeriodEnd: inDays(335) } as any);
    }

    const people: Record<string, Person> = {};
    for (const [company, list] of [['A', PEOPLE_A], ['B', PEOPLE_B]] as const) {
        for (const [key, name, roleName, memberType] of list) {
            const email = emailOf(key, company);
            const user: any = await User.create({ name, email, password, role: roleIds.get(roleName), companyId: companies[company]._id, isEmailVerified: true } as any);
            let companyMemberId: string | null = null;
            if (memberType) {
                const cm: any = await CompanyMember.create({
                    companyId: companies[company]._id, userId: user._id, memberType, roleId: new Types.ObjectId(), designationId: new Types.ObjectId(),
                    status: key === 'suspendedMember' ? 'SUSPENDED' : 'ACTIVE',
                } as any);
                companyMemberId = String(cm._id);
            }
            people[key] = { key, name, email, userId: String(user._id), companyMemberId, company, role: roleName, memberType };
        }
    }
    await Company.updateOne({ _id: companies.A._id }, { $set: { adminId: oid(people.admin.userId) } });
    await Company.updateOne({ _id: companies.B._id }, { $set: { adminId: oid(people.bAdmin.userId) } });
    for (const key of ['managerMaya', 'managerMohan']) {
        await ManagerPermission.create({ companyId: companies.A._id, managerId: oid(people[key].userId), permissions: [...DEFAULT_MANAGER_PERMISSIONS], grantedBy: oid(people.admin.userId), updatedBy: oid(people.admin.userId) } as any);
    }

    // Projects and tasks (company A: one confidential); company B has its own.
    const adminA = oid(people.admin.userId);
    const project = async (company: 'A' | 'B', name: string, confidential: boolean, team: string[], clients: string[] = []) => {
        const createdBy = company === 'A' ? adminA : oid(people.bAdmin.userId);
        const p: any = await projects.Project.create({ companyId: companies[company]._id, name, type: 'New', priority: 'Medium', startDate: inDays(-10), endDate: inDays(60), createdById: createdBy } as any);
        await projects.ProjectSettings.create({ projectId: p._id, isConfidential: confidential, isVisibleToAll: false } as any);
        for (const k of team) await projects.ProjectTeamMember.create({ projectId: p._id, userId: oid(people[k].userId), addedById: createdBy } as any);
        for (const k of clients) await projects.ProjectClient.create({ projectId: p._id, userId: oid(people[k].userId), addedById: createdBy } as any);
        return String(p._id);
    };
    const projectIds = {
        portal: await project('A', 'Customer Portal', false, ['feLead', 'feMember', 'beLead', 'beMember', 'multi'], ['clientClara']),
        mobileApp: await project('A', 'Mobile App Relaunch', false, ['mobileLead', 'mobileMember'], ['clientColin']),
        hiring: await project('A', 'Hiring Drive 2027', false, ['recLead', 'recMember']),
        payroll: await project('A', 'Payroll Migration (Confidential)', true, ['hrHead']),
        campaign: await project('A', 'Spring Campaign', false, ['digitalHead', 'digitalMember', 'multi']),
        beta: await project('B', 'Beta Internal Tool', false, ['bEmployee', 'bLead']),
    };
    const statusA: any = await Status.create({ companyId: companies.A._id, name: 'Open', orderIndex: 0, isMaster: true, createdBy: adminA } as any);
    await Status.create({ companyId: companies.A._id, name: 'Done', orderIndex: 9, isMaster: true, createdBy: adminA } as any);
    const statusB: any = await Status.create({ companyId: companies.B._id, name: 'Open', orderIndex: 0, isMaster: true, createdBy: oid(people.bAdmin.userId) } as any);
    const taskIds: Record<string, string> = {};
    for (const [key, projectKey, title, assignee, company] of [
        ['login', 'portal', 'Build the login screen', 'feMember', 'A'],
        ['api', 'portal', 'Design the orders API', 'beMember', 'A'],
        ['push', 'mobileApp', 'Add push notifications', 'mobileMember', 'A'],
        ['screening', 'hiring', 'Screen applicants', 'recMember', 'A'],
        ['payslips', 'payroll', 'Verify payslips', 'hrHead', 'A'],
        ['banners', 'campaign', 'Design campaign banners', 'digitalMember', 'A'],
        ['betaTask', 'beta', 'Beta setup', 'bEmployee', 'B'],
    ] as const) {
        const t: any = await Task.create({
            companyId: companies[company]._id, projectId: oid((projectIds as any)[projectKey]), title, statusId: (company === 'A' ? statusA : statusB)._id,
            createdBy: company === 'A' ? adminA : oid(people.bAdmin.userId), assignedToId: oid(people[assignee].userId),
        } as any);
        taskIds[key] = String(t._id);
    }

    // A legacy team with no department (Teams Without Department / mapping, scenario 17).
    const legacy: any = await Team.create({ companyId: companies.A._id, name: 'Legacy Support Squad', leadId: null, memberIds: [oid(people.legacyMember.userId)], projectIds: [], createdBy: adminA } as any);

    // Company B: its own structure (its foundation is off, so through the models).
    const bDept: any = await Department.create({ companyId: companies.B._id, name: 'Beta Operations', normalizedName: 'beta operations', code: 'BOPS', normalizedCode: 'BOPS', parentDepartmentId: null, status: 'ACTIVE', sortOrder: 0, createdBy: oid(people.bAdmin.userId) } as any);
    await DepartmentMembership.create({ companyId: companies.B._id, departmentId: bDept._id, companyMemberId: oid(people.bLead.companyMemberId!), organizationalPosition: 'HEAD', isPrimary: true, assignedBy: oid(people.bAdmin.userId) } as any);
    await DepartmentMembership.create({ companyId: companies.B._id, departmentId: bDept._id, companyMemberId: oid(people.bEmployee.companyMemberId!), organizationalPosition: 'MEMBER', isPrimary: true, assignedBy: oid(people.bAdmin.userId) } as any);
    const bTeam: any = await Team.create({ companyId: companies.B._id, name: 'Beta Support', organizationDepartmentId: bDept._id, leadId: oid(people.bLead.userId), memberIds: [oid(people.bEmployee.userId)], projectIds: [oid(projectIds.beta)], createdBy: oid(people.bAdmin.userId) } as any);

    fs.writeFileSync(SEED_FILE, JSON.stringify({
        password: PASSWORD, companies: { A: IDS.companyA, B: IDS.companyB }, people, projects: projectIds, tasks: taskIds,
        teams: { legacy: String(legacy._id), bSupport: String(bTeam._id) }, departments: { bOperations: String(bDept._id) },
    }, null, 2));
    log(`base: ${Object.keys(people).length} people, ${Object.keys(projectIds).length} projects, ${Object.keys(taskIds).length} tasks`);
    await mongoose.disconnect();
}

// ── organization (through the API) ──────────────────────────────────────────
async function organization() {
    const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
    const people: Record<string, Person> = seed.people;
    const cm = (k: string) => people[k].companyMemberId!;

    const login = async (key: string) => {
        const res = await fetch(`${API_URL}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: people[key].email, password: PASSWORD }) });
        const body: any = await res.json();
        if (!res.ok || !body?.data?.accessToken) throw new Error(`login ${key}: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
        return body.data.accessToken as string;
    };
    const token = await login('admin');
    const call = async (method: string, p: string, body?: object, expect: number[] = [200, 201], as = token) => {
        const res = await fetch(`${API_URL}/v1${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` }, body: body ? JSON.stringify(body) : undefined });
        const json: any = await res.json().catch(() => ({}));
        if (!expect.includes(res.status)) throw new Error(`${method} ${p}: ${res.status} ${JSON.stringify(json).slice(0, 500)}`);
        return json.data;
    };

    // Departments and sub-departments
    const dept = async (name: string, code: string, parentDepartmentId: string | null = null, description?: string) =>
        (await call('POST', '/departments', { name, code, ...(parentDepartmentId ? { parentDepartmentId } : {}), ...(description ? { description } : {}) })).department.id as string;
    const d: Record<string, string> = {};
    d.engineering = await dept('Engineering', 'ENG', null, 'Product engineering');
    d.hr = await dept('Human Resources', 'HR', null, 'People operations');
    d.marketing = await dept('Marketing', 'MKT', null, 'Brand and growth');
    d.platform = await dept('Platform', 'ENG-PLT', d.engineering, 'Shared platform services');
    d.digital = await dept('Digital Marketing', 'MKT-DIG', d.marketing, 'Online channels');
    log('departments created');

    // Department memberships (primary), the multi-department employee, then leadership
    const change = async (c: object) => {
        const p = await call('POST', '/organization-memberships/changes/preview', { change: c });
        return call('POST', '/organization-memberships/changes', { change: c, basis: p.basis, confirm: true, reason: 'Synthetic organization' });
    };
    const seat: Record<string, string[]> = {
        engineering: ['engHead', 'engAssistant', 'feLead', 'feOperator', 'feMember', 'beLead', 'beOperator', 'beMember', 'mobileLead', 'mobileMember', 'suspendedSeat'],
        platform: ['platformHead'],
        hr: ['hrHead', 'hrAssistant', 'recLead', 'recMember'],
        marketing: ['mktHead'],
        digital: ['digitalHead', 'digitalMember'],
    };
    for (const [deptKey, keys] of Object.entries(seat)) for (const k of keys) await change({ kind: 'ADD', companyMemberId: cm(k), departments: [{ departmentId: d[deptKey], primary: true }] });
    await change({ kind: 'ADD', companyMemberId: cm('multi'), departments: [{ departmentId: d.engineering, primary: true }, { departmentId: d.marketing }] });
    const leadership = async (deptKey: string) => (await call('GET', `/departments/${d[deptKey]}/leadership`)).leadership;
    for (const [deptKey, head, assistant] of [['engineering', 'engHead', 'engAssistant'], ['hr', 'hrHead', 'hrAssistant'], ['marketing', 'mktHead', 'multi'], ['platform', 'platformHead', null], ['digital', 'digitalHead', null]] as const) {
        const before = await leadership(deptKey);
        await call('POST', `/departments/${d[deptKey]}/leadership/head`, { companyMemberId: cm(head), leadershipVersion: before?.leadershipVersion ?? 0, reason: 'Synthetic organization' });
        if (assistant) {
            const now = await leadership(deptKey);
            await call('POST', `/departments/${d[deptKey]}/leadership/assistants`, { companyMemberId: cm(assistant), leadershipVersion: now?.leadershipVersion ?? 1, reason: 'Synthetic organization' });
        }
    }
    log('memberships and leadership assigned');

    // Teams (department-first), with leads, operators, members and projects
    const team = async (name: string, deptKey: string, lead: string, operators: string[], members: string[], projects: string[], subDeptKey?: string) =>
        (await call('POST', '/teams/org', {
            name, departmentId: d[deptKey], ...(subDeptKey ? { subDepartmentId: d[subDeptKey] } : {}),
            leadCompanyMemberId: cm(lead), operatorCompanyMemberIds: operators.map(cm), memberCompanyMemberIds: members.map(cm), projectIds: projects.map((p) => seed.projects[p]),
        }));
    const idOf = (t: any) => String(t?.team?.id ?? t?.id ?? t?.team?._id);
    const teams: Record<string, string> = { ...seed.teams };
    teams.frontend = idOf(await team('Frontend Team', 'engineering', 'feLead', ['feOperator'], ['feMember', 'multi'], ['portal']));
    teams.backend = idOf(await team('Backend Team', 'engineering', 'beLead', ['beOperator'], ['beMember'], ['portal']));
    teams.mobile = idOf(await team('Mobile Team', 'engineering', 'mobileLead', [], ['mobileMember'], ['mobileApp']));
    teams.recruitment = idOf(await team('Recruitment Team', 'hr', 'recLead', [], ['recMember'], ['hiring']));
    teams.digital = idOf(await team('Digital Marketing Team', 'marketing', 'digitalHead', [], ['digitalMember'], ['campaign'], 'digital'));
    log('teams created');

    // Suspend one membership (Sue), after her team-free seat exists
    const sue = await call('GET', `/organization-memberships/members/${cm('suspendedSeat')}`);
    if (!sue?.primary?.id) throw new Error('the membership to suspend was not found');
    await change({ kind: 'SUSPEND', companyMemberId: cm('suspendedSeat'), membershipId: String(sue.primary.id), resolution: { teams: 'KEEP', replacementPrimaryMembershipId: null } });
    log('membership suspended');

    // Permission policies: published (Engineering task policy, Frontend team, team-lead position) and a draft
    const publish = async (target: object, rules: object[]) => {
        const existing = await call('GET', '/organization-permissions/policy?' + new URLSearchParams(target as any).toString());
        const saved = await call('PUT', '/organization-permissions/policy/draft', { target, rules, draftVersion: existing?.draft?.draftVersion ?? null, reason: 'Synthetic organization' });
        const preview = await call('POST', '/organization-permissions/policy/preview', { target });
        return call('POST', '/organization-permissions/policy/publish', { target, draftVersion: saved.draftVersion, companyRevision: preview.basis.companyRevision, confirm: true, reason: 'Synthetic organization' });
    };
    await publish({ targetType: 'DEPARTMENT', targetId: d.engineering }, [{ permission: 'TASK_UPDATE', state: 'ALLOW', scope: 'DEPARTMENT' }, { permission: 'TASK_CREATE', state: 'ALLOW', scope: 'TEAM' }]);
    await publish({ targetType: 'TEAM', targetId: teams.frontend }, [{ permission: 'TASK_ASSIGN', state: 'ALLOW', scope: 'TEAM' }]);
    await publish({ targetType: 'ORGANIZATION_POSITION', position: 'TEAM_LEAD' }, [{ permission: 'PROJECT_UPDATE', state: 'ALLOW', scope: 'TEAM' }]);
    await call('PUT', '/organization-permissions/policy/draft', { target: { targetType: 'DEPARTMENT', targetId: d.marketing }, rules: [{ permission: 'TASK_DELETE', state: 'DENY' }], draftVersion: null, reason: 'Draft for review' });
    log('policies published and one draft saved');

    // Delegations: active (activated by a sweep), scheduled, expired
    const delegable: string[] = (await call('GET', '/organization-delegations/delegable-permissions'))?.permissions?.map((p: any) => p.key ?? p) ?? [];
    const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
    const delegate = async (over: object) => call('POST', '/organization-delegations', { delegation: {
        type: 'ACTING_DEPARTMENT_HEAD', sourceCompanyMemberId: cm('engHead'), delegateCompanyMemberId: cm('engAssistant'), departmentId: d.engineering,
        permissions: delegable.slice(0, 2), reason: 'Annual leave cover', ...over,
    } });
    const idOfDelegation = (x: any) => String(x?.delegation?.id ?? x?.id);
    const active = idOfDelegation(await delegate({ startAt: inMin(1), endAt: inMin(14 * 24 * 60) }));
    const expired = idOfDelegation(await delegate({ type: 'ACTING_DEPARTMENT_HEAD', sourceCompanyMemberId: cm('hrHead'), delegateCompanyMemberId: cm('hrAssistant'), departmentId: d.hr, startAt: inMin(1), endAt: inMin(2), reason: 'Training day' }));
    const scheduled = idOfDelegation(await delegate({ type: 'ACTING_DEPARTMENT_HEAD', sourceCompanyMemberId: cm('mktHead'), delegateCompanyMemberId: cm('multi'), departmentId: d.marketing, startAt: inMin(5 * 24 * 60), endAt: inMin(12 * 24 * 60), reason: 'Conference travel' }));
    // Background jobs are off in the isolated environment: run the real sweep once with a clock 3 minutes
    // ahead, which activates the first two and expires the second (the scheduled one stays scheduled).
    await mongoose.connect(process.env.MONGODB_URI!, { autoIndex: false });
    const { DelegationScheduler } = await import('../../src/modules/organization/delegations/delegation.scheduler');
    const swept1 = await DelegationScheduler.sweep(new Date(Date.now() + 90_000));
    const swept2 = await DelegationScheduler.sweep(new Date(Date.now() + 180_000));
    log(`delegations: sweep ${JSON.stringify(swept1)} then ${JSON.stringify(swept2)}`);

    // Approval workflows: multi-level membership approvals (Engineering head then HR head), team creation for non-admins
    const workflowMembership = await call('POST', '/organization-approvals/workflows', { workflow: {
        name: 'Secondary department approval', requestType: 'SECONDARY_DEPARTMENT', enabled: true, requireForCompanyAdmins: true,
        stages: [
            { key: 'department', name: 'Department head', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: cm('engHead') }], strategy: 'ANY_ONE' },
            { key: 'hr', name: 'HR review', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: cm('hrHead') }], strategy: 'ANY_ONE' },
        ],
    } });
    const workflowTeams = await call('POST', '/organization-approvals/workflows', { workflow: {
        name: 'Team creation review', requestType: 'TEAM_CREATION', enabled: true, requireForCompanyAdmins: false,
        stages: [{ key: 'review', name: 'Engineering head review', approvers: [{ type: 'EXPLICIT_EMPLOYEE', companyMemberId: cm('engHead') }], strategy: 'ANY_ONE' }],
    } });
    // Pending requests: two secondary-department additions awaiting the first stage.
    const requestFor = async (k: string, deptKey: string, reason: string) => {
        const c = { kind: 'ADD', companyMemberId: cm(k), departments: [{ departmentId: d[deptKey] }] };
        const p = await call('POST', '/organization-memberships/changes/preview', { change: c });
        return call('POST', '/organization-approvals/requests', { operation: { membership: c }, basis: p.basis, reason });
    };
    const requests = {
        mobileToMarketing: String((await requestFor('mobileMember', 'marketing', 'Supports the app launch campaign'))?.request?.id ?? ''),
        recruiterToEngineering: String((await requestFor('recMember', 'engineering', 'Technical hiring support'))?.request?.id ?? ''),
    };
    log('workflows and pending requests created');
    await mongoose.disconnect();

    fs.writeFileSync(SEED_FILE, JSON.stringify({
        ...seed, departments: { ...seed.departments, ...d }, teams, delegations: { active, expired, scheduled },
        workflows: { membership: workflowMembership?.id, teams: workflowTeams?.id }, requests,
    }, null, 2));
    log('organization seeded');
}

const phase = process.argv[2];
(phase === 'base' ? base() : phase === 'organization' ? organization() : Promise.reject(new Error('phase must be base or organization')))
    .then(() => process.exit(0))
    .catch((e) => { console.error('[seed] failed:', e?.message ?? e); process.exit(1); });
