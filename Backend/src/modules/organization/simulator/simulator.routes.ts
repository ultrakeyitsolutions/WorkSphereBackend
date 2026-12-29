import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as C from './simulator.controller';

/**
 * ORG 11: Permission Simulator and Access Impact Analysis (read only; Company Admins).
 * Mounted at /organization-simulator and /v1/organization-simulator. 404 while the organization
 * foundation is off for the company.
 */
const router = Router();
router.use(authenticate);

router.get('/access', C.getSimulatorAccess);
router.get('/scenarios', C.getScenarios);
router.post('/simulate', C.simulate);
router.post('/compare', C.compare);
router.post('/impact', C.impact);

export default router;
