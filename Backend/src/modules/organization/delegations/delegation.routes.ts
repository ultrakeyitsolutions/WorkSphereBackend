import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as D from './delegation.controller';

/** ORG 8: temporary delegation. Authorization per request (delegation.controller.ts). */
const router = Router();
router.use(authenticate);

router.get('/access', D.getDelegationAccess);
router.get('/dashboard', D.getDashboard);
router.get('/mine', D.getMine);
router.get('/acting', D.getActing);
router.get('/delegable-permissions', D.getDelegablePermissions);
router.get('/eligible-delegates', D.getEligibleDelegates);
router.get('/coverage-suggestion', D.getCoverageSuggestion);
router.post('/preview', D.previewDelegation);
router.get('/', D.listDelegations);
router.post('/', D.createDelegation);
router.get('/:id', D.getDelegation);
router.get('/:id/history', D.getDelegationHistory);
router.patch('/:id', D.updateDraft);
router.post('/:id/submit', D.submitDelegation);
router.post('/:id/approve', D.approveDelegation);
router.post('/:id/reject', D.rejectDelegation);
router.post('/:id/extend', D.extendDelegation);
router.post('/:id/revoke', D.revokeDelegation);
router.post('/:id/cancel', D.cancelDelegation);
router.post('/:id/suspend', D.suspendDelegation);
router.post('/:id/resume', D.resumeDelegation);

export default router;
