/**
 * Validation of the organization team endpoints (ORG 4H). Bodies are strict: unknown fields
 * (companyId, leadId, memberIds, managerIds…) are refused, so these endpoints can only make the
 * changes they describe. Queries ignore unknown parameters and refuse invalid values.
 */
import { z } from 'zod';
import { TEAM_STATUSES } from './team-organization.types';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const positiveInt = (max = 100_000) => z.coerce.number().int().min(1).max(max);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const reason = z.string().trim().max(500).optional().nullable();
const version = z.number().int().min(0);
const leadershipVersion = z.number().int().min(0);
const color = z.string().trim().regex(/^#(?:[0-9a-fA-F]{3}){1,2}$/, 'Color must be a hex value such as #1E90FF');
const icon = z.string().trim().regex(/^[a-z0-9-]{1,40}$/, 'Icon must be a short icon key');
const code = z.string().trim().max(20).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Use letters, digits, - or _');
const resultingPosition = z.enum(['TEAM_OPERATOR', 'TEAM_MEMBER']);
const position = z.enum(['TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER']);

const statuses = z.string().max(60).transform((value, ctx) => {
    const parts = value.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (parts.includes('ALL')) return [...TEAM_STATUSES];
    for (const part of parts) {
        if (!(TEAM_STATUSES as readonly string[]).includes(part)) { ctx.addIssue({ code: 'custom', message: 'Unknown status' }); return z.NEVER; }
    }
    return [...new Set(parts)] as (typeof TEAM_STATUSES)[number][];
});

export const teamIdSchema = objectId;
export const companyMemberIdSchema = objectId;

export const teamListQuerySchema = z.object({
    page: positiveInt().optional(),
    limit: positiveInt(100).optional(),
    search: z.string().max(100).optional(),
    status: statuses.optional(),
    departmentId: objectId.optional(),
    includeSubdepartments: bool.optional(),
    unmapped: bool.optional(),
    lead: z.enum(['VACANT', 'ASSIGNED']).optional(),
}).refine((q) => !(q.departmentId && q.unmapped), { message: 'Choose a department or Teams Without Department, not both', path: ['unmapped'] });

/** ORG 6B: statistics for the same filters as the list. */
export const teamStatsQuerySchema = z.object({
    search: z.string().max(100).optional(),
    status: statuses.optional(),
    departmentId: objectId.optional(),
    includeSubdepartments: bool.optional(),
    unmapped: bool.optional(),
}).refine((q) => !(q.departmentId && q.unmapped), { message: 'Choose a department or Teams Without Department, not both', path: ['unmapped'] });

export const teamPageQuerySchema = z.object({ page: positiveInt().optional(), limit: positiveInt(100).optional(), positionsOnly: bool.optional() });
export const teamPositionsQuerySchema = z.object({ page: positiveInt().optional(), limit: positiveInt(100).optional(), search: z.string().max(100).optional() });
export const teamDependenciesQuerySchema = z.object({ departmentId: objectId.optional() });

export const teamEligibleQuerySchema = z.object({
    search: z.string().max(100).optional(),
    page: positiveInt().optional(),
    limit: positiveInt(100).optional(),
    position: position.optional(),
    departmentId: objectId.optional(),
    designationId: objectId.optional(),
    inTeamId: objectId.optional(),
});

const teamFields = {
    name: z.string().trim().min(1, 'Team name is required').max(150),
    code: z.union([code, z.literal(''), z.null()]),
    description: z.union([z.string().trim().max(2000), z.null()]),
    color: z.union([color, z.literal(''), z.null()]),
    icon: z.union([icon, z.literal(''), z.null()]),
    sortOrder: z.number().int().min(0).max(100_000),
};

export const teamCreateSchema = z.object({
    ...teamFields,
    code: teamFields.code.optional(),
    description: teamFields.description.optional(),
    color: teamFields.color.optional(),
    icon: teamFields.icon.optional(),
    sortOrder: teamFields.sortOrder.optional(),
    /** ORG 6A: required (Department is mandatory for new teams). */
    departmentId: objectId,
    /** ORG 6A: optional sub-department of departmentId; it owns the team when given. */
    subDepartmentId: z.union([objectId, z.null()]).optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    /** ORG 6A: people and projects, created with the team in one transaction. */
    leadCompanyMemberId: z.union([objectId, z.null()]).optional(),
    operatorCompanyMemberIds: z.array(objectId).max(100).optional(),
    memberCompanyMemberIds: z.array(objectId).max(100).optional(),
    projectIds: z.array(objectId).max(100).optional(),
    reason,
}).strict();

/** ORG 6B: link or unlink projects from the team details Projects tab. */
export const teamProjectsSchema = z.object({ projectIds: z.array(objectId).min(1).max(100), reason }).strict();

/** ORG 6D: Teams Without Department. */
export const teamMappingPreviewSchema = z.object({ teamIds: z.array(objectId).min(1).max(50), departmentId: objectId }).strict();
export const teamMappingSchema = z.object({
    teams: z.array(z.object({ teamId: objectId, version }).strict()).min(1).max(50),
    departmentId: objectId,
    conflictResolution: z.enum(['KEEP_CURRENT', 'ADD_SECONDARY_MEMBERSHIP']),
    confirm: z.literal(true),
    reason,
}).strict();

export const teamUpdateSchema = z.object({
    version,
    name: teamFields.name.optional(),
    code: teamFields.code.optional(),
    description: teamFields.description.optional(),
    color: teamFields.color.optional(),
    icon: teamFields.icon.optional(),
    sortOrder: teamFields.sortOrder.optional(),
    reason,
}).strict();

/** Linking needs an explicit confirmation: the admin saw the preview. */
export const teamDepartmentSchema = z.object({ version, departmentId: z.union([objectId, z.null()]), confirm: z.literal(true), reason }).strict();
export const teamLifecycleSchema = z.object({ version, reason }).strict();
export const teamRestoreSchema = z.object({ version, reason, departmentId: z.union([objectId, z.null()]).optional() }).strict();

export const teamLeadSchema = z.object({ companyMemberId: objectId, leadershipVersion, previousLeadPosition: resultingPosition.optional(), reason }).strict();

export const teamPositionSchema = z.object({
    position,
    leadershipVersion,
    previousLeadPosition: resultingPosition.optional(),
    reportsToCompanyMemberId: z.union([objectId, z.null()]).optional(),
    reassignReportsTo: z.union([objectId, z.null()]).optional(),
    reason,
}).strict();

export const teamRemoveMemberSchema = z.object({ leadershipVersion, reassignReportsTo: z.union([objectId, z.null()]).optional(), reason }).strict();
export const teamReportingSchema = z.object({ reportsToCompanyMemberId: z.union([objectId, z.null()]), leadershipVersion, reason }).strict();

export const teamMembersPreviewSchema = z.object({ companyMemberIds: z.array(objectId).min(1).max(100), position: resultingPosition }).strict();
export const teamMembersAddSchema = z.object({
    companyMemberIds: z.array(objectId).min(1).max(100),
    position: resultingPosition,
    reportsToCompanyMemberId: z.union([objectId, z.null()]).optional(),
    reason,
    // ORG 7D: people outside the team's department: KEEP (default: no membership created) or
    // ADD_SECONDARY (a secondary membership in the team's department). Transfers use the transfer wizard.
    departmentMembership: z.enum(['KEEP', 'ADD_SECONDARY']).optional(),
}).strict();
