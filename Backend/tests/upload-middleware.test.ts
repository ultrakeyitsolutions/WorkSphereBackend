import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { uploadSingle } from '../src/middleware/upload.middleware';
import { StorageConfigurationService } from '../src/modules/super-admin/storage/storage-config.service';
import { KB, MIN_FILE_LIMIT_MB } from '../src/utils/file-size';

const app = express();
app.post('/upload', ...uploadSingle('file'), (req: any, res) => res.json({ size: req.file?.size }));

const limitsAll = (mb: number) => ({
    limits: { imageMaxSizeMB: mb, documentMaxSizeMB: mb, audioMaxSizeMB: mb, videoMaxSizeMB: mb },
});

describe('Upload middleware uses the Super Admin limit (1 KB and up)', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('1 KB limit: 1 KB passes, 2 KB is refused with 400', async () => {
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue(limitsAll(MIN_FILE_LIMIT_MB) as any);

        const ok = await request(app).post('/upload').attach('file', Buffer.alloc(KB, 1), 'a.png');
        expect(ok.status).toBe(200);
        expect(ok.body.size).toBe(KB);

        const tooBig = await request(app).post('/upload').attach('file', Buffer.alloc(2 * KB, 1), 'b.png');
        expect(tooBig.status).toBe(400);
        expect(tooBig.body.code).toBe('FILE_TOO_LARGE');
        expect(tooBig.body.message).toContain('1 KB');
    });

    it('raising the limit in Storage settings takes effect without code changes', async () => {
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue(limitsAll(8) as any);
        const res = await request(app).post('/upload').attach('file', Buffer.alloc(6 * 1024 * KB, 1), 'c.png');
        expect(res.status).toBe(200);
    });
});
