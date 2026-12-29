import { Router } from 'express';
import { authorizePermissions } from '../../middleware/authorization.middleware';
import { PermissionsController } from './permissions.controller';

const router = Router();

// GET /api/v1/company/users/permissions/catalogue  (PR 7)
router.get('/catalogue', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.getCatalogue);
// GET /api/v1/company/users/permissions/shared?userIds=a,b  (PR 7: people in another organization too)
router.get('/shared', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.getSharedMembers);
// PR 9: storage, editability and revision of each selected member in this company.
router.get('/states', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.getPermissionStates);
// GET /api/v1/company/users/permissions/:userId/explain?resourceType=&action=&permission=  (PR 8: why, layer by layer)
router.get('/:userId/explain', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.explainMemberAccess);
// GET /api/v1/company/users/permissions/:userId    (PR 7: configured vs effective)
router.get('/:userId', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.getMemberPermissions);

// PUT /api/v1/company/users/permissions
router.put('/', authorizePermissions('USER_PERMISSIONS_MANAGE'), PermissionsController.updateBulkPermissions);

export default router;
