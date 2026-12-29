import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as A from './approval.controller';

/** ORG 9: approval workflows and requests. Authorization per request (approval.controller.ts). */
const router = Router();
router.use(authenticate);

router.get('/access', A.getApprovalAccess);
router.get('/request-types', A.getRequestTypes);

router.get('/workflows', A.listWorkflows);
router.post('/workflows', A.createWorkflow);
router.post('/workflows/preview', A.previewWorkflow);
router.get('/workflows/:id', A.getWorkflow);
router.get('/workflows/:id/revisions', A.getWorkflowRevisions);
router.put('/workflows/:id', A.updateWorkflow);
router.post('/workflows/:id/enable', A.enableWorkflow);
router.post('/workflows/:id/disable', A.disableWorkflow);
router.post('/workflows/:id/duplicate', A.duplicateWorkflow);
router.post('/workflows/:id/restore', A.restoreWorkflow);
router.post('/workflows/:id/archive', A.archiveWorkflow);

router.post('/check', A.checkOperation);
router.post('/requests', A.submitRequest);
router.get('/requests', A.listRequests);
router.get('/requests/counts', A.getRequestCounts);
router.get('/requests/:id', A.getRequest);
router.get('/requests/:id/timeline', A.getRequestTimeline);
router.post('/requests/:id/decide', A.decideRequest);
router.post('/requests/:id/comment', A.commentRequest);
router.post('/requests/:id/withdraw', A.withdrawRequest);
router.post('/requests/:id/cancel', A.cancelRequest);
router.post('/requests/:id/resubmit', A.resubmitRequest);
router.post('/requests/:id/submit', A.submitDraftRequest);
router.post('/requests/:id/escalate', A.escalateRequest);
router.post('/requests/:id/reassign', A.reassignRequest);
router.post('/requests/:id/retry', A.retryRequest);

export default router;
