/**
 * Request validation for /organization-simulator (ORG 11). Strict: unknown fields are refused.
 * Ids are checked for shape here and against the company in the service.
 */
import { z } from 'zod';
import { SIM_POSITIONS, SIMULATION_MODES } from './simulator.types';

const oid = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const unit = z.object({ kind: z.enum(['DEPARTMENT', 'TEAM']), id: oid }).strict();
const position = z.enum(SIM_POSITIONS);
const permissionKey = z.string().trim().min(1).max(80);
const permissions = z.array(permissionKey).max(100);
const target = z.object({
    targetType: z.enum(['COMPANY', 'DEPARTMENT', 'SUB_DEPARTMENT', 'TEAM', 'ORGANIZATION_POSITION']),
    targetId: oid.nullable().optional(),
    position: z.enum(['HEAD', 'ASSISTANT_HEAD', 'TEAM_LEAD', 'TEAM_OPERATOR', 'MEMBER']).nullable().optional(),
    contextType: z.enum(['COMPANY', 'DEPARTMENT', 'TEAM']).nullable().optional(),
}).strict();
const rule = z.object({ permission: permissionKey, state: z.enum(['ALLOW', 'DENY', 'INHERIT']), scope: z.string().trim().max(40).nullable().optional() }).strict();

const changePosition = z.object({ kind: z.literal('CHANGE_POSITION'), unit, position }).strict();
const addMembership = z.object({ kind: z.literal('ADD_MEMBERSHIP'), departmentId: oid, primary: z.boolean(), position: position.nullable().optional() }).strict();
const removeMembership = z.object({ kind: z.literal('REMOVE_MEMBERSHIP'), departmentId: oid }).strict();
const teamTransfer = z.object({ kind: z.literal('TEAM_TRANSFER'), teamId: oid, toDepartmentId: oid }).strict();
const policy = z.object({ kind: z.literal('POLICY'), target, rules: z.array(rule).max(200).nullable().optional(), useDraft: z.boolean().optional() }).strict()
    .refine((c) => c.useDraft || (c.rules && c.rules.length > 0), { message: 'Give proposed rules or use the saved draft', path: ['rules'] });

export const changeSchema = z.discriminatedUnion('kind', [
    changePosition,
    addMembership,
    removeMembership,
    z.object({ kind: z.literal('SUSPEND_MEMBERSHIP'), departmentId: oid }).strict(),
    z.object({ kind: z.literal('CHANGE_PRIMARY'), departmentId: oid, previousPrimary: z.enum(['KEEP_AS_SECONDARY', 'END']) }).strict(),
    z.object({ kind: z.literal('DEPARTMENT_TRANSFER'), fromDepartmentId: oid, toDepartmentId: oid, position: position.nullable().optional() }).strict(),
    teamTransfer,
    z.object({ kind: z.literal('JOIN_TEAM'), teamId: oid, position }).strict(),
    z.object({ kind: z.literal('LEAVE_TEAM'), teamId: oid }).strict(),
    z.object({ kind: z.literal('INDIVIDUAL'), grant: permissions.default([]), revoke: permissions.default([]), clear: permissions.default([]) }).strict(),
    policy,
    z.object({
        kind: z.literal('DELEGATION'), sourceCompanyMemberId: oid,
        type: z.enum(['ACTING_DEPARTMENT_HEAD', 'ACTING_ASSISTANT_HEAD', 'ACTING_TEAM_LEAD', 'ACTING_TEAM_OPERATOR', 'SELECTED_PERMISSIONS']),
        departmentId: oid.nullable().optional(), teamId: oid.nullable().optional(), permissions: permissions.min(1),
        resourceScope: z.enum(['TEAM', 'DEPARTMENT', 'DEPARTMENT_AND_DESCENDANTS']).nullable().optional(),
    }).strict(),
    z.object({ kind: z.literal('END_DELEGATION'), delegationId: oid }).strict(),
    z.object({ kind: z.literal('REPLACE_LEADER'), unit, position: z.enum(['HEAD', 'TEAM_LEAD']) }).strict()
        .refine((c) => (c.unit.kind === 'DEPARTMENT') === (c.position === 'HEAD'), { message: 'HEAD is for departments, TEAM_LEAD for teams', path: ['position'] }),
]);

const resource = z.object({ projectId: oid.nullable().optional(), taskId: oid.nullable().optional() }).strict()
    .refine((r) => !(r.projectId && r.taskId), { message: 'Choose a project or a task, not both' });
const context = z.object({ departmentId: oid.nullable().optional(), teamId: oid.nullable().optional() }).strict();

export const simulateSchema = z.object({
    companyMemberId: oid,
    mode: z.enum(SIMULATION_MODES),
    changes: z.array(changeSchema).max(20).default([]),
    resource: resource.nullable().optional(),
    context: context.nullable().optional(),
    at: z.string().datetime({ offset: true }).nullable().optional(),
}).strict();

export const compareSchema = z.object({
    companyMemberIds: z.tuple([oid, oid]).refine(([a, b]) => a !== b, { message: 'Choose two different employees' }),
    resource: resource.nullable().optional(),
    context: context.nullable().optional(),
}).strict();

export const impactSchema = z.object({
    population: z.object({
        departmentId: oid.nullable().optional(), teamId: oid.nullable().optional(), position: position.nullable().optional(),
        companyMemberIds: z.array(oid).max(500).nullable().optional(), policyTarget: z.boolean().optional(),
    }).strict(),
    // Bulk changes the organization layer can evaluate for many people at once.
    change: z.discriminatedUnion('kind', [policy, changePosition, teamTransfer, addMembership, removeMembership]),
    filter: z.enum(['ALL', 'GAINED', 'LOST', 'SCOPE', 'CONFLICT', 'UNCHANGED']).optional(),
    page: z.number().int().min(1).max(10_000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
}).strict().refine((r) => r.change.kind === 'POLICY' || r.population.departmentId || r.population.teamId || r.population.position || r.population.companyMemberIds?.length, {
    message: 'Choose who the change applies to', path: ['population'],
});
