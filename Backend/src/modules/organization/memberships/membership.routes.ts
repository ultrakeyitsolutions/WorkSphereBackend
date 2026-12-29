import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as Memberships from './membership.controller';

/** ORG 7: department memberships (multiple departments). Authorization per request (membership.controller.ts). */
const router = Router();
router.use(authenticate);

router.get('/access', Memberships.getMembershipAccess);
router.get('/me', Memberships.getMyOrganization);
router.get('/people', Memberships.searchPeople);
router.get('/members/:companyMemberId', Memberships.getEmployeeOrganization);
router.get('/members/:companyMemberId/history', Memberships.getMembershipHistory);
router.get('/users/:userId', Memberships.getEmployeeOrganizationByUser);
router.get('/departments/:departmentId/members', Memberships.getDepartmentMembers);
router.post('/changes/preview', Memberships.previewChange);
router.post('/changes', Memberships.applyChange);
router.post('/bulk/preview', Memberships.previewBulk);
router.post('/bulk', Memberships.applyBulk);

export default router;
