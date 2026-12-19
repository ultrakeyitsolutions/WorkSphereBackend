import { Router } from 'express';
import * as OrgChartController from './org-chart.controller';

/**
 * Mounted at /company/org-chart inside company-admin.routes.ts, which applies
 * `authenticate` and the company-admin role guard before these handlers.
 */
const router = Router();

router.get('/', OrgChartController.getOrgChart);
router.get('/search', OrgChartController.searchOrgChart);
router.get('/teams/:teamId', OrgChartController.getOrgTeam);
router.get('/people/:userId', OrgChartController.getOrgPerson);

export default router;
