/**
 * Organization analytics and health (ORG 12C/12D): /api/v1/organization-analytics.
 * READ ONLY, Company Admins of the company only; 404 while the organization foundation is off.
 *
 *   GET /access     enabled, canView (always 200)
 *   GET /overview   summary, distributions and trends for the filters (aggregations only)
 *   GET /health     health issues: exact counts per type, paged list, resolution links
 *   GET /activity   recent organization activity from the existing histories
 *
 * Responses are cached briefly per company (org-analytics.cache.ts); `fresh=1` skips the cache.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { TimezoneUtils } from '../../attendance/utils/timezone.utils';
import { fail } from '../department-management.service';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { OrgPermissionEngine } from '../permissions/org-permission-engine';
import { cachedAnalytics } from './org-analytics.cache';
import { OrganizationAnalyticsService } from './org-analytics.service';
import { OrganizationHealthService } from './org-health.service';
import { OrganizationActivityService } from './org-activity.service';
import { activityQuerySchema, healthQuerySchema, overviewQuerySchema } from './org-analytics.validator';

const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) throw AppError.badRequest('Invalid analytics request', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    return result.data;
};

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId, companyId, role: String(req.user?.role ?? '') };
};

const isAdmin = async (s: { userId: string; companyId: string; role: string }) => {
    const { isCompanyAdminForOrganization } = await import('../transfers/org-transfer.authorization.js');
    return isCompanyAdminForOrganization(s);
};

/** 404 while the foundation is off; 403 unless a Company Admin of this company. */
const allowed = async (req: AuthenticatedRequest) => {
    const s = session(req);
    if (!isOrganizationFoundationEnabled(s.companyId)) throw fail(404, 'Organization analytics are not available for your organization yet.', 'ANALYTICS_DISABLED');
    if (!(await isAdmin(s))) throw fail(403, 'Only Company Admins can view organization analytics.', 'NOT_AUTHORIZED');
    return s;
};

/**
 * ORG 12.1D (D1): the rollout state the figures depend on. Delegated access is only granted while
 * both organization permissions and organization delegation are enforced, so the overview says so
 * instead of presenting configured delegations as applied. Not cached: modes come from the process.
 */
const rolloutOf = (companyId: string) => {
    const organizationPermissions = OrgPermissionEngine.mode(companyId);
    const delegation = OrgPermissionEngine.delegationMode(companyId);
    return { organizationPermissions, delegation, delegationApplied: organizationPermissions === 'enforce' && delegation === 'enforce' };
};

const query = (req: AuthenticatedRequest) => req.query as Record<string, unknown>;

export const getAnalyticsAccess = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const s = session(req);
    const enabled = isOrganizationFoundationEnabled(s.companyId);
    return sendSuccess(res, 'Organization analytics access', { enabled, canView: enabled ? await isAdmin(s) : false });
});

export const getOverview = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const s = await allowed(req);
    const { filters, fresh, rangeKey } = parse(overviewQuerySchema, query(req));
    const timezone = await TimezoneUtils.getCompanyTimezone(s.companyId);
    const data = await cachedAnalytics(s.companyId, 'overview', { ...filters, from: rangeKey, to: null, timezone }, fresh, () => OrganizationAnalyticsService.overview(s.companyId, filters, timezone));
    return sendSuccess(res, 'Organization overview', { ...data, rollout: rolloutOf(s.companyId) });
});

export const getHealth = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const s = await allowed(req);
    const { fresh, ...options } = parse(healthQuerySchema, query(req));
    const data = await cachedAnalytics(s.companyId, 'health', options, fresh, () => OrganizationHealthService.report(s.companyId, options));
    return sendSuccess(res, 'Organization health (read only)', data);
});

export const getActivity = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const s = await allowed(req);
    const options = parse(activityQuerySchema, query(req));
    // Not cached: a short query per source, and the newest entries matter most here.
    return sendSuccess(res, 'Recent organization activity', await OrganizationActivityService.recent(s.companyId, options));
});
