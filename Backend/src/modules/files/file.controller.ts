import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { FileService } from './file.service';
import { sendSuccess, sendError } from '../../utils/response';
import { FileContextType } from './file.types';
import { generateStreamToken, streamTokenTtlSeconds } from '../../utils/tokens';
import { ConversationAccessService } from '../chat/conversation-access';

export class FileController {
    /**
     * POST /api/files/upload
     */
    static async uploadFile(req: AuthenticatedRequest, res: Response): Promise<Response> {
        try {
            const file = req.file;
            if (!file) {
                return sendError(res, 'No file provided for upload', 400);
            }

            const userId = req.user?.userId || req.currentUser?.userId;
            const isSuperAdmin = (req.user?.role || req.currentUser?.role) === 'SUPER_ADMIN';
            // Only a Super Admin may upload on behalf of another company; anyone else
            // always uploads into (and is counted against) their own company's quota.
            const companyId = req.user?.companyId || req.currentUser?.companyId || (isSuperAdmin ? req.body?.companyId : undefined);

            if (!userId) {
                return sendError(res, 'Authentication required', 401);
            }

            const contextType = (req.body.contextType || 'OTHER').toUpperCase() as FileContextType;
            const contextId = req.body.contextId;
            const folder = req.body.folder;

            // A file placed in a conversation can be opened by everyone there: only its own people may add one.
            if (contextId && companyId && !isSuperAdmin && (contextType === 'CHAT' || contextType === 'MESSAGE')) {
                const { conversation, access } = await ConversationAccessService.open(contextId, { userId, companyId: String(companyId) }).catch(() => ({ conversation: null, access: null }));
                if (!conversation || !access?.canPost) return sendError(res, 'You cannot add files to this conversation', 403);
            }

            const uploadedFile = await FileService.upload({
                file,
                companyId,
                userId,
                contextType,
                contextId,
                folder,
            });

            const secureUrl = await FileService.resolveFileUrl(uploadedFile);
            const responseData = {
                ...(uploadedFile.toObject ? uploadedFile.toObject() : uploadedFile),
                storageUrl: secureUrl,
            };

            return sendSuccess(res, 'File uploaded successfully', responseData, 201);
        } catch (error: any) {
            return sendError(
                res,
                error.message || 'File upload failed',
                error.statusCode || 400,
                error.errors || error.details || undefined
            );
        }
    }

    /**
     * GET /api/files/:fileId
     */
    static async getFile(req: AuthenticatedRequest, res: Response): Promise<Response> {
        try {
            if (!req.user) {
                return sendError(res, 'Unauthorized', 401);
            }

            const file = await FileService.getAuthorizedFile(req.params.fileId as string, {
                userId: req.user.userId,
                companyId: req.user.companyId,
                role: req.user.role,
            });

            const secureUrl = await FileService.resolveFileUrl(file);
            const responseData = {
                ...(file.toObject ? file.toObject() : file),
                storageUrl: secureUrl,
            };

            return sendSuccess(res, 'File retrieved successfully', responseData);
        } catch (error: any) {
            if (error.message === 'FILE_NOT_FOUND' || error.message === 'INVALID_FILE_ID') {
                return sendError(res, 'File not found', 404);
            }
            if (error.message.startsWith('FORBIDDEN')) {
                return sendError(res, 'You are not authorized to access this file', 403);
            }
            return sendError(res, error.message || 'Failed to retrieve file', 500);
        }
    }

