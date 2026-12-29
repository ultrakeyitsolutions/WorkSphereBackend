/**
 * The Reports page (members and managers with the `reports` module) and Settings → Reports (Company
 * Admins, or one department with ?departmentId for its leaders). Each report is viewed and downloaded only with its own switch (report-access.service.ts).
 *
 *   GET /reports               the reports with what the person may do, and the teams they can filter by
 *   GET /reports/:type         one report
 *   GET /reports/:type/export  the same report as a file: ?format=xlsx (Excel) or csv (default)
 */
import { Router, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../../../middleware/auth.middleware';
import { requireModuleAccess } from '../../../middleware/module-access.middleware';
import { AppError } from '../../../utils/AppError';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import type { AuthenticatedRequest } from '../../auth/auth.types';
import { withRequestReuse } from '../../access-control/access-context';
import { Team } from '../../teams/team.model';
import { UnitAccess } from '../../organization/units/unit-access';
import { normalizeReportType, type ReportAction, type ReportTypeKey } from '../constants/report.constants';
import { reportFormat, sendReportFile } from '../controllers/manager-report.controller';
import { ManagerReportService } from '../services/manager-report.service';
import { ReportAccessService } from '../services/report-access.service';

const router = Router();
router.use(authenticate, requireModuleAccess('reports'));

const callerOf = (req: AuthenticatedRequest) => {
    if (!req.user?.userId || !req.user.companyId) throw AppError.badRequest('Company context required');
    return req.user as any;
};
/** ?departmentId: one department the person leads, instead of everything their reports cover. */
const scopeOf = async (req: AuthenticatedRequest, type?: ReportTypeKey) => {
    const id = req.query.departmentId;
    if (id === undefined) return ReportAccessService.scopeFor(callerOf(req), type);
    if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid departmentId');
    return (await UnitAccess.of(req)).requireLeader().scope('departments', id);
};
const authorized = (req: AuthenticatedRequest, action: ReportAction) => withRequestReuse(async () => {
    const user = callerOf(req);
    const type = normalizeReportType(String(req.params.type));
    if (!type) throw AppError.notFound('Report not found');
    const scope = await scopeOf(req, type);
    await ReportAccessService.authorize(user, scope, type, action);
    return { type, scope };
});

router.get('/', catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const data = await withRequestReuse(async () => {
        const user = callerOf(req);
        const scope = await scopeOf(req);
        const [reports, teams] = await Promise.all([
            ReportAccessService.list(user, scope),
            Team.find({ _id: { $in: scope.allTeamIds }, companyId: scope.companyId }).select('name').sort({ name: 1 }).lean(),
        ]);
        return {
            reports, teams: teams.map((t) => ({ id: String(t._id), name: t.name })),
            covers: req.query.departmentId ? 'DEPARTMENT' : scope.isCompanyAdmin || scope.isSuperAdmin ? 'COMPANY' : scope.isManagerIdentity ? 'MANAGED' : await ReportAccessService.leadsDepartment(user) ? 'DEPARTMENT' : 'OWN_TEAMS',
        };
    });
    return sendSuccess(res, 'Reports', data);
}));

router.get('/:type', catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { type, scope } = await authorized(req, 'VIEW');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(await ManagerReportService.runReport(scope, type, req.query as any));
}));

router.get('/:type/export', catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { type, scope } = await authorized(req, 'EXPORT');
    return sendReportFile(res, await ManagerReportService.exportReport(scope, type, req.query as any, { authorized: true, format: reportFormat(req.query.format) }));
}));

export default router;
