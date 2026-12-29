/**
 * Request validation for /organization-memberships (ORG 7). Strict: unknown fields are refused.
 * The company, the actor and every relationship come from the session and the server's records,
 * never from the body.
 */
import { z } from 'zod';

const objectId = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reason = z.string().trim().max(500).optional().nullable();
const page = z.coerce.number().int().min(1).max(100_000).optional();

const resolution = z.object({
    teams: z.enum(['KEEP', 'END']).optional(),
    leadership: z.literal('END').optional(),
    replacementPrimaryMembershipId: z.union([objectId, z.null()]).optional(),
}).strict();

export const membershipChangeSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('ADD'), companyMemberId: objectId,
        departments: z.array(z.object({ departmentId: objectId, primary: z.boolean().optional() }).strict()).min(1).max(20),
    }).strict(),
    z.object({
        kind: z.literal('CHANGE_PRIMARY'), companyMemberId: objectId, departmentId: objectId,
        previousPrimary: z.enum(['KEEP_AS_SECONDARY', 'END']), resolution: resolution.optional(),
    }).strict(),
    // The replacement is required (null = no primary): an explicit decision, never a default.
    z.object({ kind: z.literal('CONVERT_TO_SECONDARY'), companyMemberId: objectId, membershipId: objectId, replacementPrimaryMembershipId: z.union([objectId, z.null()]) }).strict(),
    z.object({ kind: z.literal('SUSPEND'), companyMemberId: objectId, membershipId: objectId, resolution: resolution.optional() }).strict(),
    z.object({ kind: z.literal('REACTIVATE'), companyMemberId: objectId, membershipId: objectId, asPrimary: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal('END'), companyMemberId: objectId, membershipId: objectId, resolution: resolution.optional() }).strict(),
]);

const basis = z.object({
    departments: z.record(z.string(), z.number().int().min(0)),
    memberships: z.record(z.string(), z.number().int().min(0)),
}).strict();

export const membershipPreviewSchema = z.object({ change: membershipChangeSchema }).strict();
export const membershipApplySchema = z.object({ change: membershipChangeSchema, basis, confirm: z.literal(true), reason }).strict();

export const bulkInput = z.object({
    companyMemberIds: z.array(objectId).min(1).max(100),
    departmentIds: z.array(objectId).min(1).max(20),
    membershipType: z.enum(['PRIMARY', 'SECONDARY']),
}).strict();
export const bulkPreviewSchema = z.object({ bulk: bulkInput, page: z.number().int().min(1).max(10_000).optional(), filter: z.enum(['ALL', 'ISSUES', 'ELIGIBLE']).optional() }).strict();
export const bulkApplySchema = z.object({ bulk: bulkInput, basis, confirm: z.literal(true), reason }).strict();

export const historyQuerySchema = z.object({ page, limit: z.coerce.number().int().min(1).max(100).optional(), departmentId: objectId.optional() }).strict();

export const departmentMembersQuerySchema = z.object({
    filter: z.enum(['ALL', 'PRIMARY', 'SECONDARY', 'HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER', 'SUSPENDED']).optional(),
    search: z.string().trim().max(100).optional(),
    page, limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export const peopleQuerySchema = z.object({
    search: z.string().trim().max(100).optional(),
    departmentId: objectId.optional(),
    notInDepartmentId: objectId.optional(),
    includeInactive: z.enum(['true', 'false']).optional(),
    page, limit: z.coerce.number().int().min(1).max(50).optional(),
}).strict();

export const idSchema = objectId;

/** ORG 9: the same basis, for approval requests. */
export const membershipBasisSchema = basis;
