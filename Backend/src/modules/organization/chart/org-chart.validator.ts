/**
 * Query validation for /organization-chart (ORG 10C). Strict: unknown parameters are refused.
 * The company and the viewer come from the session; ids are checked for shape only (the service
 * decides visibility and reports what the viewer may not see as not found).
 */
import { z } from 'zod';
import { CHART_VIEWS } from './org-chart.types';

const objectId = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const page = z.coerce.number().int().min(1).max(10_000).optional();
const bool = z.enum(['true', 'false']).optional();

export const NODE_ID = /^(?:(?:company|dept|team):[a-f0-9]{24}|pos:(?:dept|team):[a-f0-9]{24}:[a-f0-9]{24})$/i;
export const nodeIdSchema = z.string().trim().regex(NODE_ID, 'Invalid node');

const filters = {
    status: z.enum(['ACTIVE', 'INACTIVE', 'ALL']).optional(),
    departmentId: objectId.optional(),
    teamId: objectId.optional(),
    position: z.enum(['HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER']).optional(),
    activeDelegation: bool,
    membership: z.enum(['PRIMARY', 'SECONDARY', 'ALL']).optional(),
};

export const hierarchyQuerySchema = z.object({
    view: z.enum(CHART_VIEWS).optional(),
    rootId: nodeIdSchema.optional(),
    depth: z.coerce.number().int().min(1).max(6).optional(),
    ...filters,
}).strict();

export const childrenQuerySchema = z.object({
    view: z.enum(CHART_VIEWS).optional(),
    page,
    limit: z.coerce.number().int().min(1).max(100).optional(),
    search: z.string().trim().max(80).optional(),
    ...filters,
}).strict();

export const searchQuerySchema = z.object({ q: z.string().trim().min(1).max(80), page }).strict();
export const pageQuerySchema = z.object({ page }).strict();
export const exportQuerySchema = z.object({
    format: z.enum(['json', 'csv']).optional(),
    rootId: nodeIdSchema.optional(),
    includeMembers: bool,
    // ORG 12B: chunks of the full export (see EXPORT_CHUNK); the export itself is not limited.
    offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
    limit: z.coerce.number().int().min(1).max(5000).optional(),
}).strict();
export const idSchema = objectId;
