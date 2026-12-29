
import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { TeamService, TeamActor } from './team.service';
import { AppError } from '../../utils/AppError';
import { ApprovalGate } from '../organization/approvals/approval-gate';

/** Company + caller of the request. Authorisation happens in TeamService against this actor. */
const context = (req: AuthenticatedRequest): { companyId: string; actor: TeamActor } => {
    const companyId = req.user?.companyId;
    const userId = req.user?.userId;
    if (!companyId || !userId) throw AppError.unauthorized('Company context required');
    return { companyId, actor: { userId, role: req.user?.role } };
};

const asIdList = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

const oid = (v: unknown): string | null => (typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v) ? v : null);

/**
 * ORG 10A: the legacy team endpoints cannot go around an enforced approval workflow. Off (the
 * default) and shadow: nothing is read and nothing changes. Enforce with an applicable workflow:
 * 409 APPROVAL_REQUIRED, the same answer as the organization endpoints.
 */
const guard = async (companyId: string, actor: TeamActor, requestType: Parameters<typeof ApprovalGate.guardDirect>[2], units: Parameters<typeof ApprovalGate.guardDirect>[3]) =>
    ApprovalGate.guardDirect(companyId, { userId: String(actor.userId), role: actor.role ?? null }, requestType, units);

export const createTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const dept = oid(req.body?.organizationDepartmentId);
    await guard(companyId, actor, 'TEAM_CREATION', { departmentIds: dept ? [dept] : [], sourceDepartmentId: dept });
    const team = await TeamService.createTeam(companyId, actor, req.body || {});
    // Same body as before, plus how many requested projects were not linked (a count only).
    return sendSuccess(res, 'Team created successfully', { ...team.toJSON(), notLinkedCount: team.$locals.notLinkedCount ?? 0 }, 201);
});

export const getTeams = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);

    const result = await TeamService.getTeams(companyId, {
        page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
        limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
        search: req.query.search as string,
        departmentId: req.query.departmentId as string,
        leadId: req.query.leadId as string,
        isActive: req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined,
        // ORG 4 (additive filters; ignored when absent)
        organizationDepartmentId: typeof req.query.organizationDepartmentId === 'string' ? req.query.organizationDepartmentId : undefined,
        unmapped: req.query.unmapped === 'true',
        // ORG 6B: with organizationDepartmentId, also the teams of its sub-departments.
        includeSubdepartments: req.query.includeSubdepartments === 'true',
    }, actor);

    return sendSuccess(res, 'Teams retrieved successfully', result);
});

export const getTeamById = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const team = await TeamService.getTeamById(companyId, req.params.teamId as string, actor);
    return sendSuccess(res, 'Team details retrieved successfully', team);
});

export const updateTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const updated = await TeamService.updateTeam(companyId, req.params.teamId as string, actor, req.body || {});
    return sendSuccess(res, 'Team updated successfully', updated);
});

export const deleteTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const result = await TeamService.deleteTeam(companyId, req.params.teamId as string, actor.userId);
    return sendSuccess(res, 'Team archived successfully', result);
});

export const addTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const updated = await TeamService.addMembers(companyId, req.params.teamId as string, asIdList(req.body?.memberIds), actor);
    return sendSuccess(res, 'Team members added successfully', updated);
});

export const removeTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const updated = await TeamService.removeMembers(companyId, req.params.teamId as string, asIdList(req.body?.memberIds), actor);
    return sendSuccess(res, 'Team members removed successfully', updated);
});

export const linkTeamProjects = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const updated = await TeamService.linkProjects(companyId, req.params.teamId as string, asIdList(req.body?.projectIds), actor);
    return sendSuccess(res, 'Projects linked to team successfully', updated);
});

export const unlinkTeamProjects = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const updated = await TeamService.unlinkProjects(companyId, req.params.teamId as string, asIdList(req.body?.projectIds), actor);
    return sendSuccess(res, 'Projects unlinked from team successfully', updated);
});

export const transferTeamLead = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const teamId = oid(req.params.teamId);
    if (teamId) await guard(companyId, actor, 'TEAM_LEAD_ASSIGNMENT', { teamIds: [teamId], sourceTeamId: teamId, destinationTeamId: teamId });
    const updated = await TeamService.transferTeamLead(companyId, req.params.teamId as string, req.body?.newLeadId, actor.userId);
    return sendSuccess(res, 'Team lead transferred successfully', updated);
});

export const transferTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const fromTeam = oid(req.params.teamId);
    const toTeam = oid(req.body?.toTeamId);
    if (fromTeam) await guard(companyId, actor, asIdList(req.body?.memberIds).length > 1 ? 'BULK_TRANSFER' : 'EMPLOYEE_TRANSFER', { teamIds: [fromTeam, ...(toTeam ? [toTeam] : [])], sourceTeamId: fromTeam, destinationTeamId: toTeam });
    const result = await TeamService.transferMembers(
        companyId,
        req.params.teamId as string,
        req.body?.toTeamId,
        asIdList(req.body?.memberIds),
        actor
    );
    return sendSuccess(res, 'Team members transferred successfully', result);
});

export const getTeamPerformance = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const performance = await TeamService.getTeamPerformance(companyId, req.params.teamId as string, actor);
    return sendSuccess(res, 'Team performance retrieved successfully', performance);
});
