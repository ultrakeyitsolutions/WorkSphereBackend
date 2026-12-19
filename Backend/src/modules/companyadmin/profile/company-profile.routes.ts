import { Router } from 'express';
import {
    getCompanyProfile,
    updateCompanyProfile,
    getAvailablePlans,
    createUpgradeRequest,
    getUpgradeRequests,
} from './company-profile.controller';
import { authorizeRoles } from '../../../middleware/authorization.middleware';

const router = Router();

// Reading the profile stays open to every member of the company; changing it
// (name, email, logo…) or asking for a plan change is for company admins only.
// Previously any employee could PATCH the company profile.
const adminOnly = authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN');

// GET  /api/v1/company/profile
router.get('/', getCompanyProfile);

// PATCH /api/v1/company/profile
router.patch('/', adminOnly, updateCompanyProfile);

// GET  /api/v1/company/profile/plans
router.get('/plans', getAvailablePlans);

// POST /api/v1/company/profile/upgrade-request
router.post('/upgrade-request', adminOnly, createUpgradeRequest);

// GET  /api/v1/company/profile/upgrade-requests
router.get('/upgrade-requests', adminOnly, getUpgradeRequests);

export default router;
