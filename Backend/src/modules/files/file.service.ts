import crypto from 'crypto';
import { Readable, pipeline } from 'stream';
import { Response } from 'express';
import { Types } from 'mongoose';
import { FileModel } from './file.model';
import { IFileDocument, FileContextType } from './file.types';
import { StorageConfigurationService } from '../super-admin/storage/storage-config.service';
import { StorageProviderFactory } from '../../infrastructure/storage/storage-provider.factory';
import { CloudinaryStorageProvider } from '../../infrastructure/storage/providers/cloudinary-storage.provider';
import { validateUploadedFile } from './file.validator';
import { ChatService } from '../chat/chat.service';
import { ProjectService } from '../companyadmin/projects/project.service';
import { SubscriptionQuotaService } from '../../services/subscription-quota.service';
import { Task } from '../tasks/task.model';
import { TaskAccessService } from '../access-control/task-access.service';

export interface UploadOptions {
    file: Express.Multer.File;
    companyId?: string;
    userId: string;
    contextType: FileContextType;
    contextId?: string;
    folder?: string;
}

/** Types a browser may display inline from our origin without running code. */
const INLINE_SAFE_MIME = /^(image\/(png|jpe?g|gif|webp|avif|bmp|heic|heif)|video\/[\w.+-]+|audio\/[\w.+-]+|application\/pdf)(;.*)?$/i;
export const isInlineSafeMime = (mime?: string | null): boolean => !!mime && INLINE_SAFE_MIME.test(String(mime).trim());

/** Players need a real media type: browsers and phones sometimes upload with none. */
const MEDIA_MIME: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
    pdf: 'application/pdf',
};
export const playableMime = (mime: string | null | undefined, nameOrExtension: string | null | undefined): string => {
    const declared = String(mime || '').trim();
    if (declared && !/^(application|binary)\/octet-stream/i.test(declared)) return declared;
    const extension = String(nameOrExtension || '').split('.').pop()!.toLowerCase();
    return MEDIA_MIME[extension] || declared || 'application/octet-stream';
};

