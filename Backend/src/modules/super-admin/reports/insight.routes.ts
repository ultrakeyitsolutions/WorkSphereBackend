import { Router } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { CompanyHealthService } from '../health-score/health-score.service';
import { actorOf, parseBody } from '../shared/parse-body';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { WeeklyReportService, weeklyReportSchema } from './weekly-report.service';

/** Mounted at /superadmin/company-health. */
export const companyHealthRoutes = Router();
companyHealthRoutes.use(requireSuperAdmin);
companyHealthRoutes.get('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Company health', await CompanyHealthService.list(req.query));
}));

/** Mounted at /superadmin/weekly-report. */
export const weeklyReportRoutes = Router();
weeklyReportRoutes.use(requireSuperAdmin);
weeklyReportRoutes.get('/', catchAsync(async (_req, res) => {
    sendSuccess(res, 'Weekly report', await WeeklyReportService.get());
}));
weeklyReportRoutes.put('/', catchAsync(async (req, res) => {
    sendSuccess(res, 'Weekly report saved', await WeeklyReportService.save(parseBody(weeklyReportSchema as any, req.body) as any, actorOf(req)));
}));
weeklyReportRoutes.post('/test', catchAsync(async (req, res) => {
    sendSuccess(res, `Report sent to ${await WeeklyReportService.sendTest(actorOf(req))}`, null);
}));
