import { Router } from 'express';
import { SuperAdminUsersController } from './users.controller';
import { requireSuperAdmin } from '../shared/super-admin-guard';
import { catchAsync } from '../../../utils/catchAsync';
import { assertMayManageAccount } from '../team/platform-access';

const router = Router();

// Enforce authentication & SUPER_ADMIN authorization on all user routes
router.use(requireSuperAdmin);

// Platform staff accounts can only be changed by an owner
router.use('/:userId', catchAsync(async (req: any, _res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') await assertMayManageAccount(req.user.userId, req.params.userId);
    next();
}));

// GET /api/superadmin/users
router.get('/', SuperAdminUsersController.listUsers);

// GET /api/superadmin/users/move-options/:companyId (before /:userId so it isn't captured)
router.get('/move-options/:companyId', SuperAdminUsersController.moveOptions);

// GET /api/superadmin/users/:userId
router.get('/:userId', SuperAdminUsersController.getUserDetails);

// PATCH / PUT /api/superadmin/users/:userId — edit user/member/admin profile
router.patch('/:userId', SuperAdminUsersController.updateUser);
router.put('/:userId', SuperAdminUsersController.updateUser);

// GET /api/superadmin/users/:userId/edit-options — company-scoped dropdown options
router.get('/:userId/edit-options', SuperAdminUsersController.getUserEditOptions);

// GET /api/superadmin/users/:userId/edit-options
router.get('/:userId/edit-options', SuperAdminUsersController.getUserEditOptions);

// PATCH & PUT /api/superadmin/users/:userId — edit user/member/admin profile
router.patch('/:userId', SuperAdminUsersController.updateUser);
router.put('/:userId', SuperAdminUsersController.updateUser);

// GET /api/superadmin/users/:userId/statistics
router.get('/:userId/statistics', SuperAdminUsersController.getUserStatistics);

// GET /api/superadmin/users/:userId/activity
router.get('/:userId/activity', SuperAdminUsersController.getUserActivity);

// GET /api/superadmin/users/:userId/permissions
router.get('/:userId/permissions', SuperAdminUsersController.getUserPermissions);

// PATCH /api/superadmin/users/:userId/status
router.patch('/:userId/status', SuperAdminUsersController.updateUserStatus);

// POST /api/superadmin/users/:userId/logout-all — revoke every session
router.post('/:userId/logout-all', SuperAdminUsersController.forceLogout);

// POST /api/superadmin/users/:userId/reset-password — temporary password + forced change
router.post('/:userId/reset-password', SuperAdminUsersController.resetPassword);

// POST /api/superadmin/users/:userId/move — move to another company
router.post('/:userId/move', SuperAdminUsersController.moveUser);

export default router;
