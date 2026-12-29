/**
 * Read-only Department endpoints (ORG 1G). Each handler resolves the caller's department scope
 * once (DepartmentAccessService, reused within the request) and passes it to DepartmentService.
 * The company always comes from the session, never from the request.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../auth/auth.types';
import { catchAsync } from '../../utils/catchAsync';
import { sendError, sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { withRequestReuse } from '../access-control/access-context';
import { AccessControlService } from '../access-control/access-control.service';
import type { AccessAction } from '../access-control/access.types';
import { DepartmentManagementService, departmentActions } from './department-management.service';
import { emitDepartmentsUpdated } from './department-events';
import { DepartmentAccessService, DepartmentViewer, DEPARTMENT_RESTRICTION_MESSAGES } from './department-access.service';
import { DepartmentService, toOption } from './department.service';
import { DepartmentMembershipService } from './department-membership.service';
import { DepartmentLeadershipService } from './department-leadership.service';
import { ApprovalGate } from './approvals/approval-gate';
import {
    departmentCodeQuerySchema,
    departmentCreateSchema,
    departmentDeactivateSchema,
    departmentLifecycleSchema,
    departmentPageQuerySchema,
    departmentRestoreSchema,
    departmentUpdateSchema,
    departmentDetailQuerySchema,
    departmentHierarchyQuerySchema,
    departmentIdSchema,
    departmentListQuerySchema,
    departmentOptionsQuerySchema,
    leadershipAssignSchema,
    leadershipEligibleQuerySchema,
    leadershipPositionSchema,
    leadershipRemoveSchema,
    leadershipReplaceSchema,
} from './department.validator';
import type {
    DepartmentAccessResponse,
    DepartmentMutationResponse,
    DepartmentSummary,
    DepartmentDetailResponse,
    DepartmentHierarchyResponse,
    DepartmentListResponse,
    DepartmentOptionsResponse,
    EmployeeDepartmentEntry,
    EmployeeDepartmentSummary,
    LeadershipMutationResponse,
} from './department.types';

const session = (req: AuthenticatedRequest): { userId: string; companyId: string } => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId: String(userId), companyId: String(companyId) };
};

const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) {
        throw AppError.badRequest('Invalid query parameters', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    }
    return result.data;
};

/** Refuses callers without department access, with a code the screens can show. */
const refuse = (res: Response, viewer: DepartmentViewer) => {
    const reason = viewer.restriction ?? 'NOT_AUTHORIZED';
    const status = reason === 'ORGANIZATION_FOUNDATION_DISABLED' ? 404 : 403;
    return sendError(res, DEPARTMENT_RESTRICTION_MESSAGES[reason], status, { code: reason }, reason);
};

/** Whether the viewer may manage departments (any ORG 2 management capability). */
const canManage = (viewer: DepartmentViewer) => viewer.scope === 'COMPANY' && viewer.capabilities.DEPARTMENT_UPDATE;

/** ORG 3: whether the viewer may manage department leadership (Company Admins). */
const canLead = (viewer: DepartmentViewer) => viewer.scope === 'COMPANY' && viewer.capabilities.DEPARTMENT_ASSIGN_HEAD;

/** ORG 2: server-calculated actions on each department, for managers only (absent otherwise). */
const withActions = <T extends DepartmentSummary>(viewer: DepartmentViewer, items: T[]): T[] =>
    canManage(viewer) ? items.map((item) => ({ ...item, actions: departmentActions(item.status, true, canLead(viewer)) })) : items;

const viewerFor = (req: AuthenticatedRequest) => {
    const { userId, companyId } = session(req);
    return DepartmentAccessService.resolveViewer(userId, companyId);
};

/** GET /departments/access: whether the foundation is on and what the caller may do. Always 200. */
export const getDepartmentAccess = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    const data: DepartmentAccessResponse = {
        enabled: viewer.enabled,
        scope: viewer.scope,
        capabilities: viewer.capabilities,
        restriction: viewer.restriction,
        message: viewer.restriction ? DEPARTMENT_RESTRICTION_MESSAGES[viewer.restriction] : null,
    };
    return sendSuccess(res, 'Department access', data);
}));

