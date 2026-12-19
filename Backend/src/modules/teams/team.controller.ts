
import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { TeamService, TeamActor } from './team.service';
import { AppError } from '../../utils/AppError';

/** Company + caller of the request. Authorisation happens in TeamService against this actor. */
const context = (req: AuthenticatedRequest): { companyId: string; actor: TeamActor } => {
    const companyId = req.user?.companyId;
    const userId = req.user?.userId;
    if (!companyId || !userId) throw AppError.unauthorized('Company context required');
    return { companyId, actor: { userId, role: req.user?.role } };
};

const asIdList = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

export const createTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
    const team = await TeamService.createTeam(companyId, actor, req.body || {});
    return sendSuccess(res, 'Team created successfully', team, 201);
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
    const updated = await TeamService.transferTeamLead(companyId, req.params.teamId as string, req.body?.newLeadId, actor.userId);
    return sendSuccess(res, 'Team lead transferred successfully', updated);
});

export const transferTeamMembers = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, actor } = context(req);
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
