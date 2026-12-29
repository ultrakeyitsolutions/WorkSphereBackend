import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as C from './org-chart.controller';

/**
 * ORG 10: Interactive Organization Chart (read only). Visibility per request (org-chart.service).
 * Mounted at /organization-chart and /v1/organization-chart. 404 while the organization
 * foundation is off for the company (clients keep the legacy chart then).
 */
const router = Router();
router.use(authenticate);

router.get('/access', C.getChartAccess);
router.get('/hierarchy', C.getHierarchy);
router.get('/leadership', C.getLeadership);
router.get('/nodes/:nodeId/children', C.getChildren);
router.get('/search', C.searchChart);
router.get('/statistics', C.getStatistics);
router.get('/vacancies', C.getVacancies);
router.get('/pending', C.getPending);
router.get('/me/reporting-chain', C.getMyReportingChain);
router.get('/people/:companyMemberId/memberships', C.getMemberships);
router.get('/people/:companyMemberId/path', C.getPath);
router.get('/reporting-chain/:companyMemberId', C.getReportingChain);
router.get('/export', C.exportChart);

export default router;
