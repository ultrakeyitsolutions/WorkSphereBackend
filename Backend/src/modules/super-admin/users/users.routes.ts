import { Router } from 'express';
import { SuperAdminUsersController } from './users.controller';
import { requireSuperAdmin } from '../shared/super-admin-guard';

const router = Router();

// Enforce authentication & SUPER_ADMIN authorization on all user routes
router.use(requireSuperAdmin);

// GET /api/superadmin/users
router.get('/', SuperAdminUsersController.listUsers);

// GET /api/superadmin/users/move-options/:companyId (before /:userId so it isn't captured)
router.get('/move-options/:companyId', SuperAdminUsersController.moveOptions);

// GET /api/superadmin/users/:userId
router.get('/:userId', SuperAdminUsersController.getUserDetails);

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
