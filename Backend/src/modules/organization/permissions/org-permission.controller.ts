/**
 * Organization permission policy endpoints (ORG 5F). The company always comes from the session.
 *
 * Management (every route but /me): Company Admins of the session company
 * (AdminAccessService.isCompanyAdmin) with the organization foundation on for the company
 * (404 ORGANIZATION_FOUNDATION_DISABLED otherwise). Editing works in every rollout mode: policies
 * can be prepared and published while rule organization-permissions is off or in shadow; the
 * responses say whether published policies are enforced now.
 *
 * /me: any active member, about themselves only.
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendError, sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { AdminAccessService } from '../../access-control/admin-access.service';
import { bumpPolicyRevision, withRequestReuse } from '../../access-control/access-context';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { getSocketServer } from '../../../sockets/socket-server';
import { logger } from '../../../config/logger';
import { isOrganizationFoundationEnabled } from '../organization-rollout';
import { orgPermissionCatalogue } from './org-permission-catalogue';
import { OrgPermissionPolicyService, previewRestore, type TargetInput } from './org-permission-policy.service';
import { SWITCH_ACTIONS } from './access-switches.service';
import { OrgPermissionAccessService } from './org-permission-access.service';
import {
    bulkSchema,
    copySchema,
    discardDraftSchema,
    effectiveContextQuerySchema, explainQuerySchema,
    historyQuerySchema,
    previewSchema,
    publishSchema,
    restorePreviewSchema,
    restoreSchema,
    saveDraftSchema,
    targetQuerySchema,
    templateApplySchema,
    templateCreateSchema,
    templateUpdateSchema,
    userIdSchema,
    validateSchema,
} from './org-permission.validator';

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId;
    const companyId = req.user?.companyId;
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId: String(userId), companyId: String(companyId), role: String(req.user?.role || '') };
};

export const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) {
        throw AppError.badRequest('Validation failed', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    }
    return result.data;
};

/** Company Admin of the session company, foundation on. Throws 404 / 403. */
export async function admin(req: AuthenticatedRequest) {
    const s = session(req);
    if (!isOrganizationFoundationEnabled(s.companyId)) {
        throw new AppError('Organization permissions are not available for your organization yet.', 404, { code: 'ORGANIZATION_FOUNDATION_DISABLED' });
    }
    if (!(await AdminAccessService.isCompanyAdmin({ userId: s.userId, companyId: s.companyId, role: s.role } as any))) {
        throw new AppError('Only Company Admins can manage organization permissions.', 403, { code: 'NOT_AUTHORIZED' });
    }
    return s;
}

export const handle = (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(() => fn(req, res)));

/** Audit entry for a policy change: company, actor, target, previous/new configuration, revision, reason, impact. */
export async function audit(req: AuthenticatedRequest, action: AuditAction, description: string, metadata: Record<string, unknown>) {
    await AuditLogService.log({
        action,
        actorId: req.user?.userId ? String(req.user.userId) : null,
        actorRole: req.user?.role ?? null,
        companyId: req.user?.companyId ? String(req.user.companyId) : null,
        description,
        metadata,
        req,
    });
}

/**
 * After a publish or restore: later checks in this request re-read, and every signed-in member of
 * the company refreshes their session permissions and access snapshot (existing events). The
 * authorization itself never depends on these: the policy cache is checked against the company
 * revision on every request.
 */
export function notifyCompany(companyId: string, revision: number) {
    bumpPolicyRevision();
    try {
        const io = getSocketServer();
        if (!io) return;
        const payload = { companyId, revision, timestamp: Date.now(), source: 'organization-permissions' };
        io.to(`company:${companyId}`).emit('company:permission_updated', payload);
        io.to(`company:${companyId}`).emit('company:organization_permissions_updated', payload);
    } catch (error: any) {
        logger.warn({ errorName: error?.name }, '[OrgPermissions] Broadcast failed; clients refresh on their next access check');
    }
}

const targetLabel = (t: { key: string; label?: string }) => t.label ?? t.key;

// ── Reads ──────────────────────────────────────────────────────────────────────────

export const getAccess = handle(async (req, res) => {
    const s = session(req);
    const enabled = isOrganizationFoundationEnabled(s.companyId);
    const canManage = enabled && await AdminAccessService.isCompanyAdmin({ userId: s.userId, companyId: s.companyId, role: s.role } as any);
    const catalogue = orgPermissionCatalogue(s.companyId);
    return sendSuccess(res, 'Organization permission access', { enabled, canManage, rolloutMode: canManage ? catalogue.rolloutMode : undefined });
});

export const getCatalogue = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Organization permission catalogue', orgPermissionCatalogue(s.companyId));
});

export const getOverview = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Organization permission overview', await OrgPermissionPolicyService.overview(s.companyId));
});

