/**
 * Resource policies of the centralized access engine (PR 8E).
 *
 * One entry per business domain. An entry documents how the domain is authorized today and, for
 * the actions the engine can answer, evaluates them by calling the domain's own service in the
 * order of the evaluation flow (tenant → membership → plan → company feature → module → manager
 * identity → role and permissions → grants → assignment level → relationship → resource rules →
 * confidentiality). Only the checks that apply to the operation run.
 *
 * A decision governed by a correction rule follows that rule's mode: when the rule is off or in
 * shadow the policy answers what the endpoint decides today, so the engine can never switch on a
 * rule that is off.
 *
 * Loaded lazily by AccessControlService (it imports the domain services, which import much else).
 */
import { Types } from 'mongoose';
import { Project } from '../companyadmin/projects/project.model';
import { ProjectService } from '../companyadmin/projects/project.service';
import { EntitlementService } from '../../services/entitlement.service';
import { isCompanyAdminRole } from '../deletion-log/deletion-log.service';
import { AccessControlService } from './access-control.service';
import { AdminAccessService } from './admin-access.service';
import { switchesOn, switchOf } from './access-switches';
import { ProjectAccessService, PROJECT_PERMISSIONS } from './project-access.service';
import { TaskAccessService, TaskAction } from './task-access.service';
import { decideManagerAct, MANAGER_PERMISSIONS_RULE } from './manager-permission-gate';
import { MEMBER_PERMISSIONS_RULE } from './member-permission.service';
import { getRuleMode } from './access-rules';
import { allow, deny, fromManagerRefusal } from './access-decision';
import type {
    AccessAction,
    AccessDecision,
    AccessRequest,
    AccessResourceType,
    AccessSubject,
    AccessTraceStep,
    DecisionLayer,
    ResourcePolicy,
} from './access.types';
import { MANAGER_PERMISSIONS } from '../manager/constants/manager.constants';
import { CompanyActorService } from './actor.service';
import { EscalationAccess } from '../escalation/services/EscalationAccess';
import { TaskTemplate } from '../tasks/task-template.model';
import { Team } from '../teams/team.model';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Collects the trace of one evaluation and stops at the first refusal. */
class Evaluation {
    readonly trace: AccessTraceStep[] = [];
    constructor(readonly request: AccessRequest, readonly policy: string) {}

    pass(layer: DecisionLayer, detail?: string): void {
        this.trace.push({ layer, outcome: 'PASS', detail });
    }

    /** Adds a step from a layer decision; returns the refusal to return, or null to continue. */
    step(decision: AccessDecision): AccessDecision | null {
        this.trace.push({ layer: decision.layer, outcome: decision.allowed ? 'PASS' : 'FAIL', reason: decision.allowed ? undefined : decision.reason });
        return decision.allowed ? null : { ...decision, policy: this.policy, trace: this.trace };
    }

    allow(layer: DecisionLayer, fields: Partial<AccessDecision> = {}): AccessDecision {
        this.trace.push({ layer, outcome: 'PASS' });
        return { ...allow({ layer, policy: this.policy }), ...fields, trace: this.trace };
    }

    deny(reason: AccessDecision['reason'], layer: DecisionLayer, fields: Partial<AccessDecision> = {}): AccessDecision {
        this.trace.push({ layer, outcome: 'FAIL', reason });
        return { ...deny(reason, { layer, policy: this.policy }), ...fields, trace: this.trace };
    }
}

const callerOf = (subject: AccessSubject) => ({ userId: subject.userId, companyId: subject.companyId, role: subject.role });

/** Module Access layer (plan, company toggle, member override), as requireModuleAccess. */
async function moduleLayer(evaluation: Evaluation, moduleKey: string | undefined): Promise<AccessDecision | null> {
    if (!moduleKey) return null;
    return evaluation.step(await AccessControlService.decideModule(callerOf(evaluation.request.subject), moduleKey));
}

/** Route permission layer, as authorizePermissions. */
async function permissionLayer(evaluation: Evaluation, permissions: string[]): Promise<AccessDecision | null> {
    return evaluation.step(await AccessControlService.decidePermissions(callerOf(evaluation.request.subject), permissions));
}

/** Manager Workspace layer (plan, toggle, grant, suspension, identity), as requireManagerWorkspace. */
async function workspaceLayer(evaluation: Evaluation) {
    const decision = await AccessControlService.decideManagerWorkspace(callerOf(evaluation.request.subject), undefined, { observeOnly: true });
    return { refusal: evaluation.step(decision), scope: decision.managerScope };
}

const loadProject = async (companyId: string, projectId?: string) => {
    if (!projectId || !Types.ObjectId.isValid(projectId)) return null;
    return Project.findOne({ _id: projectId, companyId, isDeleted: { $ne: true } }).select('createdById companyId').lean() as Promise<any>;
};

// ── Policies ──────────────────────────────────────────────────────────────────

const PROJECT_ACTIONS: Partial<Record<AccessAction, 'EDIT' | 'MANAGE' | 'DELETE'>> = { EDIT: 'EDIT', MANAGE: 'MANAGE', DELETE: 'DELETE' };

