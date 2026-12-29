/**
 * Request validation for /organization-approvals (ORG 9). Strict: unknown fields are refused.
 * The company, the requester and every relationship come from the session and the records.
 */
import { z } from 'zod';
import { swapInputSchema, transferBasisSchema, transferInputSchema } from '../transfers/org-transfer.validator';
import { bulkInput, membershipBasisSchema, membershipChangeSchema } from '../memberships/membership.validator';
import { teamCreateSchema } from '../../teams/organization/team-organization.validator';
import { APPROVER_TYPES, REQUEST_STATUSES, REQUEST_TYPES, STAGE_MODES, STAGE_STRATEGIES } from './approval.types';
import { REQUEST_TABS } from './approval-request.service';

const objectId = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reason = z.string().trim().max(1000).optional().nullable();
const page = z.coerce.number().int().min(1).max(100_000).optional();
const limit = z.coerce.number().int().min(1).max(100).optional();
const version = z.number().int().min(0);

const approverRule = z.object({ type: z.enum(APPROVER_TYPES), companyMemberId: objectId.optional().nullable() }).strict();
const stage = z.object({
    key: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/i, 'Invalid stage key'),
    name: z.string().trim().min(1).max(80),
    order: z.number().int().min(1).max(20).optional(),
    approvers: z.array(approverRule).min(1).max(20),
    strategy: z.enum(STAGE_STRATEGIES).default('ANY_ONE'),
    deadlineHours: z.number().int().min(1).max(24 * 90).optional().nullable(),
}).strict();

export const workflowConfigSchema = z.object({
    name: z.string().trim().min(2).max(120),
    requestType: z.enum(REQUEST_TYPES),
    departmentId: objectId.optional().nullable(),
    teamId: objectId.optional().nullable(),
    includeSubdepartments: z.boolean().default(true),
    enabled: z.boolean().default(false),
    stageMode: z.enum(STAGE_MODES).default('SEQUENTIAL'),
    stages: z.array(stage).min(1).max(10),
    reminder: z.object({ enabled: z.boolean(), everyHours: z.number().int().min(1).max(24 * 14), maxReminders: z.number().int().min(0).max(20) }).strict().default({ enabled: true, everyHours: 24, maxReminders: 3 }),
    escalation: z.object({ enabled: z.boolean(), afterHours: z.number().int().min(1).max(24 * 60), to: z.enum(['COMPANY_ADMIN', 'PARENT_DEPARTMENT_HEAD']) }).strict().default({ enabled: false, afterHours: 72, to: 'COMPANY_ADMIN' }),
    reasons: z.object({ submit: z.boolean(), approve: z.boolean() }).strict().default({ submit: false, approve: false }),
    cancellation: z.object({ requesterMayWithdraw: z.boolean(), adminMayCancel: z.boolean() }).strict().default({ requesterMayWithdraw: true, adminMayCancel: true }),
    requireForCompanyAdmins: z.boolean().default(false),
    expireAfterDays: z.number().int().min(1).max(365).optional().nullable(),
    separateApprovers: z.boolean().default(true),
}).strict();

export const createWorkflowSchema = z.object({ workflow: workflowConfigSchema }).strict();
export const updateWorkflowSchema = z.object({ workflow: workflowConfigSchema, version }).strict();
export const workflowVersionSchema = z.object({ version }).strict();
export const restoreWorkflowSchema = z.object({ revision: z.number().int().min(1), version }).strict();
const units = z.object({
    departmentIds: z.array(objectId).max(20).default([]),
    teamIds: z.array(objectId).max(20).default([]),
    sourceDepartmentId: objectId.optional().nullable(),
    destinationDepartmentId: objectId.optional().nullable(),
    sourceTeamId: objectId.optional().nullable(),
    destinationTeamId: objectId.optional().nullable(),
}).strict();
export const previewWorkflowSchema = z.object({ workflow: workflowConfigSchema, units: units.default({ departmentIds: [], teamIds: [] }) }).strict();

export const workflowListQuerySchema = z.object({
    requestType: z.enum(REQUEST_TYPES).optional(),
    enabled: z.enum(['true', 'false']).optional(),
    departmentId: objectId.optional(),
    teamId: objectId.optional(),
    search: z.string().trim().max(100).optional(),
    page, limit,
}).strict();
export const revisionsQuerySchema = z.object({ page, limit }).strict();

/** ORG 10A: the team creation body without its reason (the request carries the reason). */
export const teamCreationSchema = teamCreateSchema.omit({ reason: true });

/** One operation: exactly one of transfer / swap / membership / bulkMembership / teamCreation. */
const operation = z.object({
    transfer: transferInputSchema.optional(),
    swap: swapInputSchema.optional(),
    membership: membershipChangeSchema.optional(),
    bulkMembership: bulkInput.optional(),
    teamCreation: teamCreationSchema.optional(),
}).strict().refine((o) => [o.transfer, o.swap, o.membership, o.bulkMembership, o.teamCreation].filter(Boolean).length === 1, 'Give exactly one operation');

export const checkSchema = z.object({ operation }).strict();
export const submitSchema = z.object({
    operation,
    /**
     * The preview's basis (transfer / swap: TransferBasis; membership and bulk membership:
     * MembershipBasis). Team creation has no preview basis (validated at submission and execution).
     */
    basis: z.union([transferBasisSchema, membershipBasisSchema]).optional(),
    reason,
    draft: z.boolean().optional(),
}).strict().refine((b) => !!b.operation.teamCreation || !!b.basis, { message: 'The preview basis is required', path: ['basis'] });

export const decideSchema = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), reason, version }).strict();
export const commentSchema = z.object({ comment: z.string().trim().min(1).max(2000) }).strict();
export const versionReasonSchema = z.object({ version, reason }).strict();
export const escalateSchema = z.object({ reason }).strict();
export const reassignSchema = z.object({ companyMemberId: objectId, version, reason }).strict();

export const requestListQuerySchema = z.object({
    tab: z.enum(REQUEST_TABS).optional(),
    requestType: z.enum(REQUEST_TYPES).optional(),
    status: z.enum(REQUEST_STATUSES).optional(),
    departmentId: objectId.optional(),
    teamId: objectId.optional(),
    search: z.string().trim().max(100).optional(),
    page, limit,
}).strict();

export const idSchema = objectId;