/** GET /departments */
export const listDepartments = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    if (!viewer.capabilities.DEPARTMENT_VIEW) return refuse(res, viewer);
    const query = parse(departmentListQuerySchema, req.query);
    // ORG 3: leadership details and the vacancy filter are for admins only (ignored for others).
    const result = await DepartmentService.list(viewer.companyId, {
        ...query, statuses: query.status, includeCounts: Boolean(query.includeCounts) && viewer.canViewCounts,
        includeLeadership: Boolean(query.includeLeadership) && canManage(viewer),
        leadership: canManage(viewer) ? query.leadership : undefined,
    }, viewer.visibleIds);
    const data: DepartmentListResponse = { ...result, items: withActions(viewer, result.items), scope: viewer.scope, capabilities: viewer.capabilities };
    return sendSuccess(res, 'Departments retrieved', data);
}));

/** GET /departments/options */
export const listDepartmentOptions = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    if (!viewer.capabilities.DEPARTMENT_VIEW) return refuse(res, viewer);
    const query = parse(departmentOptionsQuerySchema, req.query);
    const data: DepartmentOptionsResponse = await DepartmentService.options(viewer.companyId, { ...query, statuses: query.status }, viewer.visibleIds);
    return sendSuccess(res, 'Department options retrieved', data);
}));

/** GET /departments/hierarchy */
export const getDepartmentHierarchy = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    if (!viewer.capabilities.DEPARTMENT_VIEW_HIERARCHY) return refuse(res, viewer);
    const query = parse(departmentHierarchyQuerySchema, req.query);
    const tree = await DepartmentService.hierarchy(viewer.companyId, {
        statuses: query.status, includeCounts: Boolean(query.includeCounts) && viewer.canViewCounts,
        includeLeadership: Boolean(query.includeLeadership) && canManage(viewer),
    }, viewer.visibleIds);
    const data: DepartmentHierarchyResponse = { ...tree, scope: viewer.scope };
    return sendSuccess(res, 'Department hierarchy retrieved', data);
}));

/**
 * GET /departments/me: the caller's own department memberships. Employees, managers and team
 * leads with a membership see theirs; clients and people without access are refused.
 */
export const getMyDepartments = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    if (viewer.scope === 'NONE') return refuse(res, viewer);
    const empty: EmployeeDepartmentSummary = { primary: null, memberships: [], restriction: null };
    if (!viewer.companyMemberId) return sendSuccess(res, 'Your departments', empty);

    const memberships = await DepartmentMembershipService.activeFor(viewer.companyId, viewer.companyMemberId);
    const departments = await DepartmentService.resolveMany(viewer.companyId, memberships.map((m) => String(m.departmentId)));
    const byId = new Map(departments.map((d: any) => [String(d._id), toOption(d)]));
    const entries: EmployeeDepartmentEntry[] = memberships
        .filter((m) => byId.has(String(m.departmentId)))
        .map((m) => ({ membership: DepartmentMembershipService.toView(m), department: byId.get(String(m.departmentId))! }));
    const data: EmployeeDepartmentSummary = {
        primary: entries.find((e) => e.membership.isPrimary) ?? null,
        memberships: entries,
        restriction: null,
    };
    return sendSuccess(res, 'Your departments', data);
}));

/** GET /departments/:departmentId. Outside the caller's scope or company: 404. */
export const getDepartment = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await viewerFor(req);
    if (!viewer.capabilities.DEPARTMENT_VIEW) return refuse(res, viewer);
    const idCheck = departmentIdSchema.safeParse(req.params.departmentId);
    if (!idCheck.success) return sendError(res, 'Department not found', 404);
    const query = parse(departmentDetailQuerySchema, req.query);
    const department = await DepartmentService.detail(viewer.companyId, idCheck.data, viewer.visibleIds, Boolean(query.includeCounts) && viewer.canViewCounts, canManage(viewer));
    if (!department) return sendError(res, 'Department not found', 404);
    const data: DepartmentDetailResponse = { department: withActions(viewer, [department])[0], scope: viewer.scope, capabilities: viewer.capabilities };
    return sendSuccess(res, 'Department retrieved', data);
}));