async function evaluateProject(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'PROJECT');
    const { subject } = request;
    const refusedByModule = await moduleLayer(evaluation, 'projects');
    if (refusedByModule) return refusedByModule;
    const mode = ProjectAccessService.mode();
    const ruled = { rule: 'project-write', rolloutMode: mode, source: 'ProjectAccessService' };

    if (request.action === 'CREATE') {
        const refused = await permissionLayer(evaluation, [PROJECT_PERMISSIONS.CREATE]);
        if (refused) return { ...refused, ...ruled };
        if (mode !== 'enforce') return evaluation.allow('PERMISSION', { ...ruled, permission: PROJECT_PERMISSIONS.CREATE });
        const actor = await ProjectAccessService.actor(subject);
        return ProjectAccessService.canCreate(actor)
            ? evaluation.allow('PERMISSION', { ...ruled, permission: PROJECT_PERMISSIONS.CREATE })
            : evaluation.deny('CLIENT_NEEDS_EXPLICIT_GRANT', 'GRANT', { ...ruled, permission: PROJECT_PERMISSIONS.CREATE });
    }

    const project = (request.context?.resource as any) ?? await loadProject(subject.companyId, request.resourceId);
    if (!project || String(project.companyId ?? subject.companyId) !== subject.companyId) {
        return evaluation.deny('RESOURCE_NOT_FOUND', 'TENANT', ruled);
    }
    evaluation.pass('TENANT');

    if (request.action === 'VIEW') {
        const sees = await ProjectService.canAccessProject(subject.companyId, subject.userId, String(project._id));
        return sees ? evaluation.allow('RELATIONSHIP', { source: 'ProjectService.canAccessProject' })
            : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP', { source: 'ProjectService.canAccessProject' });
    }

    const action = PROJECT_ACTIONS[request.action];
    if (!action) return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE', ruled);
    // The edit and manage routes carry authorizePermissions('PROJECT_UPDATE'); delete has none.
    if (action !== 'DELETE') {
        const refused = await permissionLayer(evaluation, [PROJECT_PERMISSIONS.UPDATE]);
        if (refused) return { ...refused, ...ruled };
    }
    if (mode !== 'enforce') {
        if (await switchesOn(subject.companyId)) {
            // Off for this person (the company's On / Off switches), as the endpoint refuses it.
            const state = switchOf(await ProjectAccessService.actor(subject), action === 'DELETE' ? PROJECT_PERMISSIONS.DELETE : PROJECT_PERMISSIONS.UPDATE);
            if (state === 'OFF') return evaluation.deny('MISSING_PERMISSION', 'PERMISSION', ruled);
        }
        // What the endpoint decides today.
        const today = action === 'DELETE'
            ? isCompanyAdminRole(subject.role) || String(project.createdById) === subject.userId
            : await ProjectService.canUserEditProject(subject.companyId, subject.userId, String(project._id), subject.role);
        return today ? evaluation.allow('RESOURCE', ruled) : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RESOURCE', ruled);
    }
    const actor = await ProjectAccessService.actor(subject);
    const relations = await ProjectAccessService.relationsFor(actor, [project._id]);
    if (ProjectAccessService.decide(actor, relations, project, action)) return evaluation.allow('RELATIONSHIP', ruled);
    const id = String(project._id);
    const confidentialViaTeam = relations.confidential.has(id) && relations.teamLinked.has(id)
        && !relations.member.has(id) && !relations.client.has(id) && !relations.inCharge.has(id);
    if (confidentialViaTeam) return evaluation.deny('CONFIDENTIAL_PROJECT', 'CONFIDENTIALITY', ruled);
    if (actor.isClient) return evaluation.deny('CLIENT_NEEDS_EXPLICIT_GRANT', 'GRANT', ruled);
    return evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP', ruled);
}

const TASK_ACTIONS: Partial<Record<AccessAction, TaskAction>> = {
    VIEW: 'VIEW', CONTRIBUTE: 'CONTRIBUTE', WORK: 'WORK', EDIT: 'EDIT', ASSIGN: 'ASSIGN', DELETE: 'DELETE', CREATE: 'CREATE', STRUCTURE: 'STRUCTURE',
};

async function evaluateTask(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'TASK');
    const { subject } = request;
    const refusedByModule = await moduleLayer(evaluation, 'tasks');
    if (refusedByModule) return refusedByModule;
    const action = TASK_ACTIONS[request.action];
    if (!action) return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
    const mode = TaskAccessService.mode();
    const ruled = { rule: 'task-write', rolloutMode: mode, source: 'TaskAccessService' };

    // CREATE and STRUCTURE are about a project (resourceId = project id); the rest about a task.
    const target = action === 'CREATE' || action === 'STRUCTURE'
        ? await TaskAccessService.loadProject(request.resourceId)
        : await TaskAccessService.loadTask(request.resourceId);
    const companies = target ? [target.project.companyId, target.task?.companyId].filter(Boolean).map(String) : [];
    if (!target || companies.some((id) => id !== subject.companyId)) return evaluation.deny('RESOURCE_NOT_FOUND', 'TENANT', ruled);
    evaluation.pass('TENANT');

    const sees = await ProjectService.canAccessProject(subject.companyId, subject.userId, String(target.project._id));
    if (action === 'VIEW') {
        return sees ? evaluation.allow('RELATIONSHIP', ruled) : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP', ruled);
    }
    if (action === 'CREATE' && await TaskAccessService.createTurnedOff(subject, target.project)) {
        return evaluation.deny('MISSING_PERMISSION', 'PERMISSION', ruled);
    }
    if (mode !== 'enforce') {
        const switched = ({ EDIT: 'TASK_UPDATE', ASSIGN: 'TASK_ASSIGN', DELETE: 'TASK_DELETE' } as Partial<Record<TaskAction, string>>)[action];
        if (switched && await switchesOn(subject.companyId) && switchOf(await ProjectAccessService.actor(subject), switched) === 'OFF') {
            return evaluation.deny('MISSING_PERMISSION', 'PERMISSION', ruled);
        }
        // What responses report today (TaskAccessService.todayCapabilities): everything but delete.
        const today = action !== 'DELETE' || isCompanyAdminRole(subject.role) || String(target.task?.createdBy ?? '') === subject.userId;
        return today ? evaluation.allow('RESOURCE', ruled) : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RESOURCE', ruled);
    }
    if (!sees) return evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP', ruled);
    const actor = await ProjectAccessService.actor(subject);
    const relations = await ProjectAccessService.relationsFor(actor, [target.project._id]);
    if (TaskAccessService.decide(actor, relations, target, action)) return evaluation.allow('RELATIONSHIP', ruled);
    return actor.isClient
        ? evaluation.deny('CLIENT_NEEDS_EXPLICIT_GRANT', 'GRANT', ruled)
        : evaluation.deny('MISSING_PERMISSION', 'PERMISSION', ruled);
}