/** RFC 6266: a plain fallback name plus the real one, so spaces and other languages survive the download. */
export const contentDisposition = (disposition: 'inline' | 'attachment', name?: string | null): string => {
    const real = String(name || 'file').replace(/[\r\n]/g, ' ');
    const plain = real.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(real).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${disposition}; filename="${plain}"; filename*=UTF-8''${encoded}`;
};

const isNotFound = (error: any): boolean =>
    error?.$metadata?.httpStatusCode === 404 || error?.name === 'NoSuchKey' || /status 404\b/.test(String(error?.message));

export class FileService {
    /**
     * Upload a file using the dynamically resolved active storage provider.
     */
    static async upload(options: UploadOptions): Promise<IFileDocument> {
        const { file, companyId, userId, contextType, contextId, folder } = options;

        if (!file || !file.buffer) {
            throw new Error('No file provided or file buffer is empty.');
        }

        // 1. Quota reservation before storage upload and persistence
        let reservation: { commit: () => Promise<void>; release: () => Promise<void> } | null = null;
        if (companyId) {
            reservation = await SubscriptionQuotaService.reserveQuota(companyId, 'storage', file.size);
        }

        try {
            // 2. Get active storage configuration
            const activeConfig = await StorageConfigurationService.getActiveConfiguration();
            if (!activeConfig || !activeConfig.enabled) {
                const err: any = new Error('File storage service is currently disabled or unconfigured.');
                err.statusCode = 503;
                throw err;
            }

            // 3. Validate file against dynamic limits and allowed types
            const validation = validateUploadedFile(
                file.originalname,
                file.mimetype,
                file.size,
                activeConfig.limits,
                activeConfig.allowedTypes
            );

            if (!validation.valid) {
                const error: any = new Error(validation.error || 'Invalid files.');
                error.statusCode = 400;
                error.details = {
                    category: validation.category,
                    limitMB: validation.limitMB,
                    currentSizeMB: validation.currentSizeMB,
                };
                throw error;
            }

            // 4. Generate structured storage key
            const basePath = (activeConfig.configuration?.basePath || 'worksphere').replace(/^\/+|\/+$/g, '');
            const targetFolder = folder
                ? folder.replace(/^\/+|\/+$/g, '')
                : `${contextType.toLowerCase()}s`;
            const sanitizedOriginal = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
            const uniquePrefix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
            const companyFolder = companyId ? `companies/${companyId}` : 'platform';
            const storageKey = `${basePath}/${companyFolder}/${targetFolder}/${uniquePrefix}-${sanitizedOriginal}`;

            // 5. Resolve active storage provider
            const provider = StorageProviderFactory.createProvider(
                activeConfig.provider,
                activeConfig.configuration
            );

            // 6. Upload to storage provider
            let uploadResult;
            try {
                uploadResult = await provider.uploadFile(file.buffer, storageKey, file.mimetype);
            } catch (uploadError: any) {
                console.error('[FileService] Storage provider upload failed:', uploadError);
                throw new Error(`Failed to upload file to storage: ${uploadError.message}`);
            }

            // 7. Extract extension, resource type, and compute SHA-256 checksum
            const extension = file.originalname.split('.').pop()?.toLowerCase() || '';
            const checksum = crypto.createHash('sha256').update(file.buffer).digest('hex');
            const resourceType = CloudinaryStorageProvider.resolveResourceType(uploadResult.storageKey || storageKey, file.mimetype);

            // 8. Persist metadata in MongoDB with rollback on failure
            try {
                const fileDoc = await FileModel.create({
                    companyId: companyId && Types.ObjectId.isValid(companyId) ? new Types.ObjectId(companyId) : undefined,
                    uploadedBy: new Types.ObjectId(userId),
                    originalName: file.originalname,
                    storageKey: uploadResult.storageKey,
                    storageUrl: uploadResult.storageUrl,
                    mimeType: file.mimetype,
                    extension,
                    size: file.size,
                    provider: activeConfig.provider,
                    contextType,
                    contextId: (contextId ? (Types.ObjectId.isValid(contextId) ? new Types.ObjectId(contextId) : contextId) : undefined) as any,
                    checksum,
                    resourceType,
                    publicId: (uploadResult.storageKey || storageKey).replace(/\.[a-zA-Z0-9]+$/, ''),
                    processingStatus: 'READY',
                });

                if (reservation) {
                    await reservation.commit();
                }

                return fileDoc;
            } catch (dbError: any) {
                console.error('[FileService] MongoDB file record creation failed. Rolling back storage file:', dbError);
                // Rollback uploaded file from storage provider to prevent orphaned files
                await provider.deleteFile(storageKey).catch((delErr) => {
                    console.error('[FileService] Failed to clean up orphaned storage file:', delErr);
                });
                throw new Error('Database record creation failed. File upload rolled back.');
            }
        } catch (error: any) {
            if (reservation) {
                await reservation.release().catch((rErr) => {
                    console.error('[FileService] Failed to release storage quota reservation:', rErr);
                });
            }
            throw error;
        }
    }

    /**
     * Retrieve file with strict multi-tenant and context-aware authorization.
     */
    static async getAuthorizedFile(fileId: string, user: { userId: string; companyId?: string; role: string }): Promise<IFileDocument> {
        if (!Types.ObjectId.isValid(fileId)) {
            throw new Error('INVALID_FILE_ID');
        }

        const file = await FileModel.findOne({ _id: fileId, deletedAt: null });
        if (!file) {
            throw new Error('FILE_NOT_FOUND');
        }

        // Super Admin has global read access
        if (user.role === 'SUPER_ADMIN') {
            return file;
        }

        // Company isolation check
        if (!user.companyId || !file.companyId || file.companyId.toString() !== user.companyId.toString()) {
            throw new Error('FORBIDDEN_COMPANY');
        }

        // Context-aware authorization
        if (file.contextType === 'CHAT' || file.contextType === 'MESSAGE') {
            // Requester must be an active participant of the conversation
            if (file.contextId) {
                const isParticipant =
                    (await ChatService.isParticipant(file.contextId.toString(), user.userId)) ||
                    // forwarded into one of the user's chats
                    (await ChatService.canAccessChatFile(file._id.toString(), user.userId));
                if (!isParticipant) {
                    throw new Error('FORBIDDEN_CONVERSATION');
                }
            } else if (String(file.uploadedBy) !== String(user.userId)) {
                // Uploaded for a chat and not sent yet.
                throw new Error('FORBIDDEN_CONVERSATION');
            }
        } else if (file.contextType === 'PROJECT' || file.contextType === 'TASK') {
            if (file.contextId) {
                const canAccess = file.contextType === 'TASK'
                    ? await this.canOpenTaskFile(file.contextId.toString(), user as { userId: string; companyId: string })
                    : await ProjectService.canAccessProject(user.companyId, user.userId, file.contextId.toString());
                if (!canAccess) {
                    throw new Error('FORBIDDEN_PROJECT');
                }
            }
        } else if (file.contextType === 'DOCUMENT' && file.contextId && Types.ObjectId.isValid(String(file.contextId))) {
            // Escalation evidence is HR material: only the employee it concerns,
            // the uploader, company admins and managers may open it.
            const { EscalationCase } = await import('../escalation/models/EscalationCase.js');
            const escalation: any = await EscalationCase.findOne(
                { _id: file.contextId, companyId: file.companyId },
                'employeeId',
                { lean: true }
            );
            if (escalation) {
                const isPrivileged = ['COMPANY_ADMIN', 'Admin', 'MANAGER'].includes(user.role);
                const isOwner =
                    String(escalation.employeeId) === String(user.userId) ||
                    String(file.uploadedBy) === String(user.userId);
                if (!isPrivileged && !isOwner) {
                    throw new Error('FORBIDDEN_ESCALATION_EVIDENCE');
                }
            }
        }

        return file;
    }

    /**
     * A file of a task (its contextId is the TASK's id) opens for whoever may open that task's
     * documents and comments: the same check as listing them.
     */
    private static async canOpenTaskFile(taskId: string, user: { userId: string; companyId: string }): Promise<boolean> {
        const task: any = Types.ObjectId.isValid(taskId)
            ? await Task.findOne({ _id: taskId, companyId: user.companyId }).select('projectId companyId createdBy assignedToId').lean()
            : null;
        // Some older uploads carry the project's id here.
        if (!task) return ProjectService.canAccessProject(user.companyId, user.userId, taskId);
        try {
            await TaskAccessService.check(user, TaskAccessService.forTask(task), 'VIEW', true, 'FORBIDDEN_TASK');
            return true;
        } catch (error: any) {
            if (error?.statusCode === 403) return false;
            throw error;
        }
    }

    /**
     * Soft delete a file.
     */
    static async softDeleteFile(fileId: string, user: { userId: string; companyId?: string; role: string }): Promise<boolean> {
        const file = await this.getAuthorizedFile(fileId, user);

        // Only uploader or admin can delete
        const isUploader = file.uploadedBy.toString() === user.userId;
        const isAdmin = user.role === 'SUPER_ADMIN' || user.role === 'COMPANY_ADMIN' || user.role === 'Admin';
        if (!isUploader && !isAdmin) {
            throw new Error('FORBIDDEN_DELETE');
        }

        file.deletedAt = new Date();
        await file.save();
        return true;
    }

    /**
     * Resolve a fresh, secure delivery URL (signed if token security key is configured).
     */
    static async resolveFileUrl(fileDoc: IFileDocument, expiresInSeconds = 3600): Promise<string> {
        if (!fileDoc.storageKey) {
            return fileDoc.storageUrl;
        }

        const effectiveKey =
            fileDoc.storageKey && fileDoc.extension && !fileDoc.storageKey.endsWith(`.${fileDoc.extension}`)
                ? `${fileDoc.storageKey}.${fileDoc.extension}`
                : fileDoc.storageKey;

        try {
            const activeConfig = await StorageConfigurationService.getActiveConfiguration();
            if (activeConfig && activeConfig.enabled) {
                const provider = StorageProviderFactory.createProvider(
                    activeConfig.provider,
                    activeConfig.configuration
                );
                if (typeof (provider as any).getSignedUrl === 'function') {
                    return (provider as any).getSignedUrl(effectiveKey, expiresInSeconds);
                }
                return provider.getFileUrl(effectiveKey);
            }
        } catch {
            // Fallback to stored URL
        }

        let fallbackUrl = fileDoc.storageUrl;
        if (fallbackUrl && fallbackUrl.startsWith('cloudinary://')) {
            fallbackUrl = CloudinaryStorageProvider.toHttpsDeliveryUrl(fallbackUrl);
        }
        return fallbackUrl;
    }

    /**
     * Resolve the authorized streaming URL for this file (points to /api/files/:fileId/stream with token).
     */
    static resolveFileStreamUrl(fileId: string, token?: string): string {
        const query = token ? `?token=${encodeURIComponent(token)}` : '';
        return `/api/files/${fileId}/stream${query}`;
    }

    /**
     * Stream a protected file with byte-range (HTTP 206) support, correct MIME type and inline disposition.
     */
    static async streamFile(
        fileId: string,
        user: { userId: string; companyId?: string; role: string },
        rangeHeader: string | undefined,
        res: Response,
        isHead = false,
        disposition: 'inline' | 'attachment' = 'inline'
    ): Promise<void> {
        const file = await this.getAuthorizedFile(fileId, user);

        const totalSize = Number(file.size) || 0;
        // The stored MIME type came from the uploader's browser. Only plain
        // media types and PDF may be shown inline; anything else (HTML, SVG,
        // XML, scripts…) is sent as an opaque download so it can never run as a
        // page on the API's origin.
        const declared = playableMime(file.mimeType, file.extension || file.originalName);
        const inlineSafe = isInlineSafeMime(declared);
        const mimeType = inlineSafe ? declared : 'application/octet-stream';

        // Set only once there is something to send, so an error answer never carries a file's headers.
        const setFileHeaders = () => {
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Type', mimeType);
            res.setHeader('Content-Disposition', contentDisposition(inlineSafe ? disposition : 'attachment', file.originalName));
            res.setHeader('X-Content-Type-Options', 'nosniff');
            // Even if a browser rendered it, the file gets no scripts, forms or same-origin access.
            // (Not for PDFs: Chrome's PDF viewer refuses to open inside a sandbox.)
            if (!/^application\/pdf/i.test(mimeType)) {
                res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
            }
            res.setHeader('Cache-Control', 'private, max-age=3600');
        };

        if (isHead) {
            setFileHeaders();
            res.setHeader('Content-Length', totalSize.toString());
            res.status(200).end();
            return;
        }

        // Asking for bytes past the end is a normal player probe, not a failure.
        const start = /^bytes=(\d+)-/.exec(rangeHeader || '');
        if (start && totalSize > 0 && Number(start[1]) >= totalSize) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            res.status(416).end();
            return;
        }

        const send = (source: NodeJS.ReadableStream, status: number, headers: Record<string, unknown>) => {
            setFileHeaders();
            res.status(status);
            if (headers['content-range']) res.setHeader('Content-Range', String(headers['content-range']));
            if (headers['content-length']) res.setHeader('Content-Length', String(headers['content-length']));
            // Cuts the connection when storage fails half-way (a short file must not look complete),
            // and stops reading from storage when the viewer leaves.
            pipeline(source, res, (error: any) => {
                if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                    console.warn('[FileService] Stream interrupted:', error.message);
                }
            });
        };

        let missing = false;

        // Attempt 1: the storage provider itself
        if (file.storageKey) {
            try {
                const activeConfig = await StorageConfigurationService.getActiveConfiguration();
                if (activeConfig && activeConfig.enabled) {
                    const provider: any = StorageProviderFactory.createProvider(
                        activeConfig.provider,
                        activeConfig.configuration
                    );

                    if (typeof provider.getFileStream === 'function') {
                        const effectiveKey =
                            file.extension && !file.storageKey.endsWith(`.${file.extension}`)
                                ? `${file.storageKey}.${file.extension}`
                                : file.storageKey;
                        const result = await provider.getFileStream(effectiveKey, rangeHeader);
                        send(result.stream, result.statusCode || (rangeHeader ? 206 : 200), result.headers);
                        return;
                    }
                }
            } catch (err: any) {
                missing = isNotFound(err);
                console.warn('[FileService] Provider stream error, falling back to direct media fetch:', err.message);
            }
        }

        // Attempt 2: the delivery address, forwarding the range
        const mediaUrl = await this.resolveFileUrl(file);
        const response = await fetch(mediaUrl, {
            method: 'GET',
            headers: { 'Accept-Encoding': 'identity', ...(rangeHeader ? { Range: rangeHeader } : {}) },
        }).catch((error: any) => {
            if (missing) throw new Error('FILE_MISSING_IN_STORAGE');
            throw error;
        });

        if (!response.ok) {
            if (missing || response.status === 404) throw new Error('FILE_MISSING_IN_STORAGE');
            throw new Error(`Media fetch failed with status ${response.status}: ${response.statusText}`);
        }

        send(
            response.body ? (Readable.fromWeb(response.body as any) as NodeJS.ReadableStream) : Readable.from(Buffer.alloc(0)),
            response.status,
            {
                'content-range': response.headers.get('content-range'),
                // A compressed answer is unpacked on the way: its length is not the file's.
                'content-length': response.headers.get('content-encoding') ? null : response.headers.get('content-length'),
            }
        );
    }
}
export default FileService;