// ── Management (ORG 2C) ─────────────────────────────────────────────────────────

const parseBody = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) {
        const unknownField = result.error.issues.find((i) => i.code === 'unrecognized_keys');
        const message = unknownField ? 'This request contains fields that cannot be changed here' : 'Some of the information provided is invalid';
        throw AppError.badRequest(message, result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    }
    return result.data;
};

/**
 * Authorizes a management operation through the centralized engine (resource DEPARTMENT) for
 * the session's company and user. Returns the viewer, or null after sending the refusal:
 * 404 while the foundation is off for the company, 403 NOT_AUTHORIZED otherwise.
 */
const authorize = async (req: AuthenticatedRequest, res: Response, action: AccessAction, resourceId?: string): Promise<DepartmentViewer | null> => {
    const viewer = await viewerFor(req);
    if (viewer.restriction === 'ORGANIZATION_FOUNDATION_DISABLED') { refuse(res, viewer); return null; }
    const decision = await AccessControlService.evaluate({
        subject: { userId: viewer.userId, companyId: viewer.companyId, role: String(req.user?.role ?? '') },
        resourceType: 'DEPARTMENT', action, ...(resourceId ? { resourceId } : {}),
    });
    if (!decision.allowed) {
        const reason = viewer.restriction ?? 'NOT_AUTHORIZED';
        sendError(res, reason === 'NOT_AUTHORIZED' ? 'Only company admins can manage departments.' : DEPARTMENT_RESTRICTION_MESSAGES[reason], 403, { code: reason }, reason);
        return null;
    }
    return viewer;
};

const departmentIdOf = (req: AuthenticatedRequest): string | null => {
    const check = departmentIdSchema.safeParse(req.params.departmentId);
    return check.success ? check.data : null;
};

const mutationResponse = async (viewer: DepartmentViewer, id: string, affectedIds: string[] = []): Promise<DepartmentMutationResponse> => {
    const department = await DepartmentManagementService.detailAfter(viewer.companyId, id);
    const actions = departmentActions(department.status, true, canLead(viewer));
    return { department: { ...department, actions }, actions, affectedIds };
};

/** POST /departments */
export const createDepartment = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res, 'CREATE');
    if (!viewer) return;
    const body = parseBody(departmentCreateSchema, req.body);
    const { reason, ...input } = body;
    const result = await DepartmentManagementService.create(viewer, input, reason);
    emitDepartmentsUpdated(viewer.companyId, { departmentId: result.id, action: 'CREATED' });
    return sendSuccess(res, 'Department created', await mutationResponse(viewer, result.id), 201);
}));

/** PATCH /departments/:departmentId: details and parent (status has its own operations). */
export const updateDepartment = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const id = departmentIdOf(req);
    const viewer = await authorize(req, res, 'EDIT', id ?? undefined);
    if (!viewer) return;
    if (!id) return sendError(res, 'Department not found', 404);
    const { version, reason, ...input } = parseBody(departmentUpdateSchema, req.body);
    const result = await DepartmentManagementService.update(viewer, id, input, version, reason);
    if (result.changed) emitDepartmentsUpdated(viewer.companyId, { departmentId: id, action: 'UPDATED' });
    return sendSuccess(res, result.changed ? 'Department updated' : 'No changes', await mutationResponse(viewer, id));
}));

const lifecycle = (action: AccessAction, run: (viewer: DepartmentViewer, id: string, body: any) => Promise<{ id: string; affectedIds: string[] }>, schema: ZodType<any>, event: string, message: string) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const id = departmentIdOf(req);
        const viewer = await authorize(req, res, action, id ?? undefined);
        if (!viewer) return;
        if (!id) return sendError(res, 'Department not found', 404);
        // DELETE may carry the version in the query string (some clients drop DELETE bodies).
        const raw = req.body && Object.keys(req.body).length ? req.body : { version: req.query.version !== undefined ? Number(req.query.version) : undefined };
        const body = parseBody(schema, raw);
        const result = await run(viewer, id, body);
        emitDepartmentsUpdated(viewer.companyId, { departmentId: id, action: event, affectedIds: result.affectedIds });
        return sendSuccess(res, message, await mutationResponse(viewer, id, result.affectedIds));
    }));

