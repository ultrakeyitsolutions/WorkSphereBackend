/**
 * Request validation for /organization-delegations (ORG 8). Strict: unknown fields are refused.
 * The company and the actor come from the session; every relationship is read from the records.
 */
import { z } from 'zod';
import { DELEGATION_SCOPES, DELEGATION_STATUSES, DELEGATION_TYPES } from './delegation.types';

const objectId = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reason = z.string().trim().max(500).optional().nullable();
const dateTime = z.string().trim().min(10).max(40).refine((v) => Number.isFinite(new Date(v).getTime()), 'Invalid date');
const page = z.coerce.number().int().min(1).max(100_000).optional();
const permissionKey = z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'Invalid permission');

export const delegationInputSchema = z.object({
    type: z.enum(DELEGATION_TYPES),
    sourceCompanyMemberId: objectId,
    delegateCompanyMemberId: objectId,
    departmentId: objectId.optional().nullable(),
    teamId: objectId.optional().nullable(),
    permissions: z.array(permissionKey).max(50).default([]),
    resourceScope: z.enum(DELEGATION_SCOPES).optional().nullable(),
    startAt: dateTime,
    endAt: dateTime,
    reason,
    leaveRequestId: objectId.optional().nullable(),
}).strict();

export const createSchema = z.object({ delegation: delegationInputSchema, draft: z.boolean().optional() }).strict();
export const previewSchema = z.object({ delegation: delegationInputSchema, excludeId: objectId.optional() }).strict();
export const updateDraftSchema = z.object({ delegation: delegationInputSchema, version: z.number().int().min(0) }).strict();
export const versionSchema = z.object({ version: z.number().int().min(0), reason }).strict();
export const suspendSchema = z.object({ version: z.number().int().min(0), reason: z.string().trim().min(3).max(500) }).strict();
export const extendSchema = z.object({ version: z.number().int().min(0), endAt: dateTime, reason }).strict();

export const listQuerySchema = z.object({
    status: z.enum(DELEGATION_STATUSES).optional(),
    type: z.enum(DELEGATION_TYPES).optional(),
    departmentId: objectId.optional(),
    teamId: objectId.optional(),
    companyMemberId: objectId.optional(),
    search: z.string().trim().max(100).optional(),
    expiringSoon: z.enum(['true', 'false']).optional(),
    page, limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export const mineQuerySchema = z.object({
    direction: z.enum(['TO_ME', 'BY_ME']).optional(),
    current: z.enum(['true', 'false']).optional(),
    page, limit: z.coerce.number().int().min(1).max(50).optional(),
}).strict();

export const actingQuerySchema = z.object({ departmentId: objectId.optional(), teamId: objectId.optional(), companyMemberId: objectId.optional() }).strict();
export const historyQuerySchema = z.object({ page, limit: z.coerce.number().int().min(1).max(100).optional() }).strict();
export const eligibleQuerySchema = z.object({
    type: z.enum(DELEGATION_TYPES),
    departmentId: objectId.optional(),
    teamId: objectId.optional(),
    sourceCompanyMemberId: objectId.optional(),
    search: z.string().trim().max(100).optional(),
    page,
}).strict();
export const idSchema = objectId;
