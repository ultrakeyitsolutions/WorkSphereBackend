/**
 * Organization team endpoints (ORG 4H), mounted on the existing /teams router under /teams/org.
 *
 * Authorization: every management read and change goes through the centralized engine
 * (resource DEPARTMENT, action STRUCTURE → capability DEPARTMENT_MANAGE_TEAMS), which only
 * Company Admins of the session company hold. Positions (lead, operator, member) never grant it.
 * GET /teams/org/me is for every employee (their own teams only).
 * While the organization foundation is off for the company these endpoints answer 404 and the
 * existing /teams endpoints are unchanged. The company always comes from the session.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendError, sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { withRequestReuse } from '../../access-control/access-context';
import { AccessControlService } from '../../access-control/access-control.service';
import { DepartmentAccessService, DepartmentViewer, DEPARTMENT_RESTRICTION_MESSAGES } from '../../organization/department-access.service';
import { emitDepartmentsUpdated } from '../../organization/department-events';
import { TeamOrganizationService } from './team-organization.service';
import { TeamMappingService } from './team-mapping.service';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { emitTeamsUpdated } from './team-organization.events';
import { ApprovalGate } from '../../organization/approvals/approval-gate';
import { teamActions } from './team-organization.queries';
import {
    companyMemberIdSchema, teamCreateSchema, teamDepartmentSchema, teamDependenciesQuerySchema, teamEligibleQuerySchema, teamIdSchema,
    teamLeadSchema, teamLifecycleSchema, teamListQuerySchema, teamMembersAddSchema, teamMembersPreviewSchema, teamPageQuerySchema,
    teamPositionSchema, teamPositionsQuerySchema, teamRemoveMemberSchema, teamReportingSchema, teamRestoreSchema, teamUpdateSchema,
    teamStatsQuerySchema, teamProjectsSchema, teamMappingPreviewSchema, teamMappingSchema,
} from './team-organization.validator';

/** ORG 6I: audit entry for an organization team change (actor, reason, previous and resulting relationships). */
const audit = (req: AuthenticatedRequest, action: AuditAction, description: string, metadata: Record<string, unknown>) =>
    AuditLogService.log({
        action, actorId: req.user?.userId ? String(req.user.userId) : null, actorRole: req.user?.role ?? null,
        companyId: req.user?.companyId ? String(req.user.companyId) : null, description, metadata, req,
    } as any).catch(() => undefined);
import type { TeamOrgMutationResponse, TeamPositionsMutationResponse } from './team-organization.types';

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId: String(userId), companyId: String(companyId) };
};

const parse = <T>(schema: ZodType<T>, value: unknown, body = false): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) {
        const unknownField = result.error.issues.find((i) => i.code === 'unrecognized_keys');
        const message = !body ? 'Invalid query parameters' : unknownField ? 'This request contains fields that cannot be changed here' : 'Some of the information provided is invalid';
        throw AppError.badRequest(message, result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    }
    return result.data;
};

const refuse = (res: Response, viewer: DepartmentViewer) => {
    const reason = viewer.restriction ?? 'NOT_AUTHORIZED';
    const status = reason === 'ORGANIZATION_FOUNDATION_DISABLED' ? 404 : 403;
    return sendError(res, DEPARTMENT_RESTRICTION_MESSAGES[reason], status, { code: reason }, reason);
};

/** Centralized decision for organization team management. Null after sending the refusal. */
const authorize = async (req: AuthenticatedRequest, res: Response): Promise<DepartmentViewer | null> => {
    const { userId, companyId } = session(req);
    const viewer = await DepartmentAccessService.resolveViewer(userId, companyId);
    if (viewer.restriction === 'ORGANIZATION_FOUNDATION_DISABLED') { refuse(res, viewer); return null; }
    const decision = await AccessControlService.evaluate({
        subject: { userId, companyId, role: String(req.user?.role ?? '') },
        resourceType: 'DEPARTMENT', action: 'STRUCTURE',
    });
    if (!decision.allowed) {
        const reason = viewer.restriction ?? 'NOT_AUTHORIZED';
        sendError(res, reason === 'NOT_AUTHORIZED' ? 'Only company admins can manage teams in the organization structure.' : DEPARTMENT_RESTRICTION_MESSAGES[reason], 403, { code: reason }, reason);
        return null;
    }
    return viewer;
};

