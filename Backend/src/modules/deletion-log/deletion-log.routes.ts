import { Router } from 'express';
import { listDeletionLogs, restoreDeletedItem } from './deletion-log.controller';

/** Mounted at /company/deletion-logs behind `authenticate` + the company-admin guard. */
const router = Router();

router.get('/', listDeletionLogs);
router.post('/:logId/restore', restoreDeletedItem);

export default router;
