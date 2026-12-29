/**
 * Simple On / Off switches (Company Admins of the session company; org-permission.routes.ts).
 * One tap applies at once. A department or team switch needs `confirm` with the company revision of
 * its preview, so a change made meanwhile by another admin is never overwritten unseen.
 */
import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../../auth/auth.types';
import { sendSuccess } from '../../../utils/response';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { PermissionsController } from '../../companyadmin/permissions.controller';
import { ModuleAccessService } from '../../companyadmin/module-access/module-access.service';
import { VALID_MODULE_KEYS } from '../../companyadmin/module-access/module-access.constants';
import type { ModuleKey } from '../../companyadmin/module-access/module-access.types';
import { ALL_MANAGER_PERMISSION_KEYS } from '../../manager/constants/manager.constants';
import { AccessSwitchService, SWITCH_ACTIONS, type SwitchValue } from './access-switches.service';
import { fail } from './org-permission-policy.service';
import { admin, audit, handle, notifyCompany, parse } from './org-permission.controller';
import { ORG_PRECEDENCES, RESOURCE_SCOPES } from './org-permission.types';

const targetShape = { targetType: z.enum(['DEPARTMENT', 'TEAM', 'MEMBER']), targetId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id') };
const targetSchema = z.object(targetShape);
const changeSchema = z.object({
    ...targetShape,
    kind: z.enum(['ACTION', 'PAGE', 'MANAGER']),
    key: z.string().trim().min(1).max(80),
    value: z.enum(['ON', 'OFF', 'DEFAULT']),
    /** Undo of a department or team switch: the settings it replaced. */
    restore: z.array(z.object({
        targetKey: z.string().regex(/^(DEPARTMENT|TEAM|POSITION):[A-Za-z0-9_:-]{1,120}$/).optional(),
        userId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
        value: z.enum(['ON', 'OFF']),
        scope: z.enum(RESOURCE_SCOPES).nullish(),
    })).max(5000).optional(),
}).refine((c) => (c.kind === 'MANAGER' ? ALL_MANAGER_PERMISSION_KEYS.includes(c.key as any) : c.kind === 'ACTION' ? SWITCH_ACTIONS.some((a) => a.key === c.key) : c.key !== 'manager' && VALID_MODULE_KEYS.includes(c.key as ModuleKey)), { path: ['key'], message: 'Unknown switch' });
const applySchema = z.intersection(changeSchema, z.object({ confirm: z.literal(true).optional(), companyRevision: z.number().int().min(0).optional() }));

const modeSchema = z.object({ precedence: z.enum(ORG_PRECEDENCES) });
const setModeSchema = modeSchema.extend({ confirm: z.literal(true), companyRevision: z.number().int().min(0) });

const WORDS: Record<SwitchValue, string> = { ON: 'on', OFF: 'off', DEFAULT: 'back to default' };

export const getSwitches = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Access switches', await AccessSwitchService.view(s.companyId, parse(targetSchema, req.query)));
});

export const getSwitchHistory = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Access switch history', { items: await AccessSwitchService.history(s.companyId) });
});

export const previewSwitch = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(changeSchema, req.body);
    if (body.targetType === 'MEMBER') throw fail(400, 'A switch for one person needs no preview.', 'NO_PREVIEW_NEEDED');
    return sendSuccess(res, 'Switch preview', await AccessSwitchService.preview(s.companyId, body, body));
});

const individualChange = (userIds: string[], key: string, value: SwitchValue) => ({
    userIds,
    changes: { grant: value === 'ON' ? [key] : [], revoke: value === 'OFF' ? [key] : [], reset: value === 'DEFAULT' ? [key] : [] },
});

/** The existing individual permission write for several people, its answer read here instead of being sent. */
async function writePeople(req: AuthenticatedRequest, userIds: string[], key: string, value: SwitchValue): Promise<void> {
    let status = 200;
    let answer: any = null;
    const capture = { status(code: number) { status = code; return capture; }, json(body: unknown) { answer = body; return capture; } };
    const inner = Object.create(req, { body: { value: individualChange(userIds, key, value), writable: true } });
    await PermissionsController.updateBulkPermissions(inner, capture as unknown as Response);
    if (status >= 400) throw fail(status, answer?.message ?? 'The personal settings could not be changed.', 'PEOPLE_NOT_CHANGED');
}

