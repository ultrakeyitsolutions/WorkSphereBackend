/**
 * Departments (ORG 1F / 1G): resolving, listing, options, hierarchy and aggregate counts.
 *
 * Persistence and business rules only: who may see what is decided by DepartmentAccessService
 * and passed in as `visibleIds` (null = every department of the company). Every query is
 * scoped by companyId. Responses carry no people, only aggregate counts.
 *
 * Query budget (measured in tests/organization-departments.performance.test.ts):
 *   list       find + count, plus 3 aggregations for counts when requested
 *   options    find + count
 *   hierarchy  1 find (minimal projection), plus 3 aggregations for counts when requested
 *   detail     1 find + 1 parent-links find for the path, plus 3 aggregations for counts
 *   ORG 3      + 1 aggregation for leadership when asked for (admins), whatever the page size;
 *              the vacancy filter adds 1 aggregation.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { buildSearchRegex } from '../../utils/regex';
import { Department, IDepartmentDocument, departmentNameKey } from './department.model';
import { DepartmentMembership } from './department-membership.model';
import { DepartmentCompatibilityService } from './department-compatibility.service';
import { DepartmentValidationService, isObjectId } from './department-validation.service';
import { OrganizationHierarchyService } from './organization-hierarchy.service';
import { departmentIdsWithEffectiveHead, leadershipFor } from './department-leadership.queries';
import type {
    DepartmentCounts,
    DepartmentDetail,
    DepartmentHierarchyNode,
    DepartmentOption,
    DepartmentStatus,
    DepartmentSummary,
    PaginationMeta,
} from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? new Date(String(d)).toISOString() : null);

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export type DepartmentSortField = 'name' | 'code' | 'sortOrder' | 'createdAt' | 'updatedAt';
export interface DepartmentListQuery {
    page?: number;
    limit?: number;
    search?: string;
    /** Statuses to include. Default: ACTIVE and INACTIVE (archived ones only when asked for). */
    statuses?: DepartmentStatus[];
    /** A department id, or 'root' for top-level departments. */
    parentId?: string;
    sort?: DepartmentSortField;
    order?: 'asc' | 'desc';
    includeCounts?: boolean;
    /** ORG 3 (Company Admins only, decided by the controller): head and assistant heads per item. */
    includeLeadership?: boolean;
    /** ORG 3 (Company Admins only): departments without an effective head, or with one. */
    leadership?: 'VACANT' | 'ASSIGNED';
    /** Options only: resolve these ids (selected values across pages). */
    ids?: string[];
}

const SUMMARY_FIELDS = 'name normalizedName code description parentDepartmentId icon color status sortOrder createdAt updatedAt version';
const OPTION_FIELDS = 'name normalizedName code status parentDepartmentId sortOrder';
const SORT_FIELDS: Record<DepartmentSortField, string> = {
    name: 'normalizedName', code: 'normalizedCode', sortOrder: 'sortOrder', createdAt: 'createdAt', updatedAt: 'updatedAt',
};

export const toOption = (d: any): DepartmentOption => ({
    id: String(d._id),
    name: d.name,
    code: d.code ?? null,
    status: d.status,
    parentDepartmentId: d.parentDepartmentId ? String(d.parentDepartmentId) : null,
});

export const toSummary = (d: any, counts: DepartmentCounts | null): DepartmentSummary => ({
    ...toOption(d),
    description: d.description ?? null,
    icon: d.icon ?? null,
    color: d.color ?? null,
    sortOrder: d.sortOrder ?? 0,
    counts,
    createdAt: iso(d.createdAt),
    updatedAt: iso(d.updatedAt),
    version: d.version ?? 0,
});

const pagination = (page: number, limit: number, total: number): PaginationMeta => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { page, limit, total, totalPages, hasNextPage: page < totalPages };
};

export class DepartmentService {
    // ── Resolving ──────────────────────────────────────────────────────────────