/** Quick meetings: module, plan, then QUICK_MEETING_CREATE when its rule is enforced. */
async function evaluateMeeting(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'MEETING');
    const { subject } = request;
    if (request.action !== 'CREATE' || request.permission !== 'QUICK_MEETING_CREATE') {
        // Team and company meeting views stay with meetingManagerAccess (meetings/meeting-manager-access.ts).
        return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
    }
    const refusedByModule = await moduleLayer(evaluation, request.module ?? 'meetings');
    if (refusedByModule) return refusedByModule;

    const limits = await EntitlementService.getQuickMeetingLimits(subject.companyId);
    if (!limits.enabled) return evaluation.deny('PLAN_NOT_INCLUDED', 'ENTITLEMENT', { permission: 'QUICK_MEETING_CREATE' });
    evaluation.pass('ENTITLEMENT');

    const mode = getRuleMode(MEMBER_PERMISSIONS_RULE);
    const ruled = { rule: MEMBER_PERMISSIONS_RULE, rolloutMode: mode, permission: 'QUICK_MEETING_CREATE', source: 'MemberPermissionService' };
    // Off and shadow: the permission is not checked by the endpoints, so it does not refuse here either.
    if (await switchesOn(subject.companyId) && switchOf(await ProjectAccessService.actor(subject as any), 'QUICK_MEETING_CREATE') === 'OFF') {
        return evaluation.deny('MISSING_PERMISSION', 'PERMISSION', ruled);
    }
    if (mode !== 'enforce') return evaluation.allow('PERMISSION', ruled);
    const held = await AccessControlService.decideMemberPermissionHeld(subject, 'QUICK_MEETING_CREATE');
    if (held.allowed) return evaluation.allow('PERMISSION', ruled);
    // Revoked in this company (PR 9: the lists that applied, not the account's).
    const actor = await ProjectAccessService.actor(subject as any);
    const revoked = !!actor.revoked?.has('QUICK_MEETING_CREATE');
    return evaluation.deny(revoked ? 'PERMISSION_REVOKED' : held.reason, held.layer, ruled);
}

/** Company calendar credentials (rule admin-endpoints). */
async function evaluateCalendar(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'CALENDAR');
    const refusedByModule = await moduleLayer(evaluation, 'calendar');
    if (refusedByModule) return refusedByModule;
    if (request.action === 'VIEW') return evaluation.allow('MODULE');
    if (request.action === 'CREATE' && request.permission === 'QUICK_MEETING_CREATE') {
        return evaluateMeeting({ ...request, resourceType: 'MEETING', module: 'calendar' });
    }
    if (request.action !== 'MANAGE') return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
    const ruled = { rule: 'admin-endpoints', rolloutMode: AdminAccessService.mode(), source: 'AdminAccessService.canManageCompanySettings' };
    return (await AdminAccessService.canManageCompanySettings(request.subject))
        ? evaluation.allow('ROLE', ruled)
        : evaluation.deny('INSUFFICIENT_ROLE', 'ROLE', ruled);
}

async function evaluateWorkspace(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'MANAGER_WORKSPACE');
    // Screens also need the company toggle that the routes check in requireCompanyFeature first.
    const feature = await AccessControlService.decideCompanyFeature(callerOf(request.subject), 'enableManagerDashboard', request.subject.role);
    if (request.subject.role.toUpperCase() !== 'SUPER_ADMIN') {
        const refused = evaluation.step(feature);
        if (refused) return refused;
    }
    const { refusal, scope } = await workspaceLayer(evaluation);
    if (refusal) return refusal;
    if (!request.permission) return evaluation.allow('MANAGER_IDENTITY', { rule: 'manager-identity', rolloutMode: getRuleMode('manager-identity') });
    const held = AccessControlService.decideManagerPermission(scope, request.permission);
    return held.allowed ? evaluation.allow('PERMISSION', { permission: request.permission }) : evaluation.deny(held.reason, 'PERMISSION', { permission: request.permission });
}

/** Leave and attendance-correction reviews in the Manager Workspace (rule manager-permissions). */
function reviewPolicy(resourceType: 'LEAVE' | 'ATTENDANCE', moduleKey: string, permission: string, feature?: 'enableAttendanceAdjustments') {
    return async (request: AccessRequest): Promise<AccessDecision> => {
        const evaluation = new Evaluation(request, resourceType);
        if (request.action !== 'REVIEW') return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
        const { refusal, scope } = await workspaceLayer(evaluation);
        if (refusal) return refusal;
        if (feature) {
            const refused = evaluation.step(await AccessControlService.decideCompanyFeature(callerOf(request.subject), feature, request.subject.role));
            if (refused) return refused;
        }
        const refusedByModule = await moduleLayer(evaluation, moduleKey);
        if (refusedByModule) return refusedByModule;
        const mode = getRuleMode(MANAGER_PERMISSIONS_RULE);
        const ruled = { rule: MANAGER_PERMISSIONS_RULE, rolloutMode: mode, permission, source: 'ManagerPermissionGate' };
        if (scope!.isCompanyAdmin || scope!.isSuperAdmin) return evaluation.allow('ROLE', ruled);
        if (mode !== 'enforce') return evaluation.deny('PERMISSION_NOT_ACTIVE', 'PERMISSION', ruled);
        const decision = decideManagerAct(scope!, permission, request.context?.targets ?? {}, { forbidSelf: true });
        if (decision.allowed) return evaluation.allow('ASSIGNMENT_LEVEL', ruled);
        const reason = fromManagerRefusal(decision.reason);
        return evaluation.deny(reason, reason === 'OUT_OF_SCOPE' ? 'ASSIGNMENT_LEVEL' : reason === 'MISSING_PERMISSION' ? 'PERMISSION' : 'MANAGER_IDENTITY', ruled);
    };
}

