import { Request, Response } from 'express';
import { performance } from 'perf_hooks';
import { AuthService } from './auth.service';
import {
    registerSchema,
    loginSchema,
    refreshSchema,
    forgotPasswordSchema,
    resetPasswordSchema,
    switchTenantSchema,
    changePasswordSchema,
} from './auth.schema';
import type { AuthenticatedRequest } from './auth.types';
import { sendSuccess, sendError } from '../../utils/response';

export class AuthController {
    static async register(req: Request, res: Response) {
        try {
            const parsed = registerSchema.safeParse(req.body);
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const user = await AuthService.register(parsed.data);
            return sendSuccess(
                res,
                'User registered successfully',
                {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    isActive: user.isActive,
                },
                201
            );
        } catch (error: any) {
            return sendError(res, error.message || 'Registration failed', 400);
        }
    }

    static async login(req: Request, res: Response) {
        const ctrlStart = performance.now();
        try {
            const validationStart = performance.now();
            const parsed = loginSchema.safeParse(req.body);
            console.log(
                `[LOGIN] validation: ${(performance.now() - validationStart).toFixed(2)}ms`
            );
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const result = await AuthService.login(parsed.data, req);
            console.log(
                `[LOGIN] controllerTotal: ${(performance.now() - ctrlStart).toFixed(2)}ms`
            );
            return sendSuccess(res, 'Login successful', result);
        } catch (error: any) {
            console.log(
                `[LOGIN] controllerTotal (error): ${(performance.now() - ctrlStart).toFixed(2)}ms`
            );
            const statusCode = error.statusCode || 400;
            return sendError(res, error.message || 'Login failed', statusCode, error.errors);
        }
    }

    static async deleteAccount(req: Request, res: Response) {
        try {
            const authReq = req as any;
            const userId = authReq.user?.userId || authReq.user?.id;
            if (!userId) {
                return sendError(res, 'Authentication required', 401);
            }

            const result = await AuthService.deleteAccount(userId, req.body?.reason, req);
            return sendSuccess(res, result.message, result, 200);
        } catch (error: any) {
            return sendError(res, error.message || 'Account deletion failed', error.statusCode || 400);
        }
    }

    static async refresh(req: Request, res: Response) {
        try {
            const parsed = refreshSchema.safeParse(req.body);
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const result = await AuthService.refresh(parsed.data.refreshToken, req);
            return sendSuccess(res, 'Token refresh successful', result);
        } catch (error: any) {
            return sendError(res, error.message || 'Token refresh failed', 401);
        }
    }

    /**
     * POST /auth/forgot-password (Public)
     * Sends a 6-digit numeric OTP to the user's email
     */
    static async forgotPassword(req: Request, res: Response) {
        try {
            const parsed = forgotPasswordSchema.safeParse(req.body);
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const result = await AuthService.requestPasswordReset(parsed.data.email, req);
            return sendSuccess(res, result.message, result);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to process password reset request', 400);
        }
    }

    /**
     * POST /auth/reset-password (Public)
     * Validates the 6-digit code and sets a new strong password
     */
    static async resetPassword(req: Request, res: Response) {
        try {
            const parsed = resetPasswordSchema.safeParse(req.body);
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const result = await AuthService.resetPassword(parsed.data, req);
            return sendSuccess(res, result.message, result);
        } catch (error: any) {
            return sendError(res, error.message || 'Password reset failed', 400);
        }
    }

    /**
     * POST /auth/switch-tenant (Auth required)
     * Securely switches the authenticated user's active workspace session
     */
    static async switchTenant(req: Request, res: Response) {
        try {
            const authReq = req as any;
            const userId = authReq.user?.userId;
            if (!userId) {
                return sendError(res, 'Authentication required to switch workspace', 401);
            }

            const parsed = switchTenantSchema.safeParse(req.body);
            if (!parsed.success) {
                return sendError(res, 'Validation Error', 400, parsed.error.format());
            }

            const result = await AuthService.switchTenant(userId, parsed.data, req);
            return sendSuccess(res, 'Workspace switched successfully', result);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to switch workspace', error.statusCode || 400);
        }
    }

    /** POST /auth/change-password — body { currentPassword, newPassword, refreshToken? } */
    static async changePassword(req: AuthenticatedRequest, res: Response) {
        try {
            const parsed = changePasswordSchema.safeParse(req.body);
            if (!parsed.success) {
                const first = parsed.error.issues[0]?.message || 'Validation Error';
                return sendError(res, first, 400, parsed.error.format());
            }
            const userId = req.user?.userId;
            if (!userId) return sendError(res, 'Authentication required', 401);
            const result = await AuthService.changePassword(
                String(userId),
                parsed.data.currentPassword,
                parsed.data.newPassword,
                parsed.data.refreshToken
            );
            return sendSuccess(res, 'Password changed', result);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to change password', error.statusCode || 400, error.errors);
        }
    }
}
