/**
 * Validation of transfer and swap requests (ORG 6E / 6F). Bodies are strict: unknown fields are
 * refused. Execution needs `confirm: true` and the `basis` the preview returned.
 */
import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reason = z.string().trim().max(500).optional().nullable();
const versions = z.object({ version: z.number().int().min(0), leadershipVersion: z.number().int().min(0) }).strict();
// ORG 7A: departments also carry membershipVersion (optional: previews made before ORG 7 still parse, and are stale).
const departmentVersions = z.object({ version: z.number().int().min(0), leadershipVersion: z.number().int().min(0), membershipVersion: z.number().int().min(0).optional() }).strict();
const basis = z.object({ teams: z.record(z.string(), versions), departments: z.record(z.string(), departmentVersions) }).strict();

const employee = z.object({
    kind: z.literal('EMPLOYEE'),
    companyMemberIds: z.array(objectId).min(1).max(50),
    source: z.object({ departmentId: objectId.optional().nullable(), teamId: objectId.optional().nullable() }).strict(),
    destination: z.object({
        departmentId: objectId.optional().nullable(),
        teamId: objectId.optional().nullable(),
        position: z.enum(['TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER']).optional().nullable(),
        reportsToCompanyMemberId: objectId.optional().nullable(),
        previousLeadPosition: z.enum(['TEAM_OPERATOR', 'TEAM_MEMBER']).optional().nullable(),
    }).strict(),
    departmentMembership: z.enum(['MOVE', 'ADD', 'KEEP']),
}).strict();

const team = z.object({
    kind: z.literal('TEAM'),
    teamId: objectId,
    destination: z.object({ departmentId: objectId }).strict(),
    memberResolution: z.enum(['KEEP_CURRENT', 'ADD_SECONDARY_MEMBERSHIP']),
}).strict();

const head = z.object({
    kind: z.literal('DEPARTMENT_HEAD'),
    companyMemberId: objectId,
    source: z.object({ departmentId: objectId }).strict(),
    destination: z.object({ departmentId: objectId, previousHeadPosition: z.enum(['ASSISTANT_HEAD', 'MEMBER']).optional().nullable() }).strict(),
    sourceMembership: z.enum(['END', 'KEEP_AS_MEMBER']),
}).strict();

export const transferInputSchema = z.discriminatedUnion('kind', [employee, team, head]);
// ORG 7A: `page` picks the page of per-person details; totals always cover everyone.
const subjectPage = z.number().int().min(1).max(10_000).optional();
export const transferPreviewSchema = z.object({ transfer: transferInputSchema, page: subjectPage }).strict();
export const transferExecuteSchema = z.object({ transfer: transferInputSchema, basis, confirm: z.literal(true), reason }).strict();

export const swapInputSchema = z.object({
    kind: z.enum(['DEPARTMENT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'TEAM_MEMBER']),
    mode: z.enum(['LEADERSHIP_ONLY', 'WITH_MEMBERSHIP']),
    a: z.object({ companyMemberId: objectId, unitId: objectId }).strict(),
    b: z.object({ companyMemberId: objectId, unitId: objectId }).strict(),
    previousPosition: z.enum(['ASSISTANT_HEAD', 'MEMBER', 'TEAM_OPERATOR', 'TEAM_MEMBER']).optional().nullable(),
    departmentMembership: z.enum(['MOVE', 'KEEP']).optional(),
}).strict().superRefine((s, ctx) => {
    if (s.a.companyMemberId === s.b.companyMemberId) ctx.addIssue({ code: 'custom', path: ['b', 'companyMemberId'], message: 'Choose two different people' });
    if (s.a.unitId === s.b.unitId) ctx.addIssue({ code: 'custom', path: ['b', 'unitId'], message: 'Choose two different units' });
    if (s.mode === 'LEADERSHIP_ONLY' && (s.kind === 'TEAM_OPERATOR' || s.kind === 'TEAM_MEMBER')) ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Operators and members are swapped with their memberships' });
    if (s.mode === 'LEADERSHIP_ONLY' && !s.previousPosition) ctx.addIssue({ code: 'custom', path: ['previousPosition'], message: 'Choose what each leader continues as' });
    if (s.kind === 'DEPARTMENT_HEAD' && s.previousPosition && !['ASSISTANT_HEAD', 'MEMBER'].includes(s.previousPosition)) ctx.addIssue({ code: 'custom', path: ['previousPosition'], message: 'Invalid position' });
    if (s.kind === 'TEAM_LEAD' && s.previousPosition && !['TEAM_OPERATOR', 'TEAM_MEMBER'].includes(s.previousPosition)) ctx.addIssue({ code: 'custom', path: ['previousPosition'], message: 'Invalid position' });
});
export const swapPreviewSchema = z.object({ swap: swapInputSchema, page: subjectPage }).strict();
export const swapExecuteSchema = z.object({ swap: swapInputSchema, basis, confirm: z.literal(true), reason }).strict();

export const transferHistoryQuerySchema = z.object({
    page: z.coerce.number().int().min(1).max(100_000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    companyMemberId: objectId.optional(),
    teamId: objectId.optional(),
    departmentId: objectId.optional(),
});

/** ORG 9: the same basis, for approval requests. */
export const transferBasisSchema = basis;
