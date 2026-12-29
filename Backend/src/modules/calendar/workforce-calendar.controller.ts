import { Response } from 'express';
import { z } from 'zod';
import { legacyModuleDecision } from '../../middleware/module-access.middleware';
import { AppError } from '../../utils/AppError';
import { catchAsync } from '../../utils/catchAsync';
import { sendSuccess } from '../../utils/response';
import { WorkforceScope, WorkforceScopeService } from '../access-control/workforce-scope.service';
import { AuthenticatedRequest } from '../auth/auth.types';
import { Company } from '../super-admin/companies/company.model';
import { SCHEDULE_STATUSES, SHIFT_PERIODS } from './workforce-calendar';
import { WorkforceCalendarService, WorkforceModules } from './workforce-calendar.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(d)), 'Invalid date');
/** Comma-separated values: ?teamIds=a,b */
const list = <T extends z.ZodType<string, string>>(item: T) =>
    z.string().optional().transform((v) => (v ? v.split(',').filter(Boolean) : [])).pipe(z.array(item).max(200));
const ids = list(z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id'));

const querySchema = z.object({
    startDate: day,
    endDate: day,
    employeeIds: ids,
    departmentIds: ids,
    teamIds: ids,
    managerIds: ids,
    shiftIds: ids,
    periods: list(z.enum(SHIFT_PERIODS as [string, ...string[]])),
    statuses: list(z.enum(SCHEDULE_STATUSES as [string, ...string[]])),
});

/**
 * Each part keeps its own module permission: closing Leave hides leave here too. Attendance already
 * shows people their shift, so either module shows it here; asking for a change needs Shifts itself.
 */
async function openModules(req: AuthenticatedRequest): Promise<WorkforceModules> {
    const [shifts, leave, attendance] = await Promise.all(
        (['shifts', 'leave', 'attendance'] as const).map(async (key) => (await legacyModuleDecision(req, key)).allowed)
    );
    return { shifts: shifts || attendance, shiftRequests: shifts, leave, attendance };
}

async function superAdminTarget(req: AuthenticatedRequest): Promise<{ companyId: string; scope: WorkforceScope; modules: WorkforceModules }> {
    const companyId = String(req.params.companyId);
    if (!/^[0-9a-fA-F]{24}$/.test(companyId) || !(await Company.exists({ _id: companyId }))) throw AppError.notFound('Company not found');
    return {
        companyId,
        scope: { kind: 'company', userId: req.user!.userId, employeeIds: null },
        modules: { shifts: true, shiftRequests: false, leave: true, attendance: true },
    };
}

async function ownTarget(req: AuthenticatedRequest) {
    if (!req.user?.companyId) throw AppError.unauthorized('Company context not found in session');
    const [scope, modules] = await Promise.all([WorkforceScopeService.resolve(req.user), openModules(req)]);
    return { companyId: String(req.user.companyId), scope, modules };
}

type Target = Awaited<ReturnType<typeof superAdminTarget>>;

const calendar = (target: (req: AuthenticatedRequest) => Promise<Target>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const parsed = querySchema.safeParse(req.query);
        if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
        const { companyId, scope, modules } = await target(req);
        const data = await WorkforceCalendarService.getCalendar(companyId, scope, modules, parsed.data as any);
        return sendSuccess(res, 'Workforce calendar retrieved successfully', data, 200);
    });

const options = (target: (req: AuthenticatedRequest) => Promise<Target>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, scope, modules } = await target(req);
        return sendSuccess(res, 'Calendar filter options retrieved successfully', await WorkforceCalendarService.getOptions(companyId, scope, modules), 200);
    });

export class WorkforceCalendarController {
    /** GET /api/v1/company/calendar/workforce?startDate&endDate&employeeIds&departmentIds&teamIds&managerIds&shiftIds&periods&statuses */
    static get = calendar(ownTarget);
    /** GET /api/v1/company/calendar/workforce/options */
    static getOptions = options(ownTarget);
    /** GET /api/super-admin/companies/:companyId/calendar/workforce (COMPANY_READ) */
    static getForCompany = calendar(superAdminTarget);
    /** GET /api/super-admin/companies/:companyId/calendar/options (COMPANY_READ) */
    static getOptionsForCompany = options(superAdminTarget);
}

export default WorkforceCalendarController;