const teamIdOf = (req: AuthenticatedRequest): string | null => {
    const check = teamIdSchema.safeParse(req.params.teamId);
    return check.success ? check.data : null;
};
const memberIdOf = (req: AuthenticatedRequest): string | null => {
    const check = companyMemberIdSchema.safeParse(req.params.companyMemberId);
    return check.success ? check.data : null;
};
const actorOf = (viewer: DepartmentViewer) => ({ companyId: viewer.companyId, userId: viewer.userId });

/** Body for DELETE-like calls that may carry the version in the query string. */
const bodyOf = (req: AuthenticatedRequest, key: 'version' | 'leadershipVersion') =>
    req.body && Object.keys(req.body).length ? req.body : { [key]: req.query[key] !== undefined ? Number(req.query[key]) : undefined };

const read = <T>(run: (viewer: DepartmentViewer, teamId: string, req: AuthenticatedRequest) => Promise<T | null>, message: string) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const viewer = await authorize(req, res);
        if (!viewer) return;
        const teamId = teamIdOf(req);
        if (!teamId) return sendError(res, 'Team not found', 404);
        const data = await run(viewer, teamId, req);
        if (!data) return sendError(res, 'Team not found', 404);
        return sendSuccess(res, message, data);
    }));

const teamResponse = async (viewer: DepartmentViewer, teamId: string, affectedIds: string[] = [], notes: string[] = []): Promise<TeamOrgMutationResponse> => {
    const team = await TeamOrganizationService.detail(viewer.companyId, teamId, true);
    if (!team) throw AppError.notFound('Team not found');
    return { team: { ...team, actions: teamActions(team.status, true) }, affectedIds, notes };
};

const positionsResponse = async (viewer: DepartmentViewer, teamId: string, affected: string[], notes: string[]): Promise<TeamPositionsMutationResponse> => {
    const positions = await TeamOrganizationService.positions(viewer.companyId, teamId, {}, true);
    if (!positions) throw AppError.notFound('Team not found');
    return { positions, affectedMemberIds: affected, notes };
};

// ── Lists, statistics, my teams ─────────────────────────────────────────────────

/** GET /teams/org?search&status&departmentId&includeSubdepartments&unmapped&lead&page&limit */
export const listOrgTeams = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const query = parse(teamListQuerySchema, req.query);
    return sendSuccess(res, 'Teams retrieved', await TeamOrganizationService.list(viewer.companyId, query, true));
}));

/** GET /teams/org/stats?departmentId&includeSubdepartments&unmapped&search&status (ORG 6B: filtered). */
export const getOrgTeamStats = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const query = parse(teamStatsQuerySchema, req.query);
    return sendSuccess(res, 'Team statistics', await TeamOrganizationService.filteredStats(viewer.companyId, query));
}));

/** GET /teams/org/me: the caller's own teams (any employee; clients and people without access are refused). */
export const getMyTeams = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const { userId, companyId } = session(req);
    const viewer = await DepartmentAccessService.resolveViewer(userId, companyId);
    if (viewer.scope === 'NONE') return refuse(res, viewer);
    return sendSuccess(res, 'Your teams', { items: await TeamOrganizationService.myTeams(companyId, userId) });
}));

// ── Create, edit, department, lifecycle ─────────────────────────────────────────