const reviewAttendance = reviewPolicy('ATTENDANCE', 'attendance', MANAGER_PERMISSIONS.ATTENDANCE_CORRECTIONS_REVIEW, 'enableAttendanceAdjustments');

/** One attendance record: the person's own, any for admins, a manager's people with "Attendance reports". */
async function evaluateAttendance(request: AccessRequest): Promise<AccessDecision> {
    if (request.action !== 'VIEW') return reviewAttendance(request);
    const evaluation = new Evaluation(request, 'ATTENDANCE');
    const { subject } = request;
    const refusedByModule = await moduleLayer(evaluation, 'attendance');
    if (refusedByModule) return refusedByModule;
    if (isCompanyAdminRole(subject.role)) return evaluation.allow('ROLE', { scope: { kind: 'COMPANY' } });
    const people = (request.context?.targets?.employeeIds ?? []).map(String);
    if (people.every((id) => id === subject.userId)) return evaluation.allow('RELATIONSHIP', { scope: { kind: 'SELF' } });

    const refused = (reason: AccessDecision['reason'], layer: DecisionLayer) =>
        evaluation.deny(reason, layer, { http: { status: 403, message: 'You are not authorized to view another employee’s attendance record.' } });
    const { refusal, scope } = await workspaceLayer(evaluation);
    if (refusal) return refused(refusal.reason, refusal.layer);
    if (!scope!.permissions.includes(MANAGER_PERMISSIONS.REPORTS_ATTENDANCE_VIEW)) return refused('MISSING_PERMISSION', 'PERMISSION');
    const reachable = new Set(scope!.allAccessibleEmployeeIds.map(String));
    return people.every((id) => id === subject.userId || reachable.has(id))
        ? evaluation.allow('RELATIONSHIP', { scope: { kind: 'MANAGER_SCOPE' }, source: 'TeamAccessService.resolveScope' })
        : refused('OUT_OF_SCOPE', 'RELATIONSHIP');
}

/** One escalation case (context.resource): admins, the assigned reviewer, or a manager of the person. */
async function evaluateEscalation(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'ESCALATION');
    const { subject } = request;
    const record: any = request.context?.resource;
    if (!record || String(record.companyId) !== subject.companyId) return evaluation.deny('RESOURCE_NOT_FOUND', 'TENANT');
    if (isCompanyAdminRole(subject.role)) return evaluation.allow('ROLE');
    const isOwn = String(record.employeeId?._id ?? record.employeeId) === subject.userId;
    // Nobody decides their own case, even when it was assigned to them.
    if (isOwn) return request.action === 'VIEW' ? evaluation.allow('RELATIONSHIP') : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP');
    return (await EscalationAccess.includes(subject, record))
        ? evaluation.allow('RELATIONSHIP', { source: 'EscalationAccess' })
        : evaluation.deny('OUT_OF_SCOPE', 'RELATIONSHIP', { source: 'EscalationAccess' });
}

/** Changing a shared task template: whoever made it, or an admin. */
async function evaluateTaskTemplate(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'TASK_TEMPLATE');
    const { subject, resourceId } = request;
    const refusedByModule = await moduleLayer(evaluation, 'tasks');
    if (refusedByModule) return refusedByModule;
    if (request.action === 'VIEW') return evaluation.allow('MODULE');
    const template: any = resourceId && Types.ObjectId.isValid(resourceId)
        ? await TaskTemplate.findOne({ _id: resourceId, companyId: subject.companyId, isActive: true }).select('createdBy').lean()
        : null;
    if (!template) return evaluation.deny('RESOURCE_NOT_FOUND', 'TENANT', { http: { status: 404, message: 'Template not found' } });
    if (isCompanyAdminRole(subject.role)) return evaluation.allow('ROLE');
    return String(template.createdBy) === subject.userId
        ? evaluation.allow('RELATIONSHIP')
        : evaluation.deny('NOT_AUTHORIZED_FOR_RESOURCE', 'RELATIONSHIP', { http: { status: 403, message: 'Only the person who created this template, or a company admin, can change it.' } });
}

/** Searching everyone in the company: admins, managers, and people who lead or manage a team. */
async function evaluateDirectory(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'COMPANY_DIRECTORY');
    const { subject } = request;
    if (isCompanyAdminRole(subject.role)) return evaluation.allow('ROLE');
    const actor = await CompanyActorService.resolveById(subject.userId, subject.companyId);
    if (!actor?.hasAccess) return evaluation.deny('NO_MEMBERSHIP', 'MEMBERSHIP');
    if (actor.memberType === 'MANAGER' || actor.role.toUpperCase() === 'MANAGER') return evaluation.allow('ROLE');
    const leads = await Team.exists({
        companyId: subject.companyId, isArchived: { $ne: true }, $or: [{ leadId: subject.userId }, { managerIds: subject.userId }],
    });
    return leads ? evaluation.allow('RELATIONSHIP') : evaluation.deny('INSUFFICIENT_ROLE', 'ROLE');
}

/** Status updates of other people (rule admin-endpoints). */
async function evaluateStatusUpdate(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'STATUS_UPDATE');
    const refusedByModule = await moduleLayer(evaluation, 'status-updates');
    if (refusedByModule) return refusedByModule;
    const mode = AdminAccessService.mode();
    const ruled = { rule: 'admin-endpoints', rolloutMode: mode, source: 'AdminAccessService.reviewScope' };
    if (request.action === 'CREATE') return evaluation.allow('MODULE', { scope: { kind: 'SELF' } });
    if (request.action !== 'VIEW' && request.action !== 'REVIEW') return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
    if (mode !== 'enforce') return evaluation.allow('MODULE', { ...ruled, scope: { kind: 'COMPANY' } });
    const scope = await AdminAccessService.reviewScope(request.subject);
    if (scope.kind === 'company') return evaluation.allow('ROLE', { ...ruled, scope: { kind: 'COMPANY' } });
    if (scope.kind === 'team') return evaluation.allow('RELATIONSHIP', { ...ruled, scope: { kind: 'MANAGER_SCOPE' } });
    const reason = scope.reason === 'MANAGER_SUSPENDED' ? 'SUSPENDED' : scope.reason === 'MISSING_PERMISSION' ? 'MISSING_PERMISSION'
        : scope.reason === 'NO_ACCESS_TO_COMPANY' ? 'NO_MEMBERSHIP' : 'INSUFFICIENT_ROLE';
    return evaluation.deny(reason, 'ROLE', ruled);
}

