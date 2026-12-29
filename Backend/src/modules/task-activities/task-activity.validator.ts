import { z } from 'zod';

import { isLocalOnlyUrl } from '../files/file-links';

const idSchema = z.string().min(1, 'Invalid ID');
/** A link that opens for others too, not one from the sender's own browser tab. */
const sharedUrl = z.string().refine((url) => !isLocalOnlyUrl(url), 'The file was not uploaded');

/** A voice note, recording or attached video. An attached file's length is not always known. */
const mediaSchema = z.object({
    url: sharedUrl,
    storageKey: z.string(),
    duration: z.number().nonnegative().optional(),
    mimeType: z.string(),
    size: z.number(),
    fileId: z.string().optional()
});

const attachmentsSchema = z.array(z.object({
    fileId: z.string().optional(),
    url: sharedUrl.optional(),
    filePath: sharedUrl.optional(),
    fileName: z.string().optional(),
    originalName: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().optional(),
    fileType: z.string().optional(),
}));

// ─── Create Activity ─────────────────────────────────────────────────────────────
export const createActivitySchema = z.object({
    params: z.object({
        taskId: idSchema
    }),
    body: z.object({
        type: z.enum(['COMMENT', 'DOUBT', 'SYSTEM']).default('COMMENT'),
        content: z.string().optional(),
        parentId: idSchema.optional(),
        routedToRole: z.string().optional(),
        routedToUserId: idSchema.optional(),
        audio: mediaSchema.optional(),
        video: mediaSchema.optional(),
        attachments: attachmentsSchema.optional()
    }).refine(data => data.content || data.audio || data.video || (data as any).attachments?.length, { message: 'Must provide content, audio, video, or attachments' })
});

// ─── Create Reply ─────────────────────────────────────────────────────────────
export const createReplySchema = z.object({
    params: z.object({
        activityId: idSchema
    }),
    body: z.object({
        content: z.string().optional(),
        audio: mediaSchema.optional(),
        video: mediaSchema.optional(),
        attachments: attachmentsSchema.optional()
    }).refine(data => data.content || data.audio || data.video || (data as any).attachments?.length, { message: 'Must provide content, audio, video, or attachments' })
});