/** POST /teams/org */
export const createOrgTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const { reason, leadCompanyMemberId, operatorCompanyMemberIds, memberCompanyMemberIds, projectIds, ...input } = parse(teamCreateSchema, req.body, true);
    // ORG 10A: an enforced TEAM_CREATION workflow that applies to the caller → submit it for approval.
    await ApprovalGate.guardDirect(viewer.companyId, { userId: viewer.userId, role: req.user?.role ?? null }, 'TEAM_CREATION', { departmentIds: [input.subDepartmentId || input.departmentId], sourceDepartmentId: input.subDepartmentId || input.departmentId });
    const { id, affectedUserIds } = await TeamOrganizationService.create(actorOf(viewer), input, reason, { leadCompanyMemberId, operatorCompanyMemberIds, memberCompanyMemberIds, projectIds });
    emitTeamsUpdated(viewer.companyId, { teamId: id, action: 'CREATED', affectedIds: affectedUserIds, targeted: true });
    const owner = input.subDepartmentId || input.departmentId;
    if (owner) emitDepartmentsUpdated(viewer.companyId, { departmentId: owner, action: 'TEAM_CHANGED' });
    const response = await teamResponse(viewer, id, affectedUserIds);
    void audit(req, AuditAction.ORG_TEAM_CREATED, `Team created: ${response.team.name}`, {
        teamId: id, departmentId: owner, lead: leadCompanyMemberId ?? null, operators: operatorCompanyMemberIds?.length ?? 0,
        members: memberCompanyMemberIds?.length ?? 0, projects: projectIds?.length ?? 0, reason: reason ?? null,
    });
    return sendSuccess(res, 'Team created', response, 201);
}));

/** GET /teams/org/:teamId */
export const getOrgTeam = read((v, id) => TeamOrganizationService.detail(v.companyId, id, true).then((t) => (t ? { team: t } : null)), 'Team retrieved');

/** PATCH /teams/org/:teamId */
export const updateOrgTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const teamId = teamIdOf(req);
    if (!teamId) return sendError(res, 'Team not found', 404);
    const { version, reason, ...input } = parse(teamUpdateSchema, req.body, true);
    const result = await TeamOrganizationService.update(actorOf(viewer), teamId, input, version, reason);
    if (result.changed) emitTeamsUpdated(viewer.companyId, { teamId, action: 'UPDATED' });
    return sendSuccess(res, result.changed ? 'Team updated' : 'No changes', await teamResponse(viewer, teamId));
}));

/** PATCH /teams/org/:teamId/department: link to a department, or remove the link (confirm: true). */
export const linkOrgTeamDepartment = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const teamId = teamIdOf(req);
    if (!teamId) return sendError(res, 'Team not found', 404);
    const body = parse(teamDepartmentSchema, req.body, true);
    // ORG 10A: moving a team to another department is a team transfer; an enforced TEAM_TRANSFER
    // workflow that applies to the caller sends it through the transfer wizard instead.
    if (body.departmentId) await ApprovalGate.guardDirect(viewer.companyId, { userId: viewer.userId, role: req.user?.role ?? null }, 'TEAM_TRANSFER', { teamIds: [teamId], sourceTeamId: teamId, destinationDepartmentId: body.departmentId, departmentIds: [body.departmentId] });
    const result = await TeamOrganizationService.linkDepartment(actorOf(viewer), teamId, body.departmentId, body.version, body.reason);
    emitTeamsUpdated(viewer.companyId, { teamId, action: body.departmentId ? 'DEPARTMENT_LINKED' : 'DEPARTMENT_UNLINKED' });
    void audit(req, AuditAction.ORG_TEAM_DEPARTMENT_CHANGED, 'Team department changed', { teamId, from: result.from, to: result.to, reason: body.reason ?? null });
    for (const id of [result.from, result.to]) if (id) emitDepartmentsUpdated(viewer.companyId, { departmentId: id, action: 'TEAM_CHANGED' });
    return sendSuccess(res, body.departmentId ? 'Team linked to the department' : 'Team removed from its department', await teamResponse(viewer, teamId));
}));

const lifecycle = (kind: 'activate' | 'deactivate' | 'archive' | 'restore', message: string) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const viewer = await authorize(req, res);
        if (!viewer) return;
        const teamId = teamIdOf(req);
        if (!teamId) return sendError(res, 'Team not found', 404);
        const body: any = parse(kind === 'restore' ? teamRestoreSchema : teamLifecycleSchema, bodyOf(req, 'version'), true);
        await TeamOrganizationService.setStatus(actorOf(viewer), teamId, kind, body.version, { reason: body.reason, departmentId: body.departmentId });
        emitTeamsUpdated(viewer.companyId, { teamId, action: kind.toUpperCase() });
        return sendSuccess(res, message, await teamResponse(viewer, teamId));
    }));

export const activateOrgTeam = lifecycle('activate', 'Team activated');
export const deactivateOrgTeam = lifecycle('deactivate', 'Team deactivated');
export const archiveOrgTeam = lifecycle('archive', 'Team archived');
export const restoreOrgTeam = lifecycle('restore', 'Team restored');

