/**
 * Interactive Organization Chart (ORG 10C): /api/v1/organization-chart. Read only.
 *
 *   GET /access                                       enabled, scope, canManage, canExport (always 200)
 *   GET /hierarchy?view&rootId&depth&filters          units and leaders from a root, depth-limited
 *   GET /leadership                                   the leadership tree (people)
 *   GET /nodes/:nodeId/children?page&limit&search     expand a node: sub-units and a page of people
 *   GET /search?q&page                                people and units with the path to expand
 *   GET /statistics | /vacancies | /pending           figures (unique people), vacant positions, proposed changes
 *   GET /people/:companyMemberId/memberships | /path  placements, path to the primary placement
 *   GET /reporting-chain/:companyMemberId | /me/reporting-chain
 *   GET /export?format=json|csv&rootId&includeMembers  authorized, privacy-safe export (audited)
 *
 * 404 ORGANIZATION_CHART_DISABLED while the organization foundation is off. What the viewer may
 * not see is reported as not found. No contact data is ever returned.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { withRequestReuse } from '../../access-control/access-context';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { fail } from '../department-management.service';
import { OrganizationChartService, toCsv } from './org-chart.service';
import type { ChartFilters } from './org-chart.types';
import { childrenQuerySchema, exportQuerySchema, hierarchyQuerySchema, idSchema, nodeIdSchema, pageQuerySchema, searchQuerySchema } from './org-chart.validator';

const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) throw AppError.badRequest('Invalid query parameters', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    return result.data;
};

const handle = (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(() => fn(req, res)));

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId, companyId };
};
const viewer = (req: AuthenticatedRequest) => { const s = session(req); return OrganizationChartService.viewerOrFail(s.userId, s.companyId); };

const filtersOf = (q: any): ChartFilters => ({
    status: q.status, departmentId: q.departmentId, teamId: q.teamId, position: q.position,
    activeDelegation: q.activeDelegation === undefined ? undefined : q.activeDelegation === 'true', membership: q.membership,
});

export const getChartAccess = handle(async (req, res) => {
    const s = session(req);
    return sendSuccess(res, 'Organization chart access', await OrganizationChartService.access(s.userId, s.companyId));
});

export const getHierarchy = handle(async (req, res) => {
    const v = await viewer(req);
    const q = parse(hierarchyQuerySchema, req.query);
    return sendSuccess(res, 'Organization chart', await OrganizationChartService.hierarchy(v, { view: q.view, rootId: q.rootId ?? null, depth: q.depth, filters: filtersOf(q) }));
});

export const getLeadership = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Leadership hierarchy', await OrganizationChartService.hierarchy(v, { view: 'LEADERSHIP', depth: 6 }));
});

export const getChildren = handle(async (req, res) => {
    const v = await viewer(req);
    const nodeId = parse(nodeIdSchema, req.params.nodeId);
    const q = parse(childrenQuerySchema, req.query);
    return sendSuccess(res, 'Node children', await OrganizationChartService.children(v, nodeId, { page: q.page, limit: q.limit, view: q.view, search: q.search, filters: filtersOf(q) }));
});

export const searchChart = handle(async (req, res) => {
    const v = await viewer(req);
    const q = parse(searchQuerySchema, req.query);
    return sendSuccess(res, 'Search results', await OrganizationChartService.search(v, q.q, q.page ?? 1));
});

export const getStatistics = handle(async (req, res) => sendSuccess(res, 'Organization statistics', await OrganizationChartService.statistics(await viewer(req))));

export const getVacancies = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Vacant positions', await OrganizationChartService.vacancies(v, parse(pageQuerySchema, req.query).page ?? 1));
});

export const getPending = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Pending changes', await OrganizationChartService.pending(v, parse(pageQuerySchema, req.query).page ?? 1));
});

export const getMemberships = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Memberships', await OrganizationChartService.memberships(v, parse(idSchema, req.params.companyMemberId)));
});

export const getPath = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Path', await OrganizationChartService.pathOf(v, parse(idSchema, req.params.companyMemberId)));
});

export const getReportingChain = handle(async (req, res) => {
    const v = await viewer(req);
    return sendSuccess(res, 'Reporting chain', { items: await OrganizationChartService.reportingChain(v, parse(idSchema, req.params.companyMemberId)) });
});

export const getMyReportingChain = handle(async (req, res) => {
    const v = await viewer(req);
    if (!v.companyMemberId) throw fail(404, 'Your membership in this organization was not found.', 'MEMBER_NOT_FOUND');
    return sendSuccess(res, 'My reporting chain', { items: await OrganizationChartService.reportingChain(v, v.companyMemberId) });
});

export const exportChart = handle(async (req, res) => {
    const v = await viewer(req);
    const q = parse(exportQuerySchema, req.query);
    const includeMembers = q.includeMembers === 'true';
    const audit = (rows: number, truncated: boolean, chunk: { offset: number } | null) => AuditLogService.log({
        action: AuditAction.ORG_CHART_EXPORTED, actorId: v.userId, actorRole: req.user?.role ?? null, companyId: v.companyId,
        description: `Organization chart exported (${q.format ?? 'json'}, ${rows} rows)`,
        metadata: { format: q.format ?? 'json', rootId: q.rootId ?? null, includeMembers, rows, truncated, scope: v.scope, ...(chunk ? { offset: chunk.offset } : {}) }, req,
    } as any).catch(() => undefined);
    if (q.format === 'csv') {
        // ORG 12B: every row, streamed in chunks (no limit).
        const all = await OrganizationChartService.allExportRows(v, { rootId: q.rootId ?? null, includeMembers });
        await audit(all.rows.length, all.truncated, null);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="organization-chart.csv"');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200);
        const csv = toCsv(all.rows, `Organization chart · generated ${all.generatedAt}${all.truncated ? ' · deeper levels not included' : ''} · ${all.rows.length} rows · no contact details included`);
        for (let i = 0; i < csv.length; i += 64 * 1024) res.write(csv.slice(i, i + 64 * 1024));
        return res.end();
    }
    const result = await OrganizationChartService.exportRows(v, { rootId: q.rootId ?? null, includeMembers, offset: q.offset, limit: q.limit });
    // One audit entry per export (the first chunk), not per chunk.
    if (!result.offset) await audit(result.total, result.truncated, null);
    return sendSuccess(res, 'Organization chart export', result);
});
