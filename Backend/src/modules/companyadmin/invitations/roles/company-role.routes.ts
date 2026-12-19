import { Router } from 'express';
import { CompanyRoleController } from './company-role.controller';
import { requireFeature } from '../../../../middleware/entitlement.middleware';
import { authorizeRoles } from '../../../../middleware/authorization.middleware';

const router = Router();

// Only company admins may change roles; any company member may read them (e.g. invite dropdowns).
const adminOnly = authorizeRoles('COMPANY_ADMIN', 'SUPER_ADMIN', 'Admin');

// GET    /api/v1/company/roles?search=&status=all|active|inactive
router.get('/', CompanyRoleController.list);

// GET    /api/v1/company/roles/:roleId
router.get('/:roleId', CompanyRoleController.getOne);

// POST   /api/v1/company/roles                    { name, description? }
router.post('/', adminOnly, requireFeature('ROLES_PERMISSIONS'), CompanyRoleController.create);

// PUT    /api/v1/company/roles/:roleId            { name?, description?, isActive? }
router.put('/:roleId', adminOnly, requireFeature('ROLES_PERMISSIONS'), CompanyRoleController.update);

// PATCH  /api/v1/company/roles/:roleId/status     { isActive }
router.patch('/:roleId/status', adminOnly, requireFeature('ROLES_PERMISSIONS'), CompanyRoleController.setStatus);

// DELETE /api/v1/company/roles/:roleId            (409 if assigned to members / pending invites)
router.delete('/:roleId', adminOnly, requireFeature('ROLES_PERMISSIONS'), CompanyRoleController.delete);

export default router;