/** GET /teams/org/:teamId/dependencies?departmentId= */
export const getOrgTeamDependencies = read((v, id, req) => TeamOrganizationService.dependencies(v.companyId, id, parse(teamDependenciesQuerySchema, req.query).departmentId), 'Team dependencies');
/** GET /teams/org/:teamId/history?page&limit&positionsOnly */
export const getOrgTeamHistory = read((v, id, req) => TeamOrganizationService.history(v.companyId, id, parse(teamPageQuerySchema, req.query)), 'Team history');

// ── People ──────────────────────────────────────────────────────────────────────

/** GET /teams/org/:teamId/positions?page&limit&search */
export const getOrgTeamPositions = read((v, id, req) => TeamOrganizationService.positions(v.companyId, id, parse(teamPositionsQuerySchema, req.query), true), 'Team positions');
/** GET /teams/org/:teamId/reporting */
export const getOrgTeamReporting = read((v, id) => TeamOrganizationService.reporting(v.companyId, id), 'Team reporting structure');
/** GET /teams/org/:teamId/eligible?search&position&departmentId&designationId&inTeamId&page */
export const getOrgTeamEligible = read((v, id, req) => TeamOrganizationService.eligible(v.companyId, id, parse(teamEligibleQuerySchema, req.query)), 'Eligible employees');

/** POST /teams/org/:teamId/members/preview: who can be added, who is already in, who cannot (and why). */
export const previewOrgTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const teamId = teamIdOf(req);
    if (!teamId) return sendError(res, 'Team not found', 404);
    const body = parse(teamMembersPreviewSchema, req.body, true);
    return sendSuccess(res, 'Assignment preview', await TeamOrganizationService.previewMembers(viewer.companyId, teamId, body.companyMemberIds, body.position));
}));

/** POST /teams/org/:teamId/members: add one or many people (operators or members). */
export const addOrgTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const teamId = teamIdOf(req);
    if (!teamId) return sendError(res, 'Team not found', 404);
    const body = parse(teamMembersAddSchema, req.body, true);
    if (body.position === 'TEAM_OPERATOR') await guardTeam(viewer, req, teamId, 'OPERATOR_ASSIGNMENT');
    const result = await TeamOrganizationService.addMembers(actorOf(viewer), teamId, body);
    const positions = await positionsResponse(viewer, teamId, result.affectedUserIds, result.notes);
    return sendSuccess(res, result.message, { ...positions, added: result.added, skipped: result.skipped }, 201);
}));

/** ORG 10A: lead / operator changes made directly are refused while an enforced workflow applies to the caller. */
const guardTeam = (viewer: DepartmentViewer, req: AuthenticatedRequest, teamId: string, requestType: 'TEAM_LEAD_ASSIGNMENT' | 'OPERATOR_ASSIGNMENT') =>
    ApprovalGate.guardDirect(viewer.companyId, { userId: viewer.userId, role: req.user?.role ?? null }, requestType, { teamIds: [teamId], sourceTeamId: teamId, destinationTeamId: teamId });

const peopleChange = (run: (viewer: DepartmentViewer, teamId: string, req: AuthenticatedRequest) => Promise<{ message: string; notes: string[]; affectedUserIds: string[] }>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const viewer = await authorize(req, res);
        if (!viewer) return;
        const teamId = teamIdOf(req);
        if (!teamId) return sendError(res, 'Team not found', 404);
        const result = await run(viewer, teamId, req);
        return sendSuccess(res, result.message, await positionsResponse(viewer, teamId, result.affectedUserIds, result.notes));
    }));

const memberOr404 = (req: AuthenticatedRequest) => {
    const id = memberIdOf(req);
    if (!id) throw AppError.notFound('This person is not in the team.');
    return id;
};

