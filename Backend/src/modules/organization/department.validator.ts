/**
 * Query validation for the read-only Department endpoints (ORG 1G). Unknown parameters are
 * ignored; invalid values are refused with 400 rather than silently widened.
 */
import { z } from 'zod';
import { DEPARTMENT_STATUSES } from './department.types';
import { MAX_PAGE_SIZE } from './department.service';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const positiveInt = (max?: number) => z.coerce.number().int().min(1).max(max ?? 100_000);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** `status=ACTIVE,INACTIVE`, `status=ALL` (archived included). */
const statuses = z.string().max(60).transform((value, ctx) => {
    const parts = value.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (parts.includes('ALL')) return [...DEPARTMENT_STATUSES];
    for (const part of parts) {
        if (!(DEPARTMENT_STATUSES as readonly string[]).includes(part)) {
            ctx.addIssue({ code: 'custom', message: 'Unknown status' });
            return z.NEVER;
        }
    }
    return [...new Set(parts)] as (typeof DEPARTMENT_STATUSES)[number][];
});

export const departmentListQuerySchema = z.object({
    page: positiveInt().optional(),
    limit: positiveInt(MAX_PAGE_SIZE).optional(),
    search: z.string().max(100).optional(),
    status: statuses.optional(),
    parentId: z.union([z.literal('root'), objectId]).optional(),
    sort: z.enum(['name', 'code', 'sortOrder', 'createdAt', 'updatedAt']).optional(),
    order: z.enum(['asc', 'desc']).optional(),
    includeCounts: bool.optional(),
    // ORG 3 (Company Admins only; ignored for others): leadership per item, and the vacancy filter.
    includeLeadership: bool.optional(),
    leadership: z.enum(['VACANT', 'ASSIGNED']).optional(),
});

export const departmentOptionsQuerySchema = departmentListQuerySchema.omit({ includeCounts: true, includeLeadership: true, leadership: true }).extend({
    ids: z.string().max(25 * MAX_PAGE_SIZE).transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
        .pipe(z.array(objectId).max(MAX_PAGE_SIZE)).optional(),
});

export const departmentHierarchyQuerySchema = z.object({
    status: statuses.optional(),
    includeCounts: bool.optional(),
    includeLeadership: bool.optional(),
});

export const departmentDetailQuerySchema = z.object({ includeCounts: bool.optional() });
export const departmentIdSchema = objectId;

// ── Management bodies (ORG 2C). Strict: unknown fields (status, companyId…) are refused. ──

const reason = z.string().trim().max(500).optional().nullable();
const version = z.number().int().min(0);
const nullableObjectId = z.union([objectId, z.null()]);
const color = z.string().trim().regex(/^#(?:[0-9a-fA-F]{3}){1,2}$/, 'Color must be a hex value such as #1E90FF');
const icon = z.string().trim().regex(/^[a-z0-9-]{1,40}$/, 'Icon must be a short icon key');
const departmentFields = {
    name: z.string().max(200),
    code: z.union([z.string().max(40), z.null()]),
    description: z.union([z.string().max(1000), z.null()]),
    parentDepartmentId: nullableObjectId,
    color: z.union([color, z.literal(''), z.null()]),
    icon: z.union([icon, z.literal(''), z.null()]),
    sortOrder: z.number().int().min(0).max(100_000),
};

export const departmentCreateSchema = z.object({
    ...departmentFields,
    name: departmentFields.name,
    code: departmentFields.code.optional(),
    description: departmentFields.description.optional(),
    parentDepartmentId: nullableObjectId.optional(),
    color: departmentFields.color.optional(),
    icon: departmentFields.icon.optional(),
    sortOrder: departmentFields.sortOrder.optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    reason,
}).strict();

export const departmentUpdateSchema = z.object({
    name: departmentFields.name.optional(),
    code: departmentFields.code.optional(),
    description: departmentFields.description.optional(),
    parentDepartmentId: nullableObjectId.optional(),
    color: departmentFields.color.optional(),
    icon: departmentFields.icon.optional(),
    sortOrder: departmentFields.sortOrder.optional(),
    version,
    reason,
}).strict();

export const departmentLifecycleSchema = z.object({ version, reason }).strict();
export const departmentDeactivateSchema = z.object({ version, reason, includeSubdepartments: z.boolean().optional() }).strict();
export const departmentRestoreSchema = z.object({ version, reason, parentDepartmentId: nullableObjectId.optional() }).strict();
export const departmentPageQuerySchema = z.object({ page: positiveInt().optional(), limit: positiveInt(MAX_PAGE_SIZE).optional() });
export const departmentCodeQuerySchema = z.object({ name: z.string().min(1).max(200) });

// ── Leadership (ORG 3). Strict bodies: companyId, actor and position fields of others are refused. ──

const leadershipVersion = z.number().int().min(0);
const resultingPosition = z.enum(['ASSISTANT_HEAD', 'MEMBER']);

export const leadershipAssignSchema = z.object({
    companyMemberId: objectId,
    leadershipVersion,
    reason,
    makePrimary: z.boolean().optional(),
}).strict();

export const leadershipReplaceSchema = leadershipAssignSchema.extend({
    previousHeadPosition: resultingPosition,
}).strict();

export const leadershipPositionSchema = z.object({
    position: z.enum(['HEAD', 'ASSISTANT_HEAD', 'MEMBER']),
    leadershipVersion,
    reason,
    previousHeadPosition: resultingPosition.optional(),
}).strict();

export const leadershipRemoveSchema = z.object({ leadershipVersion, reason }).strict();

export const leadershipEligibleQuerySchema = z.object({
    search: z.string().max(100).optional(),
    page: positiveInt().optional(),
    limit: positiveInt(MAX_PAGE_SIZE).optional(),
    position: z.enum(['HEAD', 'ASSISTANT_HEAD']).optional(),
});