export const applySwitch = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(applySchema, req.body);
    const label = AccessSwitchService.switchLabel(body, ModuleAccessService.getModuleCatalog().modules);
    const record = (target: string, from: SwitchValue, impact: unknown, replaced: unknown[] = []) => audit(req, AuditAction.ACCESS_SWITCH_CHANGED, `${label} turned ${WORDS[body.value]} for ${target}`, {
        targetType: body.targetType, targetId: body.targetId, kind: body.kind, key: body.key, from, to: body.value, impact, replaced,
    });

    if (body.targetType === 'MEMBER') {
        const view = await AccessSwitchService.view(s.companyId, body);
        if (!view.on || !view.enforced) throw fail(409, 'Turn on simple switches for your company first.', 'SWITCHES_NOT_STARTED');
        if (!view.editable) throw fail(409, view.note ?? 'This person cannot be changed.', 'NOT_EDITABLE');
        if (body.kind === 'MANAGER') {
            if (!('manager' in view) || !view.manager?.rows.some((r) => r.key === body.key)) throw fail(409, 'This person is not a manager, or this permission is not in use.', 'NOT_EDITABLE');
            const before = await AccessSwitchService.applyToManager(s, body.targetId, body);
            await record(view.target.label, before, null);
            return sendSuccess(res, 'Saved', { from: before, companyRevision: view.companyRevision });
        }
        const row = (body.kind === 'PAGE' ? view.pages : view.actions).find((r) => r.key === body.key);
        if (row?.locked) throw fail(409, `${row.locked}.`, 'NOT_EDITABLE');
        const from = row?.value ?? 'DEFAULT';
        if (body.kind === 'PAGE') {
            await ModuleAccessService.updateEmployeeModuleAccess(s.companyId, body.targetId, {
                overrides: { [body.key]: body.value === 'ON' ? 'ALLOW' : body.value === 'OFF' ? 'DENY' : 'INHERIT' } as any,
            }, s.userId);
            await record(view.target.label, from, null);
            return sendSuccess(res, 'Saved', { from, companyRevision: view.companyRevision });
        }
        // The existing individual permission write, with its own checks, audit and live refresh. It answers itself.
        req.body = individualChange([body.targetId], body.key, body.value);
        const answer = await PermissionsController.updateBulkPermissions(req, res);
        if (res.statusCode < 400) await record(view.target.label, from, null);
        return answer;
    }

    if (!body.confirm || body.companyRevision === undefined) throw fail(400, 'Confirm the change for this group first.', 'CONFIRMATION_REQUIRED');
    const result = await AccessSwitchService.applyToGroup(s, body, body, body.companyRevision, (ids, key, value) => writePeople(req, ids, key, value));
    await record(result.label, result.from, result.impact, result.replaced);
    notifyCompany(s.companyId, result.companyRevision);
    return sendSuccess(res, 'Saved', { from: result.from, companyRevision: result.companyRevision, impact: result.impact, replaced: result.replaced });
});

export const previewMode = handle(async (req, res) => {
    const s = await admin(req);
    return sendSuccess(res, 'Simple switches preview', await AccessSwitchService.previewMode(s.companyId, parse(modeSchema, req.body).precedence));
});

export const setMode = handle(async (req, res) => {
    const s = await admin(req);
    const body = parse(setModeSchema, req.body);
    const result = await AccessSwitchService.setMode(s, body.precedence, body.companyRevision);
    await audit(req, AuditAction.ACCESS_SWITCHES_MODE_CHANGED, body.precedence === 'CLOSEST' ? 'Simple switches turned on for the company' : 'Simple switches turned off for the company', {
        precedence: body.precedence, companyRevision: result.companyRevision, affected: result.affected, items: result.items,
    });
    notifyCompany(s.companyId, result.companyRevision);
    return sendSuccess(res, 'Saved', result);
});
