import { Request, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { sendSuccess, sendError } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { InvitationService } from './invitation.service';
import { validateData } from '../../../middleware/validateRequest';
import {
    inviteMembersSchema,
    acceptInvitationSchema,
    registerViaInvitationSchema,
    validateTokenQuerySchema,
} from './invitation.validator';
import { InvitationRateLimitService } from './invitation-rate-limit.service';
import { extractTenantSlugFromRequest } from '../../../utils/tenant-url.util';

export class InvitationController {

    /**
     * POST /api/v1/company/invitations  — Bulk invite (auth required)
     */
    static async inviteMembers(req: AuthenticatedRequest, res: Response, next: NextFunction) {
        try {
            const companyId = (req.user as any)?.companyId as string | undefined;
            const userId = req.user?.userId;
            if (!companyId) return sendError(res, 'Company context not found in token', 403);
            if (!userId) return sendError(res, 'User context not found in token', 401);

            const parsed = validateData(inviteMembersSchema, req.body);
            if (!parsed.success) {
                // Roll back consumed rate limit quota for invalid payload
                const batchSize = Array.isArray(req.body?.members) ? req.body.members.length : 1;
                InvitationRateLimitService.rollbackRateLimit(`ratelimit:invite:admin:hourly:${companyId}:${userId}`, batchSize).catch(() => {});
                InvitationRateLimitService.rollbackRateLimit(`ratelimit:invite:company:daily:${companyId}`, batchSize).catch(() => {});
                return sendError(res, 'Validation error', 422, parsed.errors);
            }

            const result = await InvitationService.invite(
                parsed.data.members,
                companyId,
                userId
            );

            return res.status(200).json({ success: true, message: 'Invitation batch processed', data: result });
        } catch (err) {
            next(err);
        }
    }

    /**
     * GET /api/v1/company/invitations  — List (auth required)
     */
    static async list(req: AuthenticatedRequest, res: Response, next: NextFunction) {
        try {
            const companyId = (req.user as any)?.companyId as string | undefined;
            if (!companyId) return sendError(res, 'Company context not found in token', 403);

            // ?page=… → one page from the database; without it the full list (used by counts and checks).
            if (req.query.page !== undefined) {
                const num = (v: unknown, d: number) => {
                    const n = Number(v);
                    return Number.isFinite(n) && n > 0 ? n : d;
                };
                const rawStatus = String(req.query.status || '').toUpperCase();
                const status = (['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const).find((s) => s === rawStatus);
                const search = typeof req.query.search === 'string' ? req.query.search : undefined;
                const result = await InvitationService.listByCompanyPaged(companyId, {
                    page: num(req.query.page, 1),
                    limit: num(req.query.limit, 10),
                    status,
                    search,
                });
                return sendSuccess(res, 'Invitations fetched successfully', result);
            }

            const invitations = await InvitationService.listByCompany(companyId);
            return sendSuccess(res, 'Invitations fetched successfully', invitations);
        } catch (err) {
            next(err);
        }
    }

    /**
     * GET /api/v1/invitations/validate?token=xxx  — Public
     */
    static async validateToken(req: Request, res: Response, next: NextFunction) {
        try {
            const parsed = validateData(validateTokenQuerySchema, req.query);
            if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);

            const result = await InvitationService.validateToken(parsed.data.token, extractTenantSlugFromRequest(req));
            return sendSuccess(res, 'Invitation is valid', result.data);
        } catch (err: any) {
            const statusCode = err?.statusCode || (err instanceof AppError ? err.statusCode : (err?.status || 400));
            if (err?.message) return sendError(res, err.message, statusCode);
            next(err);
        }
    }

    /**
     * POST /api/v1/invitations/accept  — Public: existing user accepts
     */
    static async accept(req: Request, res: Response, next: NextFunction) {
        try {
            const parsed = validateData(acceptInvitationSchema, req.body);
            if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);

            const result = await InvitationService.acceptInvitation(parsed.data, extractTenantSlugFromRequest(req));
            return sendSuccess(res, 'Invitation accepted successfully', result, 200);
        } catch (err: any) {
            const statusCode = err?.statusCode || (err instanceof AppError ? err.statusCode : (err?.status || 400));
            if (err?.message) return sendError(res, err.message, statusCode);
            next(err);
        }
    }

    /**
     * POST /api/v1/invitations/register  — Public: new user registers & accepts
     */
    static async register(req: Request, res: Response, next: NextFunction) {
        try {
            const parsed = validateData(registerViaInvitationSchema, req.body);
            if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);

            const result = await InvitationService.registerViaInvitation(parsed.data, extractTenantSlugFromRequest(req));
            return sendSuccess(res, 'Account created and invitation accepted', result, 201);
        } catch (err: any) {
            const statusCode = err?.statusCode || (err instanceof AppError ? err.statusCode : (err?.status || 400));
            if (err?.message) return sendError(res, err.message, statusCode);
            next(err);
        }
    }

    /**
     * POST /api/v1/company/invitations/:invitationId/resend
     */
    static async resend(req: AuthenticatedRequest, res: Response, next: NextFunction) {
        try {
            const companyId = (req.user as any)?.companyId as string | undefined;
            const userId = req.user?.userId;
            if (!companyId) return sendError(res, 'Company context not found in token', 403);
            if (!userId) return sendError(res, 'User context not found in token', 401);

            const { invitationId } = req.params;
            const result = await InvitationService.resendInvitation(companyId, invitationId as string, userId);

            return sendSuccess(res, result.message, result, 200);
        } catch (err: any) {
            next(err);
        }
    }

    /**
     * POST /api/v1/company/invitations/:invitationId/cancel
     */
    static async cancel(req: AuthenticatedRequest, res: Response, next: NextFunction) {
        try {
            const companyId = (req.user as any)?.companyId as string | undefined;
            if (!companyId) return sendError(res, 'Company context not found in token', 403);

            const { invitationId } = req.params;
            const result = await InvitationService.cancelInvitation(companyId, invitationId as string);

            return sendSuccess(res, result.message, result, 200);
        } catch (err: any) {
            next(err);
        }
    }
}