export const listTargets = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Policy targets', { items: await OrgPermissionPolicyService.targets(s.companyId) });
});

export const getPolicy = handle(async (req, res) => {
    const s = await admin(req);
    const target = parse(targetQuerySchema, req.query) as TargetInput;
    return sendSuccess(res, 'Permission policy', await OrgPermissionPolicyService.view(s.companyId, target));
});

export const getPolicyHistory = handle(async (req, res) => {
    const s = await admin(req);
    const target = parse(targetQuerySchema, req.query) as TargetInput;
    const { page, limit } = parse(historyQuerySchema, req.query);
    return sendSuccess(res, 'Policy history', await OrgPermissionPolicyService.history(s.companyId, target, page, limit));
});

export const getCompanyHistory = handle(async (req, res) => {
    const s = await admin(req);
    const { page, limit } = parse(historyQuerySchema, req.query);
    return sendSuccess(res, 'Permission policy history', await OrgPermissionPolicyService.companyHistory(s.companyId, page, limit));
});

// ── Drafts ─────────────────────────────────────────────────────────────────────────

export const saveDraft = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(saveDraftSchema, req.body);
    const result = await OrgPermissionPolicyService.saveDraft(s, body.target as TargetInput, body.rules, body.draftVersion, body.reason ?? null);
    await audit(req, AuditAction.ORG_PERMISSION_DRAFT_SAVED, `Permission policy draft saved: ${targetLabel(result.target)}`, {
        target: result.target.key, draftVersion: result.draftVersion, baseRevision: result.baseRevision, changes: result.changes, reason: body.reason ?? null,
    });
    return sendSuccess(res, 'Draft saved', { draftVersion: result.draftVersion, baseRevision: result.baseRevision, rules: result.rules, changes: result.changes });
});

export const discardDraft = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(discardDraftSchema, req.body);
    const result = await OrgPermissionPolicyService.discardDraft(s, body.target as TargetInput, body.draftVersion);
    await audit(req, AuditAction.ORG_PERMISSION_DRAFT_DISCARDED, `Permission policy draft discarded: ${targetLabel(result.target)}`, { target: result.target.key, discardedRules: result.rules });
    return sendSuccess(res, 'Draft discarded', { discarded: true });
});

export const validatePolicy = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(validateSchema, req.body);
    const { valid, unsupported, conflicts } = await OrgPermissionPolicyService.validate(s.companyId, body.target as TargetInput, body.rules);
    return sendSuccess(res, 'Validation', { valid, unsupported, conflicts });
});

export const previewPolicy = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(previewSchema, req.body);
    return sendSuccess(res, 'Impact preview', await OrgPermissionPolicyService.preview(s.companyId, body.target as TargetInput, { sample: body.sample }));
});

export const publishPolicy = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(publishSchema, req.body);
    const result = await OrgPermissionPolicyService.publish(s, body.target as TargetInput, { draftVersion: body.draftVersion, companyRevision: body.companyRevision, reason: body.reason ?? null });
    await audit(req, AuditAction.ORG_PERMISSION_POLICY_PUBLISHED, `Permission policy published: ${targetLabel(result.target)} (revision ${result.revision})`, {
        target: result.target.key, revision: result.revision, companyRevision: result.companyRevision,
        previous: result.previous, next: result.next, reason: body.reason ?? null, impact: result.impactSummary,
    });
    notifyCompany(s.companyId, result.companyRevision);
    return sendSuccess(res, 'Policy published', { revision: result.revision, companyRevision: result.companyRevision, impact: result.impactSummary });
});

export const previewRestoreRevision = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(restorePreviewSchema, req.body);
    return sendSuccess(res, 'Restore preview', await previewRestore(s.companyId, body.target as TargetInput, body.revision));
});

export const restoreRevision = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(restoreSchema, req.body);
    const result = await OrgPermissionPolicyService.restore(s, body.target as TargetInput, { revision: body.revision, companyRevision: body.companyRevision, reason: body.reason ?? null });
    await audit(req, AuditAction.ORG_PERMISSION_POLICY_RESTORED, `Permission policy revision ${body.revision} restored as revision ${result.revision}: ${targetLabel(result.target)}`, {
        target: result.target.key, revision: result.revision, restoredFrom: body.revision, companyRevision: result.companyRevision,
        previous: result.previous, next: result.next, reason: body.reason ?? null, impact: result.impactSummary,
    });
    notifyCompany(s.companyId, result.companyRevision);
    return sendSuccess(res, 'Revision restored', { revision: result.revision, companyRevision: result.companyRevision, droppedRules: result.droppedRules, impact: result.impactSummary });
});