/** POST /teams/org/:teamId/lead: assign the lead, or replace the current one (previousLeadPosition). */
export const assignOrgTeamLead = peopleChange(async (v, id, req) => {
    const body = parse(teamLeadSchema, req.body, true);
    await guardTeam(v, req, id, 'TEAM_LEAD_ASSIGNMENT');
    return TeamOrganizationService.assignLead(actorOf(v), id, body);
});
/** PATCH /teams/org/:teamId/positions/:companyMemberId: promote, demote, change position. */
export const changeOrgTeamPosition = peopleChange(async (v, id, req) => {
    const member = memberOr404(req);
    const body = parse(teamPositionSchema, req.body, true);
    if (body.position === 'TEAM_LEAD') await guardTeam(v, req, id, 'TEAM_LEAD_ASSIGNMENT');
    else if (body.position === 'TEAM_OPERATOR') await guardTeam(v, req, id, 'OPERATOR_ASSIGNMENT');
    return TeamOrganizationService.changePosition(actorOf(v), id, member, body);
});
/** DELETE /teams/org/:teamId/members/:companyMemberId: remove from the team (employment and departments stay). */
export const removeOrgTeamMember = peopleChange((v, id, req) => TeamOrganizationService.removeMember(actorOf(v), id, memberOr404(req), parse(teamRemoveMemberSchema, bodyOf(req, 'leadershipVersion'), true)));
/** PATCH /teams/org/:teamId/reporting/:companyMemberId */
export const setOrgTeamReporting = peopleChange((v, id, req) => TeamOrganizationService.setReporting(actorOf(v), id, memberOr404(req), parse(teamReportingSchema, req.body, true)));

// ── Projects (ORG 6B) ───────────────────────────────────────────────────────────

/** GET /teams/org/:teamId/projects: linked projects (names and status only). */
export const getOrgTeamProjects = read((v, id) => TeamOrganizationService.projects(v.companyId, id), 'Team projects');

const projectChange = (kind: 'link' | 'unlink') =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
        const viewer = await authorize(req, res);
        if (!viewer) return;
        const teamId = teamIdOf(req);
        if (!teamId) return sendError(res, 'Team not found', 404);
        const body = parse(teamProjectsSchema, req.body, true);
        const result = await TeamOrganizationService.changeProjects({ ...actorOf(viewer), role: String(req.user?.role ?? '') }, teamId, kind, body.projectIds, body.reason);
        const projects = await TeamOrganizationService.projects(viewer.companyId, teamId);
        return sendSuccess(res, kind === 'link' ? 'Projects linked' : 'Projects unlinked', { ...result, projects });
    }));

/** POST /teams/org/:teamId/projects: link projects (existing project rules apply). */
export const linkOrgTeamProjects = projectChange('link');
/** POST /teams/org/:teamId/projects/unlink */
export const unlinkOrgTeamProjects = projectChange('unlink');

// ── Teams Without Department (ORG 6D) ───────────────────────────────────────────

/** POST /teams/org/mapping/preview: impact of placing teams in a department (no writes). */
export const previewTeamMapping = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const body = parse(teamMappingPreviewSchema, req.body, true);
    return sendSuccess(res, 'Mapping preview', await TeamMappingService.preview(viewer.companyId, body.teamIds, body.departmentId));
}));

/** POST /teams/org/mapping: place teams in a department (explicit confirmation, conflict resolution chosen). */
export const mapTeamsToDepartment = catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(async () => {
    const viewer = await authorize(req, res);
    if (!viewer) return;
    const body = parse(teamMappingSchema, req.body, true);
    const result = await TeamMappingService.map(actorOf(viewer), body);
    for (const team of result.mapped) emitTeamsUpdated(viewer.companyId, { teamId: team.id, action: 'DEPARTMENT_LINKED', affectedIds: result.affectedUserIds, targeted: true });
    emitDepartmentsUpdated(viewer.companyId, { departmentId: body.departmentId, action: 'TEAM_CHANGED' });
    void audit(req, AuditAction.ORG_TEAM_DEPARTMENT_MAPPED, `${result.mapped.length} team(s) assigned to ${result.department.name}`, {
        departmentId: body.departmentId, teams: result.mapped, previousDepartment: null, conflictResolution: body.conflictResolution,
        membershipsAdded: result.membershipsAdded, reason: body.reason ?? null,
    });
    return sendSuccess(res, `${result.mapped.length} team${result.mapped.length === 1 ? '' : 's'} assigned to ${result.department.name}`, result);
}));
