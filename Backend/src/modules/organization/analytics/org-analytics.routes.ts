import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as C from './org-analytics.controller';

/**
 * ORG 12C/12D: Organization analytics, health and recent activity (read only; Company Admins).
 * Mounted at /organization-analytics and /v1/organization-analytics. 404 while the organization
 * foundation is off for the company.
 */
const router = Router();
router.use(authenticate);

router.get('/access', C.getAnalyticsAccess);
router.get('/overview', C.getOverview);
router.get('/health', C.getHealth);
router.get('/activity', C.getActivity);

export default router;
