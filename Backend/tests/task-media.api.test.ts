/**
 * Files in a task: who can play and download them, and what is stored about them.
 * Runs the real Express app on the isolated database; only the storage provider is a stand-in.
 */
import { Readable } from 'stream';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { AccessFixture, ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

const BYTES = Buffer.from('0123456789abcdefghij');
/** What axios sends unless told otherwise. */
const AXIOS_ACCEPT = 'application/json, text/plain, */*';

let fx: AccessFixture;
let taskId: string;
let FileModel: any;
let inStorage = true;

const addFile = async (over: Record<string, unknown> = {}) => FileModel.create({
    companyId: new Types.ObjectId(fx.companyId), uploadedBy: new Types.ObjectId(fx.actors.admin.userId),
    originalName: 'réunion écran.webm', storageKey: `k/${new Types.ObjectId()}.webm`, storageUrl: 'https://storage.invalid/k.webm',
    mimeType: 'video/webm', extension: 'webm', size: BYTES.length, contextType: 'TASK', contextId: taskId, ...over,
});
const base = (who: ActorName) => (who === 'client' || who === 'member' ? 'member' : 'company');

beforeAll(async () => {
    fx = await createAccessFixture();
    ({ FileModel } = await import('../src/modules/files/file.model') as any);
    if (!FileModel) FileModel = (await import('mongoose')).default.model('File');
    const { StorageConfigurationService } = await import('../src/modules/super-admin/storage/storage-config.service') as any;
    const { StorageProviderFactory } = await import('../src/infrastructure/storage/storage-provider.factory') as any;
    vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue({ enabled: true, provider: 'TEST', configuration: {}, limits: {}, allowedTypes: {} });
    vi.spyOn(StorageProviderFactory, 'createProvider').mockImplementation(() => ({
        getSignedUrl: (key: string) => `https://storage.invalid/${key}`,
        getFileStream: async (_key: string, range?: string) => {
            if (!inStorage) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
            const m = /bytes=(\d+)-(\d*)/.exec(range || '');
            if (!m) return { stream: Readable.from([BYTES]), statusCode: 200, headers: { 'content-length': BYTES.length } };
            const end = m[2] ? Number(m[2]) : BYTES.length - 1;
            const part = BYTES.subarray(Number(m[1]), end + 1);
            return { stream: Readable.from([part]), statusCode: 206, headers: { 'content-length': part.length, 'content-range': `bytes ${m[1]}-${end}/${BYTES.length}` } };
        },
    }));
    taskId = await fx.createTask(await fx.createProject(), fx.actors.member.userId);
}, DATABASE_START_TIMEOUT_MS);

afterAll(async () => { await fx?.stop(); });

const file = (res: any) => res.buffer(true).parse((r: any, done: any) => {
    const parts: Buffer[] = [];
    r.on('data', (c: Buffer) => parts.push(c)); r.on('end', () => done(null, Buffer.concat(parts)));
});

describe('playing and downloading a task file', () => {
    it.each(['admin', 'member'] as const)('%s downloads the file itself, not a description of it', async (who) => {
        const doc = await addFile();
        const res = await file(fx.as(who, 'get', `/files/${doc._id}/download`).set('Accept', AXIOS_ACCEPT));
        expect(res.status).toBe(200);
        expect(res.body.equals(BYTES)).toBe(true);
        expect(res.headers['content-type']).toBe('video/webm');
        expect(res.headers['content-disposition']).toMatch(/^attachment;/);
        expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''r%C3%A9union%20%C3%A9cran.webm`);
    });

    it('someone outside the project, and another company, get nothing', async () => {
        const doc = await addFile();
        for (const path of ['stream', 'download', 'stream-url']) {
            expect((await fx.as('outsider', 'get', `/files/${doc._id}/${path}`)).status, path).toBe(403);
        }
        const foreign = fx.tokenFor({ _id: fx.actors.otherAdmin.userId, email: fx.actors.otherAdmin.email }, 'COMPANY_ADMIN', fx.companyB);
        expect([403, 404]).toContain((await fx.send(foreign, 'get', `/files/${doc._id}/stream`)).status);
    });

    it('a player can jump inside the file, and past its end is not a failure', async () => {
        const doc = await addFile();
        const part = await file(fx.as('member', 'get', `/files/${doc._id}/stream`).set('Range', 'bytes=5-9'));
        expect(part.status).toBe(206);
        expect(part.headers['content-range']).toBe('bytes 5-9/20');
        expect(part.body.toString()).toBe('56789');
        expect((await fx.as('member', 'get', `/files/${doc._id}/stream`).set('Range', 'bytes=20-')).status).toBe(416);
    });

    it('the link for a player opens that one file and never carries the session', async () => {
        const doc = await addFile();
        const other = await addFile();
        const { data } = (await fx.as('member', 'get', `/files/${doc._id}/stream-url`)).body;
        expect(data.expiresInSeconds).toBeGreaterThan(0);
        expect(data.streamUrl).not.toContain(fx.actors.member.token);
        const token = new URL(data.streamUrl, 'http://x').searchParams.get('token')!;
        expect((await fx.send(null, 'get', `/files/${doc._id}/stream?token=${token}`)).status).toBe(200);
        expect([401, 403]).toContain((await fx.send(null, 'get', `/files/${other._id}/stream?token=${token}`)).status);
    });

    it('a file that is gone from storage is reported as missing', async () => {
        const doc = await addFile();
        inStorage = false;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
        try {
            const res = await fx.as('member', 'get', `/files/${doc._id}/stream`);
            expect(res.status).toBe(404);
            expect(res.headers['content-type']).toContain('application/json');
        } finally { inStorage = true; fetchSpy.mockRestore(); }
    });
});

describe('what a task remembers about its files', () => {
    const media = (doc: any, over = {}) => ({ url: 'https://storage.invalid/k.webm', storageKey: doc.storageKey, mimeType: 'video/webm', size: 20, ...over });

    it('a recording keeps its file, also without a known length', async () => {
        const doc = await addFile();
        const created = await fx.as('member', 'post', `/${base('member')}/tasks/${taskId}/activities`, { type: 'COMMENT', content: 'Screen recording', video: media(doc, { fileId: String(doc._id) }) });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const { items } = (await fx.as('admin', 'get', `/company/tasks/${taskId}/activities`)).body.data;
        expect(String(items.find((i: any) => i._id === created.body.data._id).video.fileId)).toBe(String(doc._id));
    });

    it('an entry saved before file ids existed finds its file again', async () => {
        const doc = await addFile();
        const created = await fx.as('member', 'post', `/member/tasks/${taskId}/activities`, { type: 'COMMENT', content: 'old', video: media(doc) });
        const { items } = (await fx.as('member', 'get', `/member/tasks/${taskId}/activities`)).body.data;
        expect(String(items.find((i: any) => i._id === created.body.data._id).video.fileId)).toBe(String(doc._id));
    });

    it('an address from the sender\'s own browser is refused', async () => {
        const blob = 'blob:http://localhost:3000/abc';
        const doc = await addFile();
        expect((await fx.as('member', 'post', `/member/tasks/${taskId}/activities`, { type: 'COMMENT', content: 'x', video: media(doc, { url: blob }) })).status).toBe(422);
        expect((await fx.as('member', 'post', `/member/tasks/${taskId}/attachments`, { fileName: 'a.webm', url: blob, filePath: blob, storageKey: 'x', fileType: 'video' })).status).toBe(422);
    });

    it('evidence belongs to its bug, and only to a bug of the same task', async () => {
        const doc = await addFile();
        const bug = (await fx.as('member', 'post', `/member/tasks/${taskId}/bugs`, { title: 'Broken' })).body.data;
        const attach = (bugId: string, task = taskId) => fx.as('admin', 'post', `/company/tasks/${task}/attachments`, {
            fileName: 'a.webm', url: 'https://storage.invalid/k.webm', filePath: doc.storageKey, storageKey: doc.storageKey, fileType: 'video', mimeType: 'video/webm', size: 20, fileId: String(doc._id), bugId,
        });
        const good = await attach(bug._id);
        expect(good.status, JSON.stringify(good.body)).toBe(201);
        expect(good.body.data).toMatchObject({ bugId: bug._id, fileId: String(doc._id) });
        const otherTask = await fx.createTask(await fx.createProject());
        expect((await attach(bug._id, otherTask)).body.data.bugId).toBeNull();
    });
});
