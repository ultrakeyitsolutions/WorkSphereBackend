import { UserTransferService } from './user-transfer.service';
import { Request, Response } from 'express';
import { SuperAdminUsersService } from './users.service';
import { getPaginationParams } from '../shared/pagination.util';
import { sendSuccess, sendError } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';

export class SuperAdminUsersController {
    public static async listUsers(req: Request, res: Response): Promise<Response> {
        try {
            const pagination = getPaginationParams(req);
            const filters = {
                search: req.query.search as string,
                companyId: req.query.companyId as string,
                role: req.query.role as string,
                status: req.query.status as string,
            };

            const result = await SuperAdminUsersService.listUsers(pagination, filters);
            return res.status(200).json({
                success: true,
                message: 'Users retrieved successfully',
                data: {
                    users: result.items,
                    pagination: result.pagination,
                },
            });
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to list users', statusCode);
        }
    }

    public static async getUserDetails(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const user = await SuperAdminUsersService.getUserDetails(userId);
            return sendSuccess(res, 'User details retrieved successfully', user);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get user details', statusCode);
        }
    }

    /** GET /api/superadmin/users/:userId/edit-options */
    public static async getUserEditOptions(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const options = await SuperAdminUsersService.getUserEditOptions(userId);
            return sendSuccess(res, 'User edit options retrieved successfully', options);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get user edit options', statusCode);
        }
    }

    /** PATCH / PUT /api/superadmin/users/:userId */
    public static async updateUser(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const actorUserId = (req as any).user?.userId || '';
            const updated = await SuperAdminUsersService.updateUser(userId, req.body || {}, actorUserId);
            return sendSuccess(res, 'User profile updated successfully', updated);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to update user profile', statusCode);
        }
    }

    public static async getUserStatistics(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const stats = await SuperAdminUsersService.getUserStatistics(userId);
            return sendSuccess(res, 'User statistics retrieved successfully', stats);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get user statistics', statusCode);
        }
    }

    public static async getUserActivity(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const pagination = getPaginationParams(req);
            const result = await SuperAdminUsersService.getUserActivity(userId, pagination);
            return res.status(200).json({
                success: true,
                message: 'User activity retrieved successfully',
                data: {
                    activity: result.items,
                    pagination: result.pagination,
                },
            });
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get user activity', statusCode);
        }
    }

    public static async getUserPermissions(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const permissions = await SuperAdminUsersService.getUserPermissions(userId);
            return sendSuccess(res, 'User permissions retrieved successfully', permissions);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to get user permissions', statusCode);
        }
    }

    public static async updateUserStatus(req: Request, res: Response): Promise<Response> {
        try {
            const userId = String(req.params.userId);
            const { status } = req.body;
            const actorUserId = (req as any).user?.userId || '';
            const result = await SuperAdminUsersService.updateUserStatus(userId, status, actorUserId);
            return sendSuccess(res, `User status updated to ${status}`, result);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to update user status', statusCode);
        }
    }

    /** POST /api/superadmin/users/:userId/logout-all */
    public static async forceLogout(req: Request, res: Response): Promise<Response> {
        try {
            const actorUserId = (req as any).user?.userId || '';
            const result = await SuperAdminUsersService.forceLogout(String(req.params.userId), actorUserId);
            return sendSuccess(res, 'User signed out from all devices', result);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to sign out user', statusCode);
        }
    }

    /** POST /api/superadmin/users/:userId/reset-password  body: { password?, sendEmail? } */
    public static async resetPassword(req: Request, res: Response): Promise<Response> {
        try {
            const actorUserId = (req as any).user?.userId || '';
            const body = (req.body || {}) as { password?: unknown; sendEmail?: unknown };
            const result = await SuperAdminUsersService.resetUserPassword(String(req.params.userId), actorUserId, {
                password: typeof body.password === 'string' ? body.password : undefined,
                sendEmail: body.sendEmail === true,
            });
            return sendSuccess(res, 'Password reset. The user must choose a new one at next sign-in.', result);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to reset password', statusCode);
        }
    }

    /** POST /api/superadmin/users/:userId/move  body: { targetCompanyId, companyRoleId, designationId, memberType?, reason } */
    public static async moveUser(req: Request, res: Response): Promise<Response> {
        try {
            const actorUserId = (req as any).user?.userId || '';
            const b = (req.body || {}) as Record<string, unknown>;
            const result = await UserTransferService.moveUser(String(req.params.userId), actorUserId, {
                targetCompanyId: String(b.targetCompanyId || ''),
                companyRoleId: String(b.companyRoleId || ''),
                designationId: String(b.designationId || ''),
                memberType: typeof b.memberType === 'string' ? b.memberType : undefined,
                reason: typeof b.reason === 'string' ? b.reason : '',
            });
            return sendSuccess(res, `Moved to ${result.toCompany.name}`, result);
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to move user', statusCode);
        }
    }

    /** GET /api/superadmin/users/move-options/:companyId — roles & designations of the target company */
    public static async moveOptions(req: Request, res: Response): Promise<Response> {
        try {
            return sendSuccess(res, 'Move options', await UserTransferService.targetOptions(String(req.params.companyId)));
        } catch (error: any) {
            const statusCode = error instanceof AppError ? error.statusCode : 500;
            return sendError(res, error.message || 'Failed to load options', statusCode);
        }
    }
}