export const bulkUpdate = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(bulkSchema, req.body);
    const results = await OrgPermissionPolicyService.bulk(s, body.targets as TargetInput[], body.changes, body.reason ?? null);
    await audit(req, AuditAction.ORG_PERMISSION_DRAFT_SAVED, `Bulk permission changes saved as drafts (${results.filter((r) => r.ok).length} policies)`, { targets: results, changes: body.changes, reason: body.reason ?? null });
    return sendSuccess(res, 'Drafts updated', { results });
});

export const copyPolicy = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(copySchema, req.body);
    const results = await OrgPermissionPolicyService.copy(s, body.source as TargetInput, body.targets as TargetInput[], Boolean(body.fromDraft), body.reason ?? null);
    await audit(req, AuditAction.ORG_PERMISSION_DRAFT_SAVED, `Permissions copied into drafts (${results.filter((r) => r.ok).length} policies)`, { source: body.source, targets: results, reason: body.reason ?? null });
    return sendSuccess(res, 'Permissions copied into drafts', { results });
});

// ── Templates ──────────────────────────────────────────────────────────────────────

export const listTemplates = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Templates', { items: await OrgPermissionPolicyService.listTemplates(s.companyId), actions: SWITCH_ACTIONS.map(({ key, label, help, group }) => ({ key, label, help, group })) });
});

export const createTemplate = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(templateCreateSchema, req.body);
    const created = await OrgPermissionPolicyService.createTemplate(s, body as any);
    await audit(req, AuditAction.ORG_PERMISSION_TEMPLATE_CHANGED, `Permission template created: ${created.name}`, { templateId: created.id, rules: created.rules });
    return sendSuccess(res, 'Template created', created, 201);
});

export const updateTemplate = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(templateUpdateSchema, req.body);
    const updated = await OrgPermissionPolicyService.updateTemplate(s, String(req.params.templateId), body);
    await audit(req, AuditAction.ORG_PERMISSION_TEMPLATE_CHANGED, `Permission template updated: ${updated.name}`, { templateId: updated.id, rules: updated.rules, version: updated.version });
    return sendSuccess(res, 'Template updated', updated);
});

export const archiveTemplate = handle(async (req, res) => {
    const s = await admin(req);
    const result = await OrgPermissionPolicyService.archiveTemplate(s, String(req.params.templateId));
    await audit(req, AuditAction.ORG_PERMISSION_TEMPLATE_CHANGED, 'Permission template archived', { templateId: result.id });
    return sendSuccess(res, 'Template archived', result);
});

export const applyTemplate = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(templateApplySchema, req.body);
    const results = await OrgPermissionPolicyService.applyTemplate(s, String(req.params.templateId), body.targets as TargetInput[], body.mode, body.reason ?? null);
    await audit(req, AuditAction.ORG_PERMISSION_DRAFT_SAVED, `Permission template applied as drafts (${results.filter((r) => r.ok).length} policies)`, { templateId: req.params.templateId, mode: body.mode, targets: results });
    return sendSuccess(res, 'Template applied as drafts', { results });
});

// ── Effective access ───────────────────────────────────────────────────────────────

export const getEffectiveAccess = handle(async (req, res) => {
    const s = await admin(req);
    const userId = parse(userIdSchema, req.params.userId);
    return sendSuccess(res, 'Effective access', await OrgPermissionAccessService.effective(s.companyId, userId));
});

/** ORG 7G: effective access per department context, with an optional chosen department or team. */
export const getEffectiveAccessByContext = handle(async (req, res) => {
    const s = await admin(req);
    const userId = parse(userIdSchema, req.params.userId);
    const query = parse(effectiveContextQuerySchema, req.query);
    return sendSuccess(res, 'Effective access by context', await OrgPermissionAccessService.byContext(s.companyId, userId, query));
});

export const explainAccess = handle(async (req, res) => {
    const s = await admin(req);
    const userId = parse(userIdSchema, req.params.userId);
    const query = parse(explainQuerySchema, req.query);
    return sendSuccess(res, 'Permission explanation', await OrgPermissionAccessService.explain(s.companyId, userId, query.permission, query.projectId ?? null));
});

/** The signed-in member's own access summary (My Access). Never another person's. */
export const getMyAccess = handle(async (req, res) => {
    const s = session(req);
    if (!isOrganizationFoundationEnabled(s.companyId)) {
        return sendSuccess(res, 'My access', { organizationPolicies: 'OFF', permissions: [], positions: [] });
    }
    try {
        return sendSuccess(res, 'My access', await OrgPermissionAccessService.mine(s.companyId, s.userId));
    } catch (error: any) {
        if (error?.statusCode === 404) return sendError(res, 'You no longer have access to this organization.', 403, { code: 'NO_MEMBERSHIP' }, 'NO_MEMBERSHIP');
        throw error;
    }
});
