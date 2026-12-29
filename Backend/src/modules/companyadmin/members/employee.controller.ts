import { Response } from 'express';
import { AuthenticatedRequest } from '../../../modules/auth/auth.types';
import { catchAsync } from '../../../utils/catchAsync';
import { MemberService } from './member.service';
import { sendSuccess } from '../../../utils/response';
import { AppError } from '../../../utils/AppError';
import { assertCan } from '../../access-control/can';

const isCompanyAdminOrAbove = (role?: string) =>
    role === 'COMPANY_ADMIN' || role === 'Admin' || role === 'SUPER_ADMIN';

const isAdminRole = (role?: string) => {
    const r = String(role || '').toUpperCase();
    return r === 'COMPANY_ADMIN' || r === 'ADMIN' || r === 'SUPER_ADMIN';
};

export const getEmployees = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    const result = await MemberService.getMembers({
        companyId,
        memberType: 'EMPLOYEE',
        page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
        limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
        search: req.query.search as string,
        status: req.query.status as string,
        roleId: req.query.roleId as string,
        designationId: req.query.designationId as string,
        teamId: req.query.teamId as string,
        sortBy: req.query.sortBy as string,
        sortOrder: req.query.sortOrder as 'asc' | 'desc'
    });

    res.status(200).send({
        success: true,
        message: 'Employees fetched successfully',
        ...result
    });
});

export const getEmployeeById = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    const { memberId } = req.params;

    const member = await MemberService.getMemberById(companyId, memberId as string);
    if (!isAdminRole(req.user?.role) && String(member.user?.id || '') !== String(req.user?.userId || '')) {
        throw AppError.forbidden('You do not have permission to view another member\'s profile.');
    }
    return sendSuccess(res, 'Employee fetched', member);
});

export const updateEmployee = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    const { memberId } = req.params;

    const updated = await MemberService.updateMember(companyId, memberId as string, req.body, req.user?.userId);
    return sendSuccess(res, 'Employee updated', updated);
});

export const deleteEmployee = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    const { memberId } = req.params;

    const result = await MemberService.deleteMember(companyId, memberId as string, req.user?.userId as string, req.body?.reason, req.user?.role);
    return sendSuccess(res, 'Employee deleted', result);
});

export const searchAllUsers = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    await assertCan(req.user, 'VIEW', { type: 'COMPANY_DIRECTORY' });
    const search = req.query.search as string;

    const users = await MemberService.searchAllUsers(companyId, search);
    return sendSuccess(res, 'Company users fetched successfully', users);
});

export const changeUserRole = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
    const companyId = req.user?.companyId as string;
    const actorId = req.user?.userId as string;
    const { userId } = req.params;
    const { role } = req.body;

    // Promotion choices (all optional, chosen by the Company Admin); the workspace only when asked for.
    const { workspaceAccess, permissions, teamIds, projectIds, employeeIds, accessLevel, assignmentPermissions } = req.body || {};
    const result = await MemberService.changeUserRole(companyId, userId as string, role, actorId, {
        workspaceAccess: workspaceAccess === true, permissions, teamIds, projectIds, employeeIds, accessLevel, assignmentPermissions,
    });
    return sendSuccess(res, result.message, result);
});
