import { Router } from 'express';
import { FileController } from './file.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { uploadSingle } from '../../middleware/upload.middleware';

const router = Router();

// All file routes require authentication
router.use(authenticate);

// POST /api/files/upload with graceful multer error handling
// Size limit: Super Admin → Storage → Limits (largest category here; the exact
// per-category limit and the plan storage quota are checked in FileService).
router.post('/upload', ...uploadSingle('file'), FileController.uploadFile);

// GET /api/files/:fileId
router.get('/:fileId', FileController.getFile);

// GET /api/files/:fileId/stream (HTTP Range & 206 partial content streaming)
router.get('/:fileId/stream', FileController.streamFile);
router.head('/:fileId/stream', FileController.streamFile);

// GET /api/files/:fileId/stream-url (Authorized media reference with refreshed access)
router.get('/:fileId/stream-url', FileController.getStreamUrl);

// GET /api/files/:fileId/download
router.get('/:fileId/download', FileController.downloadFile);

// DELETE /api/files/:fileId
router.delete('/:fileId', FileController.deleteFile);

export default router;
