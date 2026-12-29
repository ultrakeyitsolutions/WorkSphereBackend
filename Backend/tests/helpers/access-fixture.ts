/**
 * Two small companies with one person per kind of access, built in the isolated
 * database and exercised through the real Express app.
 *
 * Application modules are imported inside the functions: they must load only
 * after startIsolatedDatabase() has set the configuration.
 */
import type { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { assertLocalUri, startIsolatedDatabase } from './isolated-database';

export const PASSWORD = 'Baseline-Only-Passw0rd!';

export type ActorName =
    | 'admin'            // COMPANY_ADMIN of company A
    | 'roleManager'      // system role MANAGER + typed Manager (what "change role" produces)
    | 'invitedManager'   // system role User + typed Manager (what an invitation or "promote" produces)
    | 'workspaceManager' // as invitedManager, with the Manager Workspace module granted
    | 'teamLead'         // leads a team linked to the project
    | 'member'           // on the project
    | 'client'           // client of the project
    | 'outsider'         // employee of company A, not on the project
    | 'otherAdmin';      // COMPANY_ADMIN of company B who is only an employee in company A

export interface Actor { userId: string; email: string; role: string; token: string }
export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

export async function createAccessFixture() {
    const database = await startIsolatedDatabase();
    const started = { stop: database.stop };
    try {
        return await build(database.uri, started);
    } catch (error) {
        await mongoose.disconnect().catch(() => {});
        await started.stop();
        throw error;
    }
}

async function build(uri: string, database: { stop: () => Promise<void> }) {
    assertLocalUri(uri);
    const app: Express = (await import('../../src/app')).default;
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

    const { seedPermissions } = await import('../../src/database/seeds/seed-permissions');
    const { seedRoles } = await import('../../src/database/seeds/seed-roles');
    const { seedFeatures } = await import('../../src/database/seeds/seed-features');
    const { seedPlans } = await import('../../src/database/seeds/seed-plans');
    const { Role } = await import('../../src/modules/roles/role.model');
    const { Permission } = await import('../../src/modules/permissions/permission.model');
    const { User } = await import('../../src/modules/users/user.model');
    const { Company } = await import('../../src/modules/super-admin/companies/company.model');
    const { Plan } = await import('../../src/modules/super-admin/plans/plans.model');
    const { Subscription } = await import('../../src/modules/super-admin/subscriptions/subscription.model');
    const { CompanyMember } = await import('../../src/modules/companyadmin/invitations/company-member.model');
    const { CompanyModuleAccess } = await import('../../src/modules/companyadmin/module-access/module-access.model');
    const { ManagerPermission } = await import('../../src/modules/manager/models/manager-permission.model');
    const { DEFAULT_MANAGER_PERMISSIONS } = await import('../../src/modules/manager/constants/manager.constants');
    const { Team } = await import('../../src/modules/teams/team.model');
    const { Task } = await import('../../src/modules/tasks/task.model');
    const { Status } = await import('../../src/modules/tasks/status.model');
    const { StatusUpdate } = await import('../../src/modules/status-updates/status-update.model');
    const projects = await import('../../src/modules/companyadmin/projects/project.model');
    const { generateAccessToken } = await import('../../src/utils/tokens');
    const { hashPassword } = await import('../../src/utils/password');

    await seedPermissions();
    await seedRoles();
    await seedFeatures();
    await seedPlans();

    const password = await hashPassword(PASSWORD);
    const roleIds = new Map((await Role.find({})).map((role) => [role.name, role._id]));
    const enterprise = await Plan.findOne({ code: 'ENTERPRISE' });

    // ── Companies ─────────────────────────────────────────────────────────────
    const createCompany = async (slug: string) => {
        const company = await Company.create({ name: `Test ${slug}`, slug, tenantId: `tenant-${slug}`, companyEmail: `office@${slug}.example` });
        await Subscription.create({
            companyId: company._id, planId: enterprise!._id, status: 'ACTIVE',
            startedAt: inDays(-1), currentPeriodStart: inDays(-1), currentPeriodEnd: inDays(300),
        } as any);
        return company;
    };
    const companyA = await createCompany('access-a');
    const companyB = await createCompany('access-b');
    const companyId = String(companyA._id);

    // ── People ────────────────────────────────────────────────────────────────
    const createUser = async (name: string, roleName: string, home: Types.ObjectId) =>
        User.create({ name, email: `${name.toLowerCase()}@access.example`, password, role: roleIds.get(roleName), companyId: home } as any);
    const joinCompany = (company: Types.ObjectId, userId: Types.ObjectId, memberType: string) =>
        CompanyMember.create({ companyId: company, userId, memberType, roleId: new Types.ObjectId(), designationId: new Types.ObjectId() } as any);
    const tokenFor = (user: any, roleName: string, company: any) => generateAccessToken({
        userId: String(user._id), email: user.email, role: roleName,
        companyId: String(company._id), tenantId: company.tenantId, tenantSlug: company.slug,
    });

    const actors = {} as Record<ActorName, Actor>;
    const addActor = async (name: ActorName, roleName: string, memberType: string | null, home = companyA) => {
        const user: any = await createUser(name, roleName, home._id as Types.ObjectId);
        if (memberType) await joinCompany(companyA._id as Types.ObjectId, user._id, memberType);
        // Same claims as AuthService.generateAuthSessionResponse: the global role, the company signed in to.
        actors[name] = { userId: String(user._id), email: user.email, role: roleName, token: tokenFor(user, roleName, companyA) };
    };
    await addActor('admin', 'COMPANY_ADMIN', null);
    await addActor('roleManager', 'MANAGER', 'MANAGER');
    await addActor('invitedManager', 'User', 'MANAGER');
    await addActor('workspaceManager', 'User', 'MANAGER');
    await addActor('teamLead', 'User', 'EMPLOYEE');
    await addActor('member', 'User', 'EMPLOYEE');
    await addActor('client', 'User', 'CLIENT');
    await addActor('outsider', 'User', 'EMPLOYEE');
    await addActor('otherAdmin', 'COMPANY_ADMIN', 'EMPLOYEE', companyB);
    await Company.updateOne({ _id: companyA._id }, { $set: { adminId: actors.admin.userId } });
    await Company.updateOne({ _id: companyB._id }, { $set: { adminId: actors.otherAdmin.userId } });

    const oid = (id: string) => new Types.ObjectId(id);
    for (const name of ['roleManager', 'invitedManager', 'workspaceManager'] as const) {
        await ManagerPermission.create({
            companyId: companyA._id, managerId: oid(actors[name].userId), permissions: [...DEFAULT_MANAGER_PERMISSIONS],
            grantedBy: oid(actors.admin.userId), updatedBy: oid(actors.admin.userId),
        } as any);
    }
    // Status updates are off by default; on here, so the endpoints' own checks are what is measured.
    await CompanyModuleAccess.create({
        companyId: companyA._id,
        globalSettings: { 'status-updates': true },
        employeeOverrides: [{ employeeId: oid(actors.workspaceManager.userId), overrides: { manager: 'ENABLED' } }],
    } as any);

    // ── Resources (created fresh per check, so one result never affects another) ─
    const team = await Team.create({
        companyId: companyA._id, name: 'Delivery', leadId: oid(actors.teamLead.userId), memberIds: [], projectIds: [],
        createdBy: oid(actors.admin.userId),
    } as any);
    let sequence = 0;
    const createProject = async (options: { confidential?: boolean; visibleToAll?: boolean; createdBy?: string; company?: any } = {}) => {
        const company = options.company ?? companyA;
        const addedById = oid(actors.admin.userId);
        const project = await projects.Project.create({
            companyId: company._id, name: `Project ${++sequence}`, type: 'New', priority: 'Medium',
            startDate: inDays(-1), endDate: inDays(30), createdById: oid(options.createdBy ?? actors.admin.userId),
        } as any);
        await projects.ProjectSettings.create({
            projectId: project._id, isConfidential: !!options.confidential, isVisibleToAll: !!options.visibleToAll,
        } as any);
        if (company === companyA) {
            await projects.ProjectTeamMember.create({ projectId: project._id, userId: oid(actors.member.userId), addedById } as any);
            await projects.ProjectClient.create({ projectId: project._id, userId: oid(actors.client.userId), addedById } as any);
            await Team.updateOne({ _id: team._id }, { $addToSet: { projectIds: project._id } });
        }
        return String(project._id);
    };
    const openStatus = await Status.create({ companyId: companyA._id, name: 'Open', orderIndex: 0, isMaster: true, createdBy: oid(actors.admin.userId) } as any);
    await Status.create({ companyId: companyA._id, name: 'Cancelled', orderIndex: 9, isMaster: true, createdBy: oid(actors.admin.userId) } as any);
    const createTask = async (projectId: string, assignedTo?: string) => String((await Task.create({
        companyId: companyA._id, projectId: oid(projectId), title: `Task ${++sequence}`, statusId: openStatus._id,
        createdBy: oid(actors.admin.userId), ...(assignedTo ? { assignedToId: oid(assignedTo) } : {}),
    } as any))._id);
    const createStatusUpdate = async (employeeId: string) => String((await StatusUpdate.create({
        companyId: companyA._id, employeeId: oid(employeeId), date: `2026-01-${String((++sequence % 28) + 1).padStart(2, '0')}`, todayWork: 'Baseline entry',
    } as any))._id);

    const send = (token: string | null, method: Method, path: string, body?: object) => {
        const call = request(app)[method](`/api/v1${path}`);
        if (token) call.set('Authorization', `Bearer ${token}`);
        return body ? call.send(body) : call;
    };

    return {
        app, actors, companyId, companyA, companyB, teamId: String(team._id),
        models: { User, Role, Permission, CompanyMember, CompanyModuleAccess, ManagerPermission, Task, Status, ...projects },
        createProject, createTask, createStatusUpdate, tokenFor,
        as: (actor: ActorName, method: Method, path: string, body?: object) => send(actors[actor].token, method, path, body),
        send,
        stop: async () => {
            // Notifications and audit entries are written after the response.
            await new Promise((resolve) => setTimeout(resolve, 300));
            await mongoose.disconnect();
            await database.stop();
        },
    };
}

export type AccessFixture = Awaited<ReturnType<typeof createAccessFixture>>;
