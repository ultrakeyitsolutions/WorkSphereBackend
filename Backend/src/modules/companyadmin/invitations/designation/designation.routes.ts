import { Router } from 'express';
import { DesignationController } from './designation.controller';
import { authorizeRoles } from '../../../../middleware/authorization.middleware';

const router = Router();

// Only company admins may change designations; any company member may read them.
const adminOnly = authorizeRoles('COMPANY_ADMIN', 'SUPER_ADMIN', 'Admin');

// GET    /api/v1/company/designations?search=&status=all|active|inactive
router.get('/', DesignationController.list);

// GET    /api/v1/company/designations/:designationId
router.get('/:designationId', DesignationController.getOne);

// POST   /api/v1/company/designations                         { name, description? }
router.post('/', adminOnly, DesignationController.create);

// PUT    /api/v1/company/designations/:designationId          { name?, description?, isActive? }
router.put('/:designationId', adminOnly, DesignationController.update);

// PATCH  /api/v1/company/designations/:designationId/status   { isActive }
router.patch('/:designationId/status', adminOnly, DesignationController.setStatus);

// DELETE /api/v1/company/designations/:designationId          (409 if assigned to members / pending invites)
router.delete('/:designationId', adminOnly, DesignationController.delete);

export default router;
