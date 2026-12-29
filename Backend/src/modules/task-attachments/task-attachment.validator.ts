import { z } from 'zod';

import { isLocalOnlyUrl } from '../files/file-links';

const idSchema = z.string().min(1, 'Invalid ID');
/** A link that opens for others too, not one from the sender's own browser tab. */
const sharedUrl = z.string().refine((url) => !isLocalOnlyUrl(url), 'The file was not uploaded');

export const createAttachmentSchema = z.object({
    params: z.object({
        taskId: idSchema
    }),
    body: z.object({
        fileName: z.string().min(1),
        originalName: z.string().optional(),
        filePath: sharedUrl.optional(),
        url: sharedUrl.optional(),
        fileId: z.string().optional(),
        bugId: z.string().optional(),
        storageKey: z.string().optional(),
        fileType: z.string().optional(),
        type: z.string().optional(),
        fileSize: z.number().optional(),
        size: z.number().optional(),
        contentType: z.string().optional(),
        mimeType: z.string().optional(),
        duration: z.number().optional(),
        youtubeVideoId: z.string().nullable().optional(),
        isInherited: z.boolean().optional(),
        sourceTaskId: z.string().optional()
    })
});

export const attachmentParamSchema = z.object({
    params: z.object({
        attachmentId: idSchema,
        taskId: idSchema.optional()
    })
});