    /** A department of this company, or null (another company's department is null too). */
    static async resolveById(companyId: string, departmentId: string, fields = SUMMARY_FIELDS): Promise<any | null> {
        if (!isObjectId(departmentId) || !isObjectId(companyId)) return null;
        return Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) }).select(fields).lean();
    }

    /** Departments of this company among `ids` (unknown and foreign ids dropped). */
    static async resolveMany(companyId: string, ids: string[], fields = OPTION_FIELDS): Promise<any[]> {
        const valid = [...new Set(ids.filter((id) => isObjectId(id)))];
        if (valid.length === 0) return [];
        return Department.find({ companyId: toOid(companyId), _id: { $in: valid.map(toOid) } }).select(fields).lean();
    }

    /** Whether a department exists in this company and is ACTIVE (selectable for new links). */
    static async isAvailable(companyId: string, departmentId: string): Promise<boolean> {
        if (!isObjectId(departmentId)) return false;
        return Boolean(await Department.exists({ _id: toOid(departmentId), companyId: toOid(companyId), status: 'ACTIVE' }));
    }

    // ── Counts ─────────────────────────────────────────────────────────────────

    /** Active members, live teams and live subdepartments per department: three aggregations for the whole set. */
    static async countsFor(companyId: string, departmentIds: string[]): Promise<Map<string, DepartmentCounts>> {
        const result = new Map<string, DepartmentCounts>(departmentIds.map((id) => [id, { activeMembers: 0, teams: 0, subdepartments: 0 }]));
        if (departmentIds.length === 0) return result;
        const ids = departmentIds.map(toOid);
        const company = toOid(companyId);
        const [members, teams, children] = await Promise.all([
            DepartmentMembership.aggregate([
                { $match: { companyId: company, departmentId: { $in: ids }, status: 'ACTIVE' } },
                { $group: { _id: '$departmentId', n: { $sum: 1 } } },
            ]),
            DepartmentCompatibilityService.teamCounts(companyId, departmentIds),
            Department.aggregate([
                { $match: { companyId: company, parentDepartmentId: { $in: ids }, status: { $ne: 'ARCHIVED' } } },
                { $group: { _id: '$parentDepartmentId', n: { $sum: 1 } } },
            ]),
        ]);
        for (const row of members) result.get(String(row._id))!.activeMembers = row.n;
        for (const [id, n] of teams) if (result.has(id)) result.get(id)!.teams = n;
        for (const row of children) result.get(String(row._id))!.subdepartments = row.n;
        return result;
    }

    // ── Lists ──────────────────────────────────────────────────────────────────

    private static listFilter(companyId: string, query: DepartmentListQuery, visibleIds: string[] | null): Record<string, unknown> {
        const filter: Record<string, unknown> = { companyId: toOid(companyId) };
        const statuses = query.statuses?.length ? query.statuses : (['ACTIVE', 'INACTIVE'] as DepartmentStatus[]);
        filter.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
        if (query.parentId === 'root') filter.parentDepartmentId = null;
        else if (query.parentId) filter.parentDepartmentId = isObjectId(query.parentId) ? toOid(query.parentId) : toOid('0'.repeat(24));
        const search = (query.search || '').trim();
        if (search) {
            const regex = buildSearchRegex(search.toLocaleLowerCase('en-US'));
            filter.$or = [{ normalizedName: regex }, { normalizedCode: buildSearchRegex(search.toUpperCase()) }];
        }
        if (visibleIds) filter._id = { $in: visibleIds.filter(isObjectId).map(toOid) };
        return filter;
    }

    private static page(query: DepartmentListQuery) {
        const limit = Math.min(Math.max(Math.trunc(query.limit || DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
        const page = Math.max(Math.trunc(query.page || 1), 1);
        return { page, limit, skip: (page - 1) * limit };
    }

    private static sort(query: DepartmentListQuery): Record<string, 1 | -1> {
        const direction = query.order === 'desc' ? -1 : 1;
        const field = SORT_FIELDS[query.sort ?? 'sortOrder'] ?? 'sortOrder';
        const sort: Record<string, 1 | -1> = { [field]: direction };
        if (field !== 'normalizedName') sort.normalizedName = 1;
        sort._id = 1;
        return sort;
    }

    /** Paginated summaries. @param visibleIds null: every department of the company */
    static async list(companyId: string, query: DepartmentListQuery, visibleIds: string[] | null) {
        const { page, limit, skip } = this.page(query);
        const filter = this.listFilter(companyId, query, visibleIds);
        if (query.leadership) {
            // ORG 3 vacancy filter: one aggregation for the company's heads, then an id condition.
            const headed = [...await departmentIdsWithEffectiveHead(companyId)].map(toOid);
            const condition = query.leadership === 'VACANT' ? { _id: { $nin: headed } } : { _id: { $in: headed } };
            if (filter._id) filter.$and = [{ _id: filter._id }, condition];
            else Object.assign(filter, condition);
            if (filter.$and) delete filter._id;
        }
        const [rows, total] = await Promise.all([
            Department.find(filter).select(SUMMARY_FIELDS).sort(this.sort(query)).skip(skip).limit(limit).lean(),
            Department.countDocuments(filter),
        ]);
        const ids = rows.map((r: any) => String(r._id));
        const [counts, leadership] = await Promise.all([
            query.includeCounts ? this.countsFor(companyId, ids) : Promise.resolve(null),
            query.includeLeadership ? leadershipFor(companyId, ids) : Promise.resolve(null),
        ]);
        return {
            items: rows.map((r: any) => ({
                ...toSummary(r, counts ? counts.get(String(r._id)) ?? null : null),
                ...(leadership ? { leadership: leadership.get(String(r._id)) ?? null } : {}),
            })),
            pagination: pagination(page, limit, total),
        };
    }

    /** Small option records for selectors; `ids` resolves selected values whatever page they are on. */
    static async options(companyId: string, query: DepartmentListQuery, visibleIds: string[] | null) {
        if (query.ids?.length) {
            const allowed = visibleIds ? new Set(visibleIds) : null;
            const rows = await this.resolveMany(companyId, query.ids.slice(0, MAX_PAGE_SIZE));
            const items = rows.filter((r: any) => !allowed || allowed.has(String(r._id))).map(toOption);
            return { items, pagination: pagination(1, Math.max(items.length, 1), items.length) };
        }
        const { page, limit, skip } = this.page(query);
        const filter = this.listFilter(companyId, { ...query, statuses: query.statuses?.length ? query.statuses : ['ACTIVE'] }, visibleIds);
        const [rows, total] = await Promise.all([
            Department.find(filter).select(OPTION_FIELDS).sort(this.sort({ ...query, sort: query.sort ?? 'name' })).skip(skip).limit(limit).lean(),
            Department.countDocuments(filter),
        ]);
        return { items: rows.map(toOption), pagination: pagination(page, limit, total) };
    }

    /** The tree, built in memory from one query. */
    static async hierarchy(companyId: string, options: { statuses?: DepartmentStatus[]; includeCounts?: boolean; includeLeadership?: boolean }, visibleIds: string[] | null): Promise<{ roots: DepartmentHierarchyNode[]; total: number; maxDepth: number }> {
        const filter = this.listFilter(companyId, { statuses: options.statuses }, visibleIds);
        const rows = await Department.find(filter).select(OPTION_FIELDS).lean();
        const nodes = rows.map((r: any) => ({ ...toOption(r), sortOrder: r.sortOrder ?? 0, normalizedName: r.normalizedName }));
        const ids = nodes.map((n) => n.id);
        const [counts, leadership] = await Promise.all([
            options.includeCounts ? this.countsFor(companyId, ids) : Promise.resolve(null),
            options.includeLeadership ? leadershipFor(companyId, ids) : Promise.resolve(null),
        ]);
        const { roots, maxDepth } = OrganizationHierarchyService.build(nodes, counts, leadership);
        return { roots, total: nodes.length, maxDepth };
    }

    /**
     * One department with its ancestor path. The path is limited to departments the caller may
     * see (`visibleIds`); null when the department is not in this company or not visible.
     */
    static async detail(companyId: string, departmentId: string, visibleIds: string[] | null, includeCounts: boolean, includeLeadership = false): Promise<DepartmentDetail | null> {
        if (visibleIds && !visibleIds.includes(String(departmentId))) return null;
        const department = await this.resolveById(companyId, departmentId);
        if (!department) return null;
        let path: DepartmentOption[] = [];
        if (department.parentDepartmentId) {
            const all = await Department.find({ companyId: toOid(companyId) }).select(OPTION_FIELDS).lean();
            const byId = new Map(all.map((d: any) => [String(d._id), toOption(d)]));
            const allowed = visibleIds ? new Set(visibleIds) : null;
            path = OrganizationHierarchyService.pathTo(String(department._id), byId).filter((p) => !allowed || allowed.has(p.id));
        }
        const id = String(department._id);
        const [counts, leadership] = await Promise.all([
            includeCounts ? this.countsFor(companyId, [id]).then((m) => m.get(id) ?? null) : Promise.resolve(null),
            includeLeadership ? leadershipFor(companyId, [id]).then((m) => m.get(id) ?? null) : Promise.resolve(undefined),
        ]);
        return { ...toSummary(department, counts), ...(leadership !== undefined ? { leadership } : {}), path };
    }

    // ── Dependencies ───────────────────────────────────────────────────────────

    /**
     * What depends on a department, for the archival decision in ORG 2 (counts only).
     * Archiving with dependents is ORG 2's decision; this only reports them.
     */
    static async archivalDependencies(companyId: string, departmentId: string) {
        const department = await this.resolveById(companyId, departmentId, '_id status');
        if (!department) throw AppError.notFound('Department not found');
        const counts = (await this.countsFor(companyId, [departmentId])).get(departmentId)!;
        return { ...counts, hasDependents: counts.activeMembers + counts.teams + counts.subdepartments > 0 };
    }

    // ── Internal creation (tests, migration tooling; ORG 2 adds the HTTP workflow) ─

    static async createInternal(companyId: string, actorUserId: string, input: {
        name: string; code?: string | null; description?: string | null; parentDepartmentId?: string | null;
        icon?: string | null; color?: string | null; status?: DepartmentStatus; sortOrder?: number;
    }): Promise<IDepartmentDocument> {
        const { name, normalizedName } = DepartmentValidationService.validateName(input.name);
        const { code, normalizedCode } = DepartmentValidationService.validateCode(input.code);
        const parentId = await DepartmentValidationService.assertValidParent(companyId, null, input.parentDepartmentId);
        await DepartmentValidationService.assertNameAvailable(companyId, normalizedName, parentId);
        await DepartmentValidationService.assertCodeAvailable(companyId, normalizedCode);
        const status = input.status ?? 'ACTIVE';
        try {
            return await Department.create({
                companyId: toOid(companyId), name, normalizedName, code, normalizedCode,
                description: input.description ?? null, parentDepartmentId: parentId,
                icon: input.icon ?? null, color: input.color ?? null, status, sortOrder: input.sortOrder ?? 0,
                nameKey: departmentNameKey(parentId, normalizedName, status),
                createdBy: toOid(actorUserId),
                ...(status === 'ARCHIVED' ? { archivedAt: new Date(), archivedBy: toOid(actorUserId) } : {}),
            });
        } catch (error: any) {
            if (error?.code === 11000) {
                const name = /nameKey|live_name/.test(String(error?.message));
                throw AppError.conflict(
                    name ? 'A department with this name already exists here' : 'This department code is already used in your organization',
                    { code: name ? 'NAME_TAKEN' : 'CODE_TAKEN' },
                );
            }
            throw error;
        }
    }

    /**
     * Moves a department under another parent (or to the top with null), with every parent rule
     * and optimistic concurrency. Internal in ORG 1 (tests); ORG 2 exposes it.
     */
    static async moveInternal(companyId: string, departmentId: string, actorUserId: string, parentId: string | null, expectedVersion?: number) {
        if (!isObjectId(departmentId)) throw AppError.notFound('Department not found');
        const department = await Department.findOne({ _id: toOid(departmentId), companyId: toOid(companyId) });
        if (!department) throw AppError.notFound('Department not found');
        if (expectedVersion !== undefined && department.version !== expectedVersion) {
            throw AppError.conflict('This department was changed by someone else. Reload and try again.');
        }
        const parent = await DepartmentValidationService.assertValidParent(companyId, departmentId, parentId);
        await DepartmentValidationService.assertNameAvailable(companyId, department.normalizedName, parent, departmentId);
        department.parentDepartmentId = parent;
        department.nameKey = departmentNameKey(parent, department.normalizedName, department.status);
        department.updatedBy = toOid(actorUserId);
        try {
            return await department.save();
        } catch (error: any) {
            if (error?.name === 'VersionError') throw AppError.conflict('This department was changed by someone else. Reload and try again.');
            throw error;
        }
    }
}

export default DepartmentService;
