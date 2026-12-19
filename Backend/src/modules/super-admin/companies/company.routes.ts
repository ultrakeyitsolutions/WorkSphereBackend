import { Router } from 'express';
import { CompanyController } from './company.controller';
import { uploadSingle } from '../../../middleware/upload.middleware';

const router = Router();

// ─── Company Routes (mounted under /api/super-admin/create-company) ────────────
// All middleware (authenticate + authorizeRoles + authorizePermissions) is
// applied by the parent super-admin router before these handlers are reached.

// POST   /api/super-admin/create-company/upload-logo → upload logo before or during registration
router.post('/upload-logo', ...uploadSingle('file'), CompanyController.uploadLogo);

// POST   /api/super-admin/create-company        → create company + admin (transactional)
router.post('/', CompanyController.create);

// GET    /api/super-admin/create-company        → list all companies
router.get('/', CompanyController.getAll);

// GET    /api/super-admin/create-company/:id    → get single company by ID
router.get('/:id', CompanyController.getOne);

export default router;

