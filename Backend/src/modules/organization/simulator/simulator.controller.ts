/**
 * Permission Simulator (ORG 11): /api/v1/organization-simulator. READ ONLY, Company Admins only.
 *
 *   GET  /access      enabled, canSimulate, rollout labels (always 200)
 *   GET  /scenarios   the supported scenarios (ORG 11B) and how they map to changes
 *   POST /simulate    one employee: before / after per permission, explanations, record checks
 *   POST /compare     two employees side by side (current access)
 *   POST /impact      many employees: exact totals, paged people, filters
 *
 * POST is used because scenarios are structured; nothing is created or changed. Every response
 * carries simulationOnly: true and the notice "Simulation only. No permissions have been changed."
 */
import { Response } from 'express';
import { ZodType } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { withRequestReuse } from '../../access-control/access-context';
import { PermissionSimulatorService, SCENARIOS } from './simulator.service';
import { compareSchema, impactSchema, simulateSchema } from './simulator.validator';
import type { SimulationRequest } from './simulator.types';

const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) throw AppError.badRequest('Invalid simulation request', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    return result.data;
};
const handle = (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
    catchAsync(async (req: AuthenticatedRequest, res: Response) => withRequestReuse(() => fn(req, res)));

const session = (req: AuthenticatedRequest) => {
    const userId = req.user?.userId ? String(req.user.userId) : '';
    const companyId = req.user?.companyId ? String(req.user.companyId) : '';
    if (!userId || !companyId) throw AppError.badRequest('Company context required');
    return { userId, companyId, role: String(req.user?.role ?? '') };
};
const allowed = async (req: AuthenticatedRequest) => {
    const s = session(req);
    await PermissionSimulatorService.assertAllowed(s);
    return s;
};

export const getSimulatorAccess = handle(async (req, res) => sendSuccess(res, 'Simulator access', await PermissionSimulatorService.access(session(req))));

export const getScenarios = handle(async (req, res) => {
    await allowed(req);
    return sendSuccess(res, 'Simulation scenarios', { items: SCENARIOS });
});

export const simulate = handle(async (req, res) => {
    const s = await allowed(req);
    const body = parse(simulateSchema, req.body) as unknown as SimulationRequest;
    return sendSuccess(res, 'Simulation only. No permissions have been changed.', await PermissionSimulatorService.simulate(s.companyId, s, body));
});

export const compare = handle(async (req, res) => {
    const s = await allowed(req);
    const body = parse(compareSchema, req.body) as any;
    return sendSuccess(res, 'Simulation only. No permissions have been changed.', await PermissionSimulatorService.compare(s.companyId, s, body));
});

export const impact = handle(async (req, res) => {
    const s = await allowed(req);
    const body = parse(impactSchema, req.body) as any;
    return sendSuccess(res, 'Simulation only. No permissions have been changed.', await PermissionSimulatorService.impact(s.companyId, s, body));
});
