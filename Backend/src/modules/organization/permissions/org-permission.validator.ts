/**
 * Request validation for organization permission policies (ORG 5F). Unknown permission keys are
 * accepted by the schema and refused by the service with the list of unsupported keys, so the
 * screens can show which ones; anything structurally invalid is a 400 here.
 */
import { z } from 'zod';
import { ORG_POSITIONS, PERMISSION_STATES, POSITION_CONTEXTS, RESOURCE_SCOPES, STORED_POLICY_TARGETS } from './org-permission.types';

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const reason = z.string().trim().max(500).optional().nullable();

export const targetSchema = z.object({
    targetType: z.enum(STORED_POLICY_TARGETS),
    targetId: objectId.optional().nullable(),
    position: z.enum(ORG_POSITIONS).optional().nullable(),
    contextType: z.enum(POSITION_CONTEXTS).optional().nullable(),
    /** ORG 6C: department the team was selected from (an id, or NONE for teams without department). */
    departmentContext: z.union([objectId, z.literal('NONE')]).optional().nullable(),
}).superRefine((t, ctx) => {
    if ((t.targetType === 'DEPARTMENT' || t.targetType === 'SUB_DEPARTMENT' || t.targetType === 'TEAM') && !t.targetId) {
        ctx.addIssue({ code: 'custom', path: ['targetId'], message: 'Required' });
    }
    if (t.targetType === 'ORGANIZATION_POSITION') {
        if (!t.position) ctx.addIssue({ code: 'custom', path: ['position'], message: 'Required' });
        if (t.contextType && t.contextType !== 'COMPANY' && !t.targetId) ctx.addIssue({ code: 'custom', path: ['targetId'], message: 'Required' });
    }
});

/** GET query form of a target (`?targetType=TEAM&targetId=…`). */
export const targetQuerySchema = targetSchema;

export const ruleSchema = z.object({
    permission: z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,79}$/, 'Invalid permission key'),
    state: z.enum(PERMISSION_STATES),
    scope: z.enum(RESOURCE_SCOPES).optional().nullable(),
});

const rules = z.array(ruleSchema).max(200).superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((rule, i) => {
        if (seen.has(rule.permission)) ctx.addIssue({ code: 'custom', path: [i, 'permission'], message: 'Listed twice' });
        seen.add(rule.permission);
    });
});

export const saveDraftSchema = z.object({
    target: targetSchema,
    rules,
    /** null: no draft existed when editing began. */
    draftVersion: z.number().int().min(1).nullable(),
    reason,
});

export const discardDraftSchema = z.object({ target: targetSchema, draftVersion: z.number().int().min(1) });

export const validateSchema = z.object({ target: targetSchema, rules });

export const previewSchema = z.object({ target: targetSchema, sample: z.number().int().min(0).max(100).optional() });

export const publishSchema = z.object({
    target: targetSchema,
    draftVersion: z.number().int().min(1),
    companyRevision: z.number().int().min(0),
    /** Explicit confirmation from the publish dialog. */
    confirm: z.literal(true),
    reason,
});

export const restoreSchema = z.object({
    target: targetSchema,
    revision: z.number().int().min(1),
    companyRevision: z.number().int().min(0),
    confirm: z.literal(true),
    reason,
});

export const restorePreviewSchema = z.object({ target: targetSchema, revision: z.number().int().min(1) });

const targets = z.array(targetSchema).min(1).max(50);

export const bulkSchema = z.object({ targets, changes: rules.refine((l) => l.length > 0, 'At least one change'), reason });

export const copySchema = z.object({ source: targetSchema, targets, fromDraft: z.boolean().optional(), reason });

export const historyQuerySchema = z.object({
    page: z.coerce.number().int().min(1).max(10_000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const templateCreateSchema = z.object({
    name: z.string().trim().min(2).max(100),
    description: z.string().trim().max(500).optional().nullable(),
    rules: rules.optional(),
    fromTarget: targetSchema.optional().nullable(),
}).refine((b) => b.rules || b.fromTarget, 'Give rules or a policy to save as a template');

export const templateUpdateSchema = z.object({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).optional().nullable(),
    rules: rules.optional(),
    version: z.number().int().min(1),
});

export const templateApplySchema = z.object({ targets, mode: z.enum(['replace', 'merge']).default('replace'), reason });

export const explainQuerySchema = z.object({
    permission: z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,79}$/),
    projectId: objectId.optional(),
});

/** ORG 7G: a context to compare in (a question only; never authorization). */
export const effectiveContextQuerySchema = z.object({ departmentId: objectId.optional(), teamId: objectId.optional() }).strict();

export const userIdSchema = objectId;