/** PATCH /departments/:departmentId/activate */
export const activateDepartment = lifecycle('EDIT', (v, id, b) => DepartmentManagementService.activate(v, id, b.version, b.reason), departmentLifecycleSchema, 'ACTIVATED', 'Department activated');
/** PATCH /departments/:departmentId/deactivate */
export const deactivateDepartment = lifecycle('EDIT', (v, id, b) => DepartmentManagementService.deactivate(v, id, b.version, { includeSubdepartments: b.includeSubdepartments, reason: b.reason }), departmentDeactivateSchema, 'DEACTIVATED', 'Department deactivated');
/** DELETE /departments/:departmentId: soft archive (never removes the record). */
export const archiveDepartment = lifecycle('DELETE', (v, id, b) => DepartmentManagementService.archive(v, id, b.version, b.reason), departmentLifecycleSchema, 'ARCHIVED', 'Department archived');
/** POST /departments/:departmentId/restore: back as INACTIVE. */
export const restoreDepartment = lifecycle('MANAGE', (v, id, b) => DepartmentManagementService.restore(v, id, b.version, { parentDepartmentId: b.parentDepartmentId, reason: b.reason }), departmentRestoreSchema, 'RESTORED', 'Department restored');

const adminRead = <T>(read: (viewer: DepartmentViewer, id: string, req: AuthenticatedRequest) => Promise<T | null>, message: string) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const id = departmentIdOf(req);
        const viewer = await authorize(req, res, 'REVIEW', id ?? undefined);
        if (!viewer) return;
        if (!id) return sendError(res, 'Department not found', 404);
        const data = await read(viewer, id, req);
        if (!data) return sendError(res, 'Department not found', 404);
        return sendSuccess(res, message, data);
    }));

/** GET /departments/:departmentId/dependencies: the impact preview. */
export const getDepartmentDependencies = adminRead((v, id) => DepartmentManagementService.dependencies(v.companyId, id), 'Department dependencies');
/** GET /departments/:departmentId/history */
export const getDepartmentHistory = adminRead((v, id, req) => DepartmentManagementService.history(v.companyId, id, parse(departmentPageQuerySchema, req.query)), 'Department history');
/** GET /departments/:departmentId/teams */
export const getDepartmentTeams = adminRead((v, id, req) => DepartmentManagementService.teams(v.companyId, id, parse(departmentPageQuerySchema, req.query)), 'Department teams');
/** GET /departments/:departmentId/members: name and position only. */
export const getDepartmentMembers = adminRead((v, id, req) => DepartmentManagementService.members(v.companyId, id, parse(departmentPageQuerySchema, req.query)), 'Department members');

/** GET /departments/stats: totals for the overview. */
export const getDepartmentStats = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res, 'REVIEW');
    if (!viewer) return;
    return sendSuccess(res, 'Department statistics', await DepartmentManagementService.stats(viewer.companyId));
}));

/** GET /departments/code-suggestion?name=: the code a new department would get. */
export const suggestDepartmentCodeHandler = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res, 'CREATE');
    if (!viewer) return;
    const { name } = parse(departmentCodeQuerySchema, req.query);
    return sendSuccess(res, 'Suggested code', { code: await DepartmentManagementService.generateCode(viewer.companyId, name) });
}));


// ── Leadership (ORG 3) ──────────────────────────────────────────────────────────
// Reads: REVIEW (Company Admins). Changes and the employee search: ASSIGN (Company Admins,
// capability DEPARTMENT_ASSIGN_HEAD). The company and the actor always come from the session.

/** GET /departments/:departmentId/leadership: head, assistant heads, vacancy, previous leaders. */
export const getDepartmentLeadership = adminRead((v, id) => DepartmentLeadershipService.view(v.companyId, id), 'Department leadership');
/** GET /departments/:departmentId/leadership/history: the leadership timeline. */
export const getDepartmentLeadershipHistory = adminRead((v, id, req) => DepartmentLeadershipService.history(v.companyId, id, parse(departmentPageQuerySchema, req.query)), 'Department leadership history');

