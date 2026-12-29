import { Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../../utils/AppError';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { WorkforceScope, WorkforceScopeService } from '../../access-control/workforce-scope.service';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { WorkforceCalendarService } from '../../calendar/workforce-calendar.service';
import { Company } from '../../super-admin/companies/company.model';
import { BreakReportService } from './break-report.service';
import { BREAK_TYPES, BreakPolicy } from './break.rules';
import { BreakService } from './break.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(d)), 'Invalid date');
const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');
/** Comma-separated values: ?teamIds=a,b */
const list = <T extends z.ZodType<string, string>>(item: T) =>
    z.string().optional().transform((v) => (v ? v.split(',').filter(Boolean) : [])).pipe(z.array(item).max(200));
const minutes = z.number().int().min(1).max(1440).nullable();
const type = z.enum(BREAK_TYPES);

const querySchema = z.object({
    startDate: day, endDate: day,
    employeeIds: list(objectId), departmentIds: list(objectId), teamIds: list(objectId), managerIds: list(objectId),
    types: list(type as any),
    page: z.coerce.number().int().min(1).max(100_000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const startBreakSchema = z.object({
    body: z.object({ type: type.optional(), reason: z.string().trim().max(200).optional(), source: z.string().trim().max(20).optional() }).default({}),
});
export const endBreakSchema = z.object({ body: z.object({ source: z.string().trim().max(20).optional() }).default({}) });
export const adjustBreakSchema = z.object({
    params: z.object({ id: objectId }),
    body: z.object({
        startedAt: z.string().datetime({ offset: true }).optional(),
        endedAt: z.string().datetime({ offset: true }).optional(),
        type: type.optional(),
        paid: z.boolean().optional(),
        reason: z.string().trim().min(3, 'Say why you are correcting this break.').max(500),
    }),
});
export const breakPolicySchema = z.object({
    body: z.object({
        enabled: z.boolean(),
        dailyLimitMinutes: minutes,
        types: z.array(z.object({ type, enabled: z.boolean(), limitMinutes: minutes, paid: z.boolean() }))
            .length(BREAK_TYPES.length).refine((t) => new Set(t.map((r) => r.type)).size === BREAK_TYPES.length, 'List each kind of break once.'),
    }).refine((p) => !p.enabled || p.types.some((t) => t.enabled), 'Allow at least one kind of break, or turn breaks off.'),
});

const me = (req: AuthenticatedRequest) => {
    if (!req.user?.companyId || !req.user.userId) throw AppError.unauthorized('Unauthorized');
    return { companyId: String(req.user.companyId), userId: String(req.user.userId) };
};

type Target = (req: AuthenticatedRequest) => Promise<{ companyId: string; scope: WorkforceScope }>;
const own: Target = async (req) => ({ companyId: me(req).companyId, scope: await WorkforceScopeService.resolve(req.user!) });
/** Super Admin routes name the company in the URL. */
const named: Target = async (req) => {
    const companyId = String(req.params.companyId);
    if (!objectId.safeParse(companyId).success || !(await Company.exists({ _id: companyId }))) throw AppError.notFound('Company not found');
    return { companyId, scope: { kind: 'company', userId: req.user!.userId, employeeIds: null } };
};

const read = (target: Target, load: 'getHistory' | 'getReport') => catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid query');
    const { companyId, scope } = await target(req);
    const data: any = await BreakReportService[load](companyId, scope, parsed.data as any);
    // Corrections are made inside the company, by its own admins.
    if (target === named && load === 'getHistory') data.canAdjust = false;
    return sendSuccess(res, 'Breaks retrieved.', data, 200);
});
const options = (target: Target) => catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const { companyId, scope } = await target(req);
    const { people, departments, teams } = await WorkforceCalendarService.getOptions(companyId, scope, { shifts: false, shiftRequests: false, leave: false, attendance: true });
    return sendSuccess(res, 'Filter options retrieved.', { people, departments, teams }, 200);
});
const getPolicy = (target: Target) => catchAsync(async (req: AuthenticatedRequest, res: Response) =>
    sendSuccess(res, 'Break policy retrieved.', await BreakService.getPolicy((await target(req)).companyId), 200));
const updatePolicy = (target: Target) => catchAsync(async (req: AuthenticatedRequest, res: Response) =>
    sendSuccess(res, 'Break policy saved.', await BreakService.updatePolicy((await target(req)).companyId, req.user!.userId, req.body as BreakPolicy), 200));

export class BreakController {
    /** POST /attendance/break/start { type, reason } */
    static start = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = me(req);
        return sendSuccess(res, 'Break started.', await BreakService.start(companyId, userId, req.body || {}), 200);
    });

    /** POST /attendance/break/end */
    static end = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = me(req);
        return sendSuccess(res, 'Welcome back. Your working time is running again.', await BreakService.end(companyId, userId, req.body || {}), 200);
    });

    /** PATCH /company/attendance/breaks/:id (Company Admin) */
    static adjust = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const { companyId, userId } = me(req);
        return sendSuccess(res, 'Break corrected.', await BreakService.adjust(companyId, userId, String(req.params.id), req.body), 200);
    });

    static getHistory = read(own, 'getHistory');
    static getReport = read(own, 'getReport');
    /** People, departments and teams the viewer may filter by. */
    static getOptions = options(own);
    static getPolicy = getPolicy(own);
    static updatePolicy = updatePolicy(own);

    static getHistoryForCompany = read(named, 'getHistory');
    static getReportForCompany = read(named, 'getReport');
    static getOptionsForCompany = options(named);
    static getPolicyForCompany = getPolicy(named);
    static updatePolicyForCompany = updatePolicy(named);
}
