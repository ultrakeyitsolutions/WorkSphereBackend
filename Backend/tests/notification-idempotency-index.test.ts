/**
 * ORG 12.1B: the notification idempotency index, on a disposable in-memory MongoDB replica set
 * with synthetic notifications only.
 *
 * Covers: why MongoDB refused the old definition; empty database; valid notifications; existing
 * duplicates (reported read-only, never removed, installation refused); notifications without an
 * eventId; concurrent duplicate deliveries through the real NotificationRepository; repeated
 * installation; rollback and reinstallation; and every application index installing through
 * ensureIndexes (what `npm run db:indexes` runs).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { DATABASE_START_TIMEOUT_MS, IsolatedDatabase, startIsolatedDatabase } from './helpers/isolated-database';

describe('ORG 12.1B notification idempotency index', () => {
    let database: IsolatedDatabase;
    let Notification: typeof import('../src/modules/notifications/notification.model').Notification;
    let INDEX = '';
    let NotificationRepository: typeof import('../src/modules/notifications/notification.repository').NotificationRepository;
    let preflight: typeof import('../src/modules/notifications/notification-index-preflight');
    let ensureIndexes: typeof import('../src/database/ensure-indexes').ensureIndexes;

    const col = () => mongoose.connection.db!.collection('notifications');
    const names = async () => (await col().indexes()).map((i: any) => i.name as string);
    const doc = (over: Record<string, unknown> = {}) => ({
        companyId: new Types.ObjectId(), recipientId: new Types.ObjectId(), type: 'TASK_ASSIGNED', category: 'TASKS',
        title: 'Synthetic', message: 'Synthetic notification', isRead: false, createdAt: new Date(), updatedAt: new Date(), ...over,
    });
    const install = () => Notification.createIndexes();
    const report = () => preflight.runNotificationIndexPreflight(mongoose.connection.db as any);

    beforeAll(async () => {
        database = await startIsolatedDatabase();
        await mongoose.connect(database.uri, { autoIndex: false });
        await import('../src/app'); // registers every model, as scripts/ensure-indexes.ts does
        ({ Notification, NOTIFICATION_IDEMPOTENCY_INDEX: INDEX } = await import('../src/modules/notifications/notification.model'));
        ({ NotificationRepository } = await import('../src/modules/notifications/notification.repository'));
        preflight = await import('../src/modules/notifications/notification-index-preflight');
        ({ ensureIndexes } = await import('../src/database/ensure-indexes'));
    }, DATABASE_START_TIMEOUT_MS);

    beforeEach(async () => {
        await mongoose.connection.db!.dropCollection('notifications').catch(() => undefined);
    });

    afterAll(async () => {
        await mongoose.disconnect();
        await database?.stop();
    }, 60_000);

    it('the old definition is refused by MongoDB for two reasons; the new one is accepted', async () => {
        await mongoose.connection.db!.createCollection('notifications');
        const mixed = await col().createIndex({ eventId: 1, recipientId: 1 }, { unique: true, sparse: true, partialFilterExpression: { eventId: { $ne: null } } }).catch((e) => e);
        expect(mixed?.codeName).toBe('CannotCreateIndex');
        expect(String(mixed?.message)).toMatch(/partialFilterExpression.*sparse|sparse.*partialFilterExpression/);
        const ne = await col().createIndex({ eventId: 1, recipientId: 1 }, { name: 'probe', unique: true, partialFilterExpression: { eventId: { $ne: null } } }).catch((e) => e);
        expect(ne?.codeName).toBe('CannotCreateIndex');
        expect(String(ne?.message)).toMatch(/\$ne|\$not|unsupported|not supported/i);
        await install();
        const spec: any = (await col().indexes()).find((i: any) => i.name === INDEX);
        expect(spec).toMatchObject({ key: { eventId: 1, recipientId: 1 }, unique: true, partialFilterExpression: { eventId: { $type: 'string' } } });
        expect(spec.sparse).toBeUndefined();
    });

    it('1. empty database: preflight is safe and the index installs', async () => {
        const r = await report();
        expect(r).toMatchObject({ total: 0, duplicateKeys: 0, safeToInstall: true, indexInstalled: false });
        await install();
        expect(await names()).toContain(INDEX);
        expect((await report()).indexInstalled).toBe(true);
    });

    it('2. existing valid notifications: installs without touching any document', async () => {
        const recipient = new Types.ObjectId();
        await col().insertMany([
            doc({ eventId: 'task:1:assigned', recipientId: recipient }),
            doc({ eventId: 'task:1:assigned' }), // same event, another recipient
            doc({ eventId: 'task:2:assigned', recipientId: recipient }), // same recipient, another event
        ]);
        expect((await report()).safeToInstall).toBe(true);
        await install();
        expect(await col().countDocuments()).toBe(3);
        expect(await names()).toContain(INDEX);
    });

    it('3. existing duplicates: reported read-only, installation refused, nothing removed', async () => {
        const recipient = new Types.ObjectId();
        const companyId = new Types.ObjectId();
        await col().insertMany([
            doc({ eventId: 'approval:9:submitted', recipientId: recipient, companyId }),
            doc({ eventId: 'approval:9:submitted', recipientId: recipient, companyId }),
            doc({ eventId: 'approval:9:submitted', recipientId: recipient, companyId }),
            doc({ eventId: 'ok:1', recipientId: recipient }),
        ]);
        const before = await col().find({}).sort({ _id: 1 }).toArray();
        const r = await report();
        expect(r).toMatchObject({ duplicateKeys: 1, duplicateDocuments: 2, safeToInstall: false });
        expect(r.samples[0]).toMatchObject({ eventId: 'approval:9:submitted', recipientId: String(recipient), count: 3, companyIds: [String(companyId)] });
        expect(await col().find({}).sort({ _id: 1 }).toArray()).toEqual(before); // the preflight wrote nothing
        const failed = await install().catch((e) => e);
        expect(failed?.code ?? failed?.cause?.code).toBe(11000);
        expect(await names()).not.toContain(INDEX);
        expect(await col().find({}).sort({ _id: 1 }).toArray()).toEqual(before); // and the failed build removed nothing
    });

    it('4. notifications without an eventId (null, missing, empty object metadata) are never constrained', async () => {
        await install();
        const recipient = new Types.ObjectId();
        await col().insertMany([
            doc({ recipientId: recipient, eventId: null }),
            doc({ recipientId: recipient, eventId: null }),
            doc({ recipientId: recipient }),
            doc({ recipientId: recipient }),
        ]);
        // through the model too (eventId defaults to null)
        await Notification.create([{ recipientId: recipient, type: 'X', category: 'Y', title: 't', message: 'm' }, { recipientId: recipient, type: 'X', category: 'Y', title: 't', message: 'm' }]);
        expect(await col().countDocuments({ recipientId: recipient })).toBe(6);
        const r = await report();
        expect(r).toMatchObject({ withEventId: 0, withoutEventId: 6, duplicateKeys: 0 });
    });

    it('5. concurrent duplicate deliveries: exactly one notification per (eventId, recipient)', async () => {
        await install();
        const recipients = [new Types.ObjectId(), new Types.ObjectId()];
        const companyId = new Types.ObjectId();
        const batch = () => recipients.map((r) => ({ ...doc({ companyId, recipientId: r }), eventId: 'org:request:42:submitted' })) as any[];
        // Ten deliveries of the same event race (the application check passes for all of them).
        const results = await Promise.all(Array.from({ length: 10 }, () => NotificationRepository.createMany(batch()).catch((e) => e)));
        for (const r of results) expect(r instanceof Error, String(r)).toBe(false);
        expect(await col().countDocuments({ eventId: 'org:request:42:submitted' })).toBe(2);
        const delivered = results.reduce((n, r: any) => n + (Array.isArray(r) ? r.length : 0), 0);
        expect(delivered).toBe(2); // each recipient delivered once
        // A different event for the same recipients is not affected.
        await NotificationRepository.createMany(recipients.map((r) => ({ ...doc({ companyId, recipientId: r }), eventId: 'org:request:43:submitted' })) as any[]);
        expect(await col().countDocuments({ recipientId: recipients[0] })).toBe(2);
    });

    it('6 and 7. repeated installation is a no-op; rollback (drop by name) and reinstallation leave documents intact', async () => {
        await col().insertMany([doc({ eventId: 'a' }), doc({ eventId: 'b' }), doc({})]);
        await install();
        const first = await col().indexes();
        await install();
        await install();
        expect(await col().indexes()).toEqual(first);
        await col().dropIndex(INDEX); // rollback
        expect(await names()).not.toContain(INDEX);
        expect(await col().countDocuments()).toBe(3);
        await install(); // reinstall
        expect(await col().indexes()).toEqual(first);
        expect(await col().countDocuments()).toBe(3);
    });

    it('every application index installs through ensureIndexes (npm run db:indexes), twice', async () => {
        const lines: string[] = [];
        const first = await ensureIndexes((m) => lines.push(m));
        expect(lines.filter((l) => !l.includes('ensured for')), lines.join('\n')).toEqual([]);
        expect(first.failed).toBe(0);
        expect(first.ok).toBe(mongoose.modelNames().length);
        const second = await ensureIndexes(() => undefined);
        expect(second.failed).toBe(0);
        expect(await names()).toContain(INDEX);
    }, 300_000);
});