    /**
     * GET /api/files/:fileId/download
     */
    static async downloadFile(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            if (!req.user) {
                sendError(res, 'Unauthorized', 401);
                return;
            }

            const file = await FileService.getAuthorizedFile(req.params.fileId as string, {
                userId: req.user.userId,
                companyId: req.user.companyId,
                role: req.user.role,
            });

            // JSON only for a caller that wants nothing else. axios and other clients send
            // "application/json, text/plain, */*" by default: they are asking for the file itself.
            const accept = req.headers.accept || '';
            const acceptsJson = accept.includes('application/json') && !accept.includes('*/*');
            const redirectFalse = req.query.redirect === 'false';
            const redirectTrue = req.query.redirect === 'true';

            const secureUrl = await FileService.resolveFileUrl(file);

            if (acceptsJson || redirectFalse) {
                res.status(200).json({
                    success: true,
                    message: 'Download URL generated',
                    data: {
                        downloadUrl: secureUrl,
                        fileName: file.originalName,
                        mimeType: file.mimeType,
                        size: file.size,
                    },
                });
                return;
            }

            // If client explicitly requested direct CDN redirect (redirect=true), redirect to verified signed URL
            if (redirectTrue) {
                res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.originalName)}"`);
                res.redirect(secureUrl);
                return;
            }

            // By default, stream file bytes directly through backend proxy with attachment disposition and authoritative MIME type.
            // This prevents saving Cloudinary HTML/JSON error bodies as documents (fixing Bug A 0xC00D36C4 and Bug C corrupted files).
            await FileService.streamFile(
                req.params.fileId as string,
                {
                    userId: req.user.userId,
                    companyId: req.user.companyId,
                    role: req.user.role,
                },
                req.headers.range,
                res,
                req.method === 'HEAD',
                'attachment'
            );
        } catch (error: any) {
            if (res.headersSent) {
                return;
            }
            if (error.message === 'FILE_NOT_FOUND' || error.message === 'INVALID_FILE_ID') {
                sendError(res, 'File not found', 404);
                return;
            }
            if (error.message.startsWith('FORBIDDEN')) {
                sendError(res, 'You are not authorized to download this file', 403);
                return;
            }
            if (error.message === 'FILE_MISSING_IN_STORAGE') {
                sendError(res, 'This file is no longer in storage', 404);
                return;
            }
            sendError(res, error.message || 'Failed to download file', 500);
        }
    }

    /**
     * GET /api/files/:fileId/stream
     * HEAD /api/files/:fileId/stream
     * Stream authorized video/media with full HTTP Range (206) and inline playback support.
     */
    static async streamFile(req: AuthenticatedRequest, res: Response): Promise<void> {
        try {
            if (!req.user) {
                sendError(res, 'Unauthorized', 401);
                return;
            }

            await FileService.streamFile(
                req.params.fileId as string,
                {
                    userId: req.user.userId,
                    companyId: req.user.companyId,
                    role: req.user.role,
                },
                req.headers.range,
                res,
                req.method === 'HEAD'
            );
        } catch (error: any) {
            if (res.headersSent) {
                return;
            }
            if (error.message === 'FILE_NOT_FOUND' || error.message === 'INVALID_FILE_ID') {
                sendError(res, 'File not found', 404);
                return;
            }
            if (error.message.startsWith('FORBIDDEN')) {
                sendError(res, 'You are not authorized to stream this file', 403);
                return;
            }
            if (error.message === 'FILE_MISSING_IN_STORAGE') {
                sendError(res, 'This file is no longer in storage', 404);
                return;
            }
            sendError(res, error.message || 'Failed to stream media', 500);
        }
    }

    /**
     * GET /api/files/:fileId/stream-url
     * Get authorized streaming URL and refreshed token/access info.
     */
    static async getStreamUrl(req: AuthenticatedRequest, res: Response): Promise<Response> {
        try {
            if (!req.user) {
                return sendError(res, 'Unauthorized', 401);
            }

            const file = await FileService.getAuthorizedFile(req.params.fileId as string, {
                userId: req.user.userId,
                companyId: req.user.companyId,
                role: req.user.role,
            });

            // A short-lived token valid for this one file only — never the
            // caller's access token, which would then sit in URLs and logs.
            const token = generateStreamToken(req.user, file._id.toString());
            const streamUrl = FileService.resolveFileStreamUrl(file._id.toString(), token);
            const directUrl = await FileService.resolveFileUrl(file);

            return sendSuccess(res, 'Stream URL resolved successfully', {
                fileId: file._id,
                streamUrl,
                expiresInSeconds: streamTokenTtlSeconds(),
                directUrl,
                fileName: file.originalName,
                mimeType: file.mimeType,
                size: file.size,
            });
        } catch (error: any) {
            if (error.message === 'FILE_NOT_FOUND' || error.message === 'INVALID_FILE_ID') {
                return sendError(res, 'File not found', 404);
            }
            if (error.message.startsWith('FORBIDDEN')) {
                return sendError(res, 'You are not authorized to access this file', 403);
            }
            return sendError(res, error.message || 'Failed to resolve stream URL', 500);
        }
    }

    /**
     * DELETE /api/files/:fileId
     */
    static async deleteFile(req: AuthenticatedRequest, res: Response): Promise<Response> {
        try {
            if (!req.user) {
                return sendError(res, 'Unauthorized', 401);
            }

            await FileService.softDeleteFile(req.params.fileId as string, {
                userId: req.user.userId,
                companyId: req.user.companyId,
                role: req.user.role,
            });

            return sendSuccess(res, 'File deleted successfully');
        } catch (error: any) {
            if (error.message === 'FILE_NOT_FOUND' || error.message === 'INVALID_FILE_ID') {
                return sendError(res, 'File not found', 404);
            }
            if (error.message.startsWith('FORBIDDEN')) {
                return sendError(res, 'You are not authorized to delete this file', 403);
            }
            return sendError(res, error.message || 'Failed to delete file', 500);
        }
    }
}
export default FileController;
