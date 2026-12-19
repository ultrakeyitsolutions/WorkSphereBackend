import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { OrgChartService } from './org-chart.service';

const companyOf = (req: AuthenticatedRequest): string => {
    const companyId = req.user?.companyId;
    if (!companyId) throw AppError.unauthorized('Company context required');
    return companyId;
};

const flag = (value: unknown): boolean | undefined =>
    value === 'true' ? true : value === 'false' ? false : undefined;

/** GET /org-chart?includeInactive=true&lazy=true */
export const getOrgChart = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const chart = await OrgChartService.getTree(companyOf(req), {
        includeInactive: flag(req.query.includeInactive) ?? false,
        lazy: flag(req.query.lazy),
    });
    return sendSuccess(res, 'Org chart retrieved', chart);
});

/** GET /org-chart/teams/:teamId — members of one team (lazy loading). */
export const getOrgTeam = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const team = await OrgChartService.getTeam(
        companyOf(req),
        String(req.params.teamId),
        flag(req.query.includeInactive) ?? false
    );
    return sendSuccess(res, 'Team retrieved', team);
});

/** GET /org-chart/search?q= */
export const searchOrgChart = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    const results = await OrgChartService.search(companyOf(req), q, flag(req.query.includeInactive) ?? false);
    return sendSuccess(res, 'Search results', results);
});

/** GET /org-chart/people/:userId */
export const getOrgPerson = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const details = await OrgChartService.getPerson(companyOf(req), String(req.params.userId));
    return sendSuccess(res, 'Person retrieved', details);
});