/** A team, for a manager (scope) or a Company Admin. */
async function evaluateTeam(request: AccessRequest): Promise<AccessDecision> {
    const evaluation = new Evaluation(request, 'TEAM');
    if (request.action !== 'VIEW' || !request.resourceId) return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
    const { refusal, scope } = await workspaceLayer(evaluation);
    if (refusal) return refusal;
    if (scope!.isCompanyAdmin || scope!.isSuperAdmin) return evaluation.allow('ROLE');
    return scope!.allTeamIds.map(String).includes(request.resourceId)
        ? evaluation.allow('RELATIONSHIP', { source: 'TeamAccessService.resolveScope' })
        : evaluation.deny('OUT_OF_SCOPE', 'RELATIONSHIP', { source: 'TeamAccessService.resolveScope' });
}

/** Domains whose routes are guarded by a module (and a feature) only. */
function modulePolicy(resourceType: AccessResourceType, moduleKey: string, feature?: string) {
    return async (request: AccessRequest): Promise<AccessDecision> => {
        const evaluation = new Evaluation(request, resourceType);
        if (request.action !== 'VIEW' && request.action !== 'USE') return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
        if (feature) {
            const refused = evaluation.step(await AccessControlService.decideCompanyFeature(callerOf(request.subject), feature as any, request.subject.role));
            if (refused) return refused;
        }
        const refusedByModule = await moduleLayer(evaluation, moduleKey);
        return refusedByModule ?? evaluation.allow('MODULE');
    };
}

/** Company administration screens: the role (routes use authorizeRoles) or USER_PERMISSIONS_MANAGE. */
function adminPolicy(resourceType: AccessResourceType, check: { roles?: string[]; permission?: string }) {
    return async (request: AccessRequest): Promise<AccessDecision> => {
        const evaluation = new Evaluation(request, resourceType);
        if (request.action !== 'MANAGE' && request.action !== 'VIEW') return evaluation.deny('NOT_IMPLEMENTED', 'RESOURCE');
        const decision = check.permission
            ? await AccessControlService.decidePermissions(callerOf(request.subject), [check.permission])
            : AccessControlService.decideRoles(callerOf(request.subject), check.roles ?? []);
        return evaluation.step(decision) ?? evaluation.allow(decision.layer, { permission: check.permission });
    };
}

const ADMIN_ROLES = ['COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'];
const M = MANAGER_PERMISSIONS;

