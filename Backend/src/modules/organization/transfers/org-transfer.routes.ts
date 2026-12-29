import { Router } from 'express';
import { authenticate } from '../../../middleware/auth.middleware';
import * as Transfers from './org-transfer.controller';

/** ORG 6E–6G: organization transfers and swaps. Authorization per request (org-transfer.authorization.ts). */
const router = Router();
router.use(authenticate);

router.get('/access', Transfers.getTransferAccess);
router.get('/history', Transfers.getTransferHistory);
router.post('/transfers/preview', Transfers.previewTransfer);
router.post('/transfers', Transfers.executeTransfer);
router.post('/swaps/preview', Transfers.previewSwap);
router.post('/swaps', Transfers.executeSwap);

export default router;