/** GET /departments/:departmentId/leadership/eligible-members?search=&page=&limit=&position= */
export const getEligibleLeaders = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const id = departmentIdOf(req);
    const viewer = await authorize(req, res, 'ASSIGN', id ?? undefined);
    if (!viewer) return;
    if (!id) return sendError(res, 'Department not found', 404);
    const data = await DepartmentLeadershipService.eligibleMembers(viewer.companyId, id, parse(leadershipEligibleQuerySchema, req.query));
    if (!data) return sendError(res, 'Department not found', 404);
    return sendSuccess(res, 'Eligible employees', data);
}));

/**
 * ORG 10A: `headChange` says whether this change gives or replaces the department head. Under an
 * enforced DEPARTMENT_HEAD_REPLACEMENT workflow that applies to the caller, it is refused with
 * 409 APPROVAL_REQUIRED (submit it from the transfer wizard instead); otherwise unchanged.
 */
const leadershipChange = (run: (viewer: DepartmentViewer, id: string, body: any, req: AuthenticatedRequest) => Promise<{ affectedMemberIds: string[]; membershipCreated: boolean }>, schema: ZodType<any>, message: string, status = 200, headChange: (body: any) => boolean = () => false) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const id = departmentIdOf(req);
        const viewer = await authorize(req, res, 'ASSIGN', id ?? undefined);
        if (!viewer) return;
        if (!id) return sendError(res, 'Department not found', 404);
        // DELETE may carry the version in the query string (some clients drop DELETE bodies).
        const raw = req.body && Object.keys(req.body).length ? req.body
            : { leadershipVersion: req.query.leadershipVersion !== undefined ? Number(req.query.leadershipVersion) : undefined };
        const body = parseBody(schema, raw);
        if (headChange(body)) await ApprovalGate.guardDirect(viewer.companyId, { userId: viewer.userId, role: req.user?.role ?? null }, 'DEPARTMENT_HEAD_REPLACEMENT', { departmentIds: [id], sourceDepartmentId: id, destinationDepartmentId: id });
        const result = await run(viewer, id, body, req);
        emitDepartmentsUpdated(viewer.companyId, { departmentId: id, action: 'LEADERSHIP_CHANGED' });
        const leadership = await DepartmentLeadershipService.view(viewer.companyId, id);
        if (!leadership) return sendError(res, 'Department not found', 404);
        const data: LeadershipMutationResponse = { leadership, affectedMemberIds: result.affectedMemberIds };
        return sendSuccess(res, result.membershipCreated ? `${message} A department membership was created.` : message, data, status);
    }));

const assignmentIdOf = (req: AuthenticatedRequest) => String(req.params.assignmentId ?? '');

/** POST /departments/:departmentId/leadership/head */
export const assignDepartmentHead = leadershipChange((v, id, b) => DepartmentLeadershipService.assignHead(v, id, b), leadershipAssignSchema, 'Department head assigned.', 201, () => true);
/** POST /departments/:departmentId/leadership/assistants */
export const addAssistantHead = leadershipChange((v, id, b) => DepartmentLeadershipService.addAssistant(v, id, b), leadershipAssignSchema, 'Assistant head added.', 201);
/** PATCH /departments/:departmentId/leadership/replace */
export const replaceDepartmentHead = leadershipChange((v, id, b) => DepartmentLeadershipService.replaceHead(v, id, b), leadershipReplaceSchema, 'Department head replaced.', 200, () => true);
/** PATCH /departments/:departmentId/leadership/:assignmentId/position */
export const changeLeadershipPosition = leadershipChange((v, id, b, req) => DepartmentLeadershipService.changePosition(v, id, assignmentIdOf(req), b), leadershipPositionSchema, 'Position changed.', 200, (b) => b?.position === 'HEAD');
/** DELETE /departments/:departmentId/leadership/:assignmentId: back to regular member (the membership stays). */
export const removeLeadership = leadershipChange((v, id, b, req) => DepartmentLeadershipService.remove(v, id, assignmentIdOf(req), b), leadershipRemoveSchema, 'Leadership position removed. The person stays a member of the department.');