export const RESOURCE_POLICIES: Record<AccessResourceType, ResourcePolicy> = {
    PROJECT: {
        resourceType: 'PROJECT', module: 'projects', permissionKeys: ['PROJECT_CREATE', 'PROJECT_UPDATE', 'PROJECT_DELETE', M.PROJECT_ASSIGN],
        existingAuthorization: ['ProjectService.canAccessProject', 'ProjectService.canUserEditProject', 'ProjectAccessService.check / decide / capabilitiesFor'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "PROJECT" }), getResourceCapabilities("PROJECT")',
        middleware: ['authenticate', 'requireModuleAccess("projects")', 'authorizePermissions("PROJECT_CREATE" | "PROJECT_UPDATE")'],
        ruleDependencies: ['project-write', 'manager-permissions (MANAGER_PROJECT_ASSIGN)', 'company-role'],
        tests: ['tests/access-project-write.*', 'tests/project-confidential-access.test.ts', 'tests/access-engine.*'],
        actions: ['VIEW', 'CREATE', 'EDIT', 'MANAGE', 'DELETE'], evaluate: evaluateProject,
    },
    TASK: {
        resourceType: 'TASK', module: 'tasks', permissionKeys: ['TASK_CREATE', 'TASK_UPDATE', 'TASK_ASSIGN', 'TASK_DELETE'],
        existingAuthorization: ['TaskAccessService.check / decide / capabilitiesFor', 'ProjectService.canAccessProject'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "TASK" }), getResourceCapabilities("TASK")',
        middleware: ['authenticate', 'requireModuleAccess("tasks")'],
        ruleDependencies: ['task-write', 'project-write (shared relationships)'],
        tests: ['tests/access-task-write.*', 'tests/tasks.test.ts', 'tests/access-engine.*'],
        actions: ['VIEW', 'CONTRIBUTE', 'WORK', 'EDIT', 'ASSIGN', 'DELETE', 'CREATE', 'STRUCTURE'], evaluate: evaluateTask,
        limitations: 'Manager Workspace task actions keep their own scope check (TeamAccessService) and are not re-checked here.',
    },
    TEAM: {
        resourceType: 'TEAM', permissionKeys: [M.TEAMS_VIEW, M.TEAM_MEMBERS_VIEW],
        existingAuthorization: ['TeamAccessService.resolveScope / canAccessTeam', 'team.service (lead, managers) for team edits'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "TEAM", action: "VIEW" })',
        middleware: ['requireManagerWorkspace', 'requireManagerPermission'], ruleDependencies: ['manager-identity'],
        tests: ['tests/access-manager-identity.*', 'tests/access-engine.*'], actions: ['VIEW'], evaluate: evaluateTeam,
        limitations: 'Team edits (lead, members, project links) stay in team.service with ProjectAccessService.filterManageable.',
    },
    MEETING: {
        resourceType: 'MEETING', module: 'meetings', features: ['enableQuickMeetings (through the meetings module)'], entitlements: ['QUICK_MEETINGS'],
        permissionKeys: ['QUICK_MEETING_CREATE', M.MEETINGS_MANAGE, 'MEETING_CREATE', 'MEETING_UPDATE', 'MEETING_DELETE'],
        existingAuthorization: ['MemberPermissionService.require("QUICK_MEETING_CREATE")', 'meetingManagerAccess (team / company views)', 'EntitlementService.getQuickMeetingLimits (in the services)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "MEETING", action: "CREATE", permission: "QUICK_MEETING_CREATE" }); capability meetings.quickMeeting.create',
        middleware: ['requireModuleAccess("meetings")', 'requireCompanyFeature("enableQuickMeetings") (meeting requests)', 'MemberPermissionService.require'],
        ruleDependencies: ['member-permissions', 'manager-permissions'], tests: ['tests/access-permissions-pr7.*', 'tests/meetings.test.ts', 'tests/access-engine.*'],
        actions: ['CREATE'], evaluate: evaluateMeeting,
        limitations: 'The monthly quick-meeting limit is counted by the creating service; the capability does not count it. Team/company meeting views stay in meetingManagerAccess (it also sets req.meetingRole).',
    },
    CALENDAR: {
        resourceType: 'CALENDAR', module: 'calendar', permissionKeys: [M.CALENDAR_MANAGE, 'QUICK_MEETING_CREATE'],
        existingAuthorization: ['AdminAccessService.requireCompanyAdmin / canManageCompanySettings', 'CalendarService (organizer, MANAGER_CALENDAR_MANAGE through ManagerPermissionGate)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "CALENDAR", action: "MANAGE" }); capability calendar.settings.manage',
        middleware: ['requireModuleAccess("calendar")', 'MemberPermissionService.require (quick meeting)'],
        ruleDependencies: ['admin-endpoints', 'manager-permissions', 'member-permissions'], tests: ['tests/access-admin-endpoints.*', 'tests/calendar.test.ts', 'tests/access-engine.*'],
        actions: ['VIEW', 'MANAGE', 'CREATE'], evaluate: evaluateCalendar,
        limitations: 'Event edits by managers (MANAGER_CALENDAR_MANAGE) stay in CalendarService: they need the event loaded with its organizer.',
    },
    MANAGER_WORKSPACE: {
        resourceType: 'MANAGER_WORKSPACE', module: 'manager', features: ['enableManagerDashboard'], permissionKeys: Object.values(M),
        existingAuthorization: ['evaluateManagerWorkspace', 'requireManagerPermission'],
        centralEntryPoint: 'AccessControlService.decideManagerWorkspace / evaluate({ resourceType: "MANAGER_WORKSPACE" }); capability managerWorkspace.access',
        middleware: ['requireCompanyFeature("enableManagerDashboard")', 'requireManagerWorkspace', 'requireManagerPermission'],
        ruleDependencies: ['manager-identity'], tests: ['tests/manager-workspace.test.ts', 'tests/access-manager-identity.*', 'tests/access-engine.*'],
        actions: ['VIEW'], evaluate: evaluateWorkspace,
    },
    ATTENDANCE: {
        resourceType: 'ATTENDANCE', module: 'attendance', features: ['enableAttendanceAdjustments'], permissionKeys: [M.ATTENDANCE_CORRECTIONS_REVIEW, M.REPORTS_ATTENDANCE_VIEW],
        existingAuthorization: ['ManagerPermissionGate.decide (reviews)', 'attendance routes (role checks)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "ATTENDANCE", action: "REVIEW" }); capability attendance.review',
        middleware: ['requireManagerWorkspace', 'requireModuleAccess("attendance")', 'requireCompanyFeature("enableAttendanceAdjustments")', 'requireManagerPermission'],
        ruleDependencies: ['manager-permissions', 'manager-identity'], tests: ['tests/access-permissions-pr7.*', 'tests/access-engine.*'],
        actions: ['VIEW', 'REVIEW'], evaluate: evaluateAttendance,
        limitations: 'VIEW is one record (own, a manager\'s people, any for admins). Check-in/out and the admin attendance pages keep their own role checks.',
    },
    LEAVE: {
        resourceType: 'LEAVE', module: 'leave', permissionKeys: [M.LEAVES_REVIEW],
        existingAuthorization: ['ManagerPermissionGate.decide', 'LeaveService (admin decisions)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "LEAVE", action: "REVIEW" }); capability leave.review',
        middleware: ['requireManagerWorkspace', 'requireModuleAccess("leave")', 'requireManagerPermission'],
        ruleDependencies: ['manager-permissions', 'manager-identity'], tests: ['tests/access-permissions-pr7.*', 'tests/leave-management.test.ts', 'tests/access-engine.*'],
        actions: ['REVIEW'], evaluate: reviewPolicy('LEAVE', 'leave', M.LEAVES_REVIEW),
        limitations: 'Applying for leave and admin day counts keep their own checks.',
    },
    TIMESHEET: {
        resourceType: 'TIMESHEET', module: 'timesheet', features: ['enableTimesheets'], permissionKeys: [M.REPORTS_TIMESHEET_VIEW],
        existingAuthorization: ['timesheet routes (role checks)', 'Manager Workspace timesheet views (requireManagerPermission)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "TIMESHEET", action: "VIEW" })',
        middleware: ['requireModuleAccess("timesheet")', 'requireCompanyFeature("enableTimesheets")'], ruleDependencies: [],
        tests: ['tests/timesheet-approval.test.ts', 'tests/access-engine.*'], actions: ['VIEW'], evaluate: modulePolicy('TIMESHEET', 'timesheet', 'enableTimesheets'),
        limitations: 'Timesheet approval keeps its own role checks (no catalogue permission exists for it).',
    },
    REPORT: {
        resourceType: 'REPORT', module: 'reports', permissionKeys: ['REPORT_READ', 'REPORT_EXPORT', M.REPORTS_EXPORT, M.REPORTS_TEAM_VIEW, M.REPORTS_EMPLOYEE_VIEW],
        existingAuthorization: ['requireModuleAccess("reports")', 'Manager Workspace reports (requireManagerPermission)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "REPORT", action: "VIEW" })', middleware: ['requireModuleAccess("reports")'],
        ruleDependencies: [], tests: ['tests/manager-analytics.test.ts', 'tests/access-engine.*'], actions: ['VIEW'], evaluate: modulePolicy('REPORT', 'reports'),
        limitations: 'REPORT_READ and REPORT_EXPORT are stored but not checked (catalogue: NOT_CHECKED); the module decides.',
    },
    MONITORING: {
        resourceType: 'MONITORING', module: 'live-monitoring', features: ['enableLiveMonitoring'], permissionKeys: ['LIVE_MONITORING_READ', M.LIVE_MONITORING_VIEW],
        existingAuthorization: ['requireModuleAccess("live-monitoring" | "detailed-monitoring")', 'live-monitoring.socket (module check per subscription)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "MONITORING", action: "VIEW" })',
        middleware: ['requireCompanyFeature("enableLiveMonitoring")', 'requireModuleAccess("live-monitoring")'], ruleDependencies: ['manager-identity (socket role shortcut)'],
        tests: ['tests/live-monitoring.test.ts', 'tests/detailed-monitoring.test.ts', 'tests/access-engine.*'], actions: ['VIEW'], evaluate: modulePolicy('MONITORING', 'live-monitoring', 'enableLiveMonitoring'),
        limitations: 'Socket subscriptions keep their own check (no HTTP request context). MANAGER_LIVE_MONITORING_VIEW is not implemented.',
    },
    STATUS_UPDATE: {
        resourceType: 'STATUS_UPDATE', module: 'status-updates', permissionKeys: [M.REPORTS_TEAM_VIEW],
        existingAuthorization: ['AdminAccessService.reviewScope / statusUpdateFilter / canActOnStatusUpdate'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "STATUS_UPDATE", action: "VIEW" | "REVIEW" }); capability statusUpdates.review',
        middleware: ['requireModuleAccess("status-updates")'], ruleDependencies: ['admin-endpoints'],
        tests: ['tests/access-admin-endpoints.*', 'tests/access-engine.*'], actions: ['CREATE', 'VIEW', 'REVIEW'], evaluate: evaluateStatusUpdate,
    },
    USER_REVIEW: {
        resourceType: 'USER_REVIEW', module: 'user-reviews', permissionKeys: ['USER_REVIEW_READ'],
        existingAuthorization: ['requireModuleAccess("user-reviews")'], centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "USER_REVIEW", action: "VIEW" })',
        middleware: ['requireModuleAccess("user-reviews")'], ruleDependencies: [], tests: ['tests/user-performance-review (frontend)', 'tests/access-engine.*'],
        actions: ['VIEW'], evaluate: modulePolicy('USER_REVIEW', 'user-reviews'),
        limitations: 'USER_REVIEW_READ is module-controlled for members (catalogue MODULE_CONTROLLED).',
    },
    ESCALATION: {
        resourceType: 'ESCALATION', features: ['enableEscalations'], permissionKeys: [M.ESCALATIONS_VIEW],
        existingAuthorization: ['EscalationAccess (lists and reports use the same scope)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "ESCALATION", action: "VIEW" | "REVIEW", context: { resource } })',
        middleware: ['requireCompanyFeature("enableEscalations")', 'authorizeRoles'], ruleDependencies: ['manager-identity'],
        tests: ['tests/permission-fixes.api.test.ts'], actions: ['VIEW', 'REVIEW'], evaluate: evaluateEscalation,
    },
    TASK_TEMPLATE: {
        resourceType: 'TASK_TEMPLATE', module: 'tasks', entitlements: ['TASK_TEMPLATES'], permissionKeys: [], existingAuthorization: ['creator or Company Admin'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "TASK_TEMPLATE", action: "EDIT" | "DELETE" })',
        middleware: ['requireModuleAccess("tasks")', 'requireFeature("TASK_TEMPLATES")'], ruleDependencies: [],
        tests: ['tests/permission-fixes.api.test.ts'], actions: ['VIEW', 'EDIT', 'DELETE'], evaluate: evaluateTaskTemplate,
    },
    COMPANY_DIRECTORY: {
        resourceType: 'COMPANY_DIRECTORY', permissionKeys: [], existingAuthorization: ['company role, member type, Team.leadId and Team.managerIds'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "COMPANY_DIRECTORY", action: "VIEW" })', middleware: ['authenticate'],
        ruleDependencies: ['company-role'], tests: ['tests/permission-fixes.api.test.ts'], actions: ['VIEW'], evaluate: evaluateDirectory,
    },
    MEMBER_MANAGEMENT: {
        resourceType: 'MEMBER_MANAGEMENT', permissionKeys: [], existingAuthorization: ['authorizeRoles("COMPANY_ADMIN", "Admin", "SUPER_ADMIN") on member, manager and invitation routes', 'ManagerLifecycleService'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "MEMBER_MANAGEMENT", action: "MANAGE" })', middleware: ['authorizeRoles'],
        ruleDependencies: ['company-role', 'manager-identity (promotion and demotion)'], tests: ['tests/manager-role-team-management.test.ts', 'tests/access-engine.*'],
        actions: ['MANAGE'], evaluate: adminPolicy('MEMBER_MANAGEMENT', { roles: ADMIN_ROLES }),
    },
    MODULE_ACCESS: {
        resourceType: 'MODULE_ACCESS', permissionKeys: [], existingAuthorization: ['authorizeRoles("COMPANY_ADMIN", "Admin", "SUPER_ADMIN")', 'ModuleAccessService'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "MODULE_ACCESS", action: "MANAGE" })', middleware: ['authorizeRoles'],
        ruleDependencies: ['company-role'], tests: ['tests/module-access.test.ts', 'tests/access-module-override.test.ts', 'tests/access-engine.*'],
        actions: ['MANAGE'], evaluate: adminPolicy('MODULE_ACCESS', { roles: ADMIN_ROLES }),
    },
    PERMISSION_MANAGEMENT: {
        resourceType: 'PERMISSION_MANAGEMENT', permissionKeys: ['USER_PERMISSIONS_MANAGE'], existingAuthorization: ['authorizePermissions("USER_PERMISSIONS_MANAGE")', 'PermissionsController (company boundary, assignable keys, shared accounts)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "PERMISSION_MANAGEMENT", action: "MANAGE" }); explainAccess', middleware: ['authorizePermissions'],
        ruleDependencies: ['member-permissions (shared accounts)', 'company-role'], tests: ['tests/access-permissions-pr7.*', 'tests/access-engine.*'],
        actions: ['MANAGE'], evaluate: adminPolicy('PERMISSION_MANAGEMENT', { permission: 'USER_PERMISSIONS_MANAGE' }),
    },
    // ORG 1H / ORG 2C: departments. Scope from the company role and relationships; no
    // department permission inheritance, no position-based grants. Behind organization-foundation.
    DEPARTMENT: {
        resourceType: 'DEPARTMENT', permissionKeys: [],
        existingAuthorization: ['DepartmentAccessService.resolveViewer (company role, memberships, team relationships, manager scope)'],
        centralEntryPoint: 'AccessControlService.evaluate({ resourceType: "DEPARTMENT", action: "VIEW" }); capability departments.view',
        middleware: ['authenticate', 'department.controller (foundation rollout and scope per handler)'], ruleDependencies: ['organization-foundation (rollout, not an access rule)'],
        tests: ['tests/organization-departments.api.test.ts', 'tests/organization-departments.units.test.ts'],
        actions: ['VIEW', 'CREATE', 'EDIT', 'DELETE', 'MANAGE', 'REVIEW', 'ASSIGN', 'STRUCTURE'], evaluate: async (request) => (await import('../organization/department-access.service.js')).DepartmentAccessService.decide(request),
        limitations: 'ORG 2: CREATE, EDIT (edit, move, activate, deactivate), DELETE (archive), MANAGE (restore) and REVIEW (history, dependencies, leadership reads) for Company Admins only. ORG 3: ASSIGN (heads and assistant heads) for Company Admins only; a leadership position grants nothing. ORG 4: STRUCTURE (organization team management: teams in departments, lead, operators, members, reporting) for Company Admins only; operator and member positions grant nothing, the lead keeps the legacy Team.leadId behaviour. Member and team workflows come later; no permission inheritance.',
    },
};

/** Runs the policy for a request. Unknown types and actions are refused as NOT_IMPLEMENTED. */
export async function evaluateWithPolicy(request: AccessRequest): Promise<AccessDecision> {
    const policy = RESOURCE_POLICIES[request.resourceType];
    if (!policy?.evaluate || !policy.actions.includes(request.action)) {
        return deny('NOT_IMPLEMENTED', { layer: 'RESOURCE', policy: request.resourceType });
    }
    if (!request.subject?.userId || !request.subject.companyId) {
        return deny('NOT_AUTHENTICATED', { layer: 'AUTHENTICATION', policy: request.resourceType });
    }
    return policy.evaluate(request);
}

/** Capabilities a screen may ask about for the session person (GET /access/capabilities). */
export const CAPABILITY_REQUESTS: Record<string, (subject: AccessSubject) => AccessRequest> = {
    'meetings.quickMeeting.create': (subject) => ({ subject, resourceType: 'MEETING', action: 'CREATE', permission: 'QUICK_MEETING_CREATE', module: 'meetings' }),
    'calendar.quickMeeting.create': (subject) => ({ subject, resourceType: 'CALENDAR', action: 'CREATE', permission: 'QUICK_MEETING_CREATE' }),
    'calendar.settings.manage': (subject) => ({ subject, resourceType: 'CALENDAR', action: 'MANAGE' }),
    'managerWorkspace.access': (subject) => ({ subject, resourceType: 'MANAGER_WORKSPACE', action: 'VIEW' }),
    'projects.create': (subject) => ({ subject, resourceType: 'PROJECT', action: 'CREATE' }),
    'statusUpdates.review': (subject) => ({ subject, resourceType: 'STATUS_UPDATE', action: 'REVIEW' }),
    'leave.review': (subject) => ({ subject, resourceType: 'LEAVE', action: 'REVIEW' }),
    'attendance.review': (subject) => ({ subject, resourceType: 'ATTENDANCE', action: 'REVIEW' }),
    'permissions.manage': (subject) => ({ subject, resourceType: 'PERMISSION_MANAGEMENT', action: 'MANAGE' }),
    // PR 11: general capabilities of the access snapshot, from the policies above.
    'reports.view': (subject) => ({ subject, resourceType: 'REPORT', action: 'VIEW' }),
    'timesheets.view': (subject) => ({ subject, resourceType: 'TIMESHEET', action: 'VIEW' }),
    'monitoring.live.view': (subject) => ({ subject, resourceType: 'MONITORING', action: 'VIEW' }),
    'userReviews.view': (subject) => ({ subject, resourceType: 'USER_REVIEW', action: 'VIEW' }),
    'statusUpdates.view': (subject) => ({ subject, resourceType: 'STATUS_UPDATE', action: 'VIEW' }),
    'members.manage': (subject) => ({ subject, resourceType: 'MEMBER_MANAGEMENT', action: 'MANAGE' }),
    'moduleAccess.manage': (subject) => ({ subject, resourceType: 'MODULE_ACCESS', action: 'MANAGE' }),
    // ORG 1: asked through GET /access/capabilities only; not part of the access snapshot (PR 11),
    // whose query budget is unchanged.
    'departments.view': (subject) => ({ subject, resourceType: 'DEPARTMENT', action: 'VIEW' }),
};
