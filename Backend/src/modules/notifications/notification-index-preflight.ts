/**
 * ORG 12.1B: read-only check before installing the notification idempotency index
 * (notification.model.ts, NOTIFICATION_IDEMPOTENCY_INDEX).
 *
 * Reports duplicate (eventId, recipientId) pairs among notifications whose eventId is a string, the
 * notifications that the index ignores (eventId null, missing or not a string), and the indexes that
 * already exist on the collection. It never writes and never removes anything: a release owner decides
 * what to do with duplicates.
 */
import type { Db } from 'mongodb';
import { NOTIFICATION_IDEMPOTENCY_INDEX } from './notification.model';

export interface NotificationIndexPreflight {
    collection: string;
    total: number;
    withEventId: number;
    withoutEventId: number;
    duplicateKeys: number;
    duplicateDocuments: number;
    samples: Array<{ eventId: string; recipientId: string; companyIds: string[]; count: number; ids: string[] }>;
    indexInstalled: boolean;
    conflictingIndexes: string[];
    existingIndexes: string[];
    safeToInstall: boolean;
}

export async function runNotificationIndexPreflight(db: Db, options: { sampleSize?: number; collection?: string } = {}): Promise<NotificationIndexPreflight> {
    const name = options.collection ?? 'notifications';
    const sampleSize = options.sampleSize ?? 20;
    const exists = (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
    if (!exists) {
        return { collection: name, total: 0, withEventId: 0, withoutEventId: 0, duplicateKeys: 0, duplicateDocuments: 0, samples: [], indexInstalled: false, conflictingIndexes: [], existingIndexes: [], safeToInstall: true };
    }
    const col = db.collection(name);
    const [total, withEventId, groups, indexes] = await Promise.all([
        col.estimatedDocumentCount(),
        col.countDocuments({ eventId: { $type: 'string' } }),
        col.aggregate<{ _id: { eventId: string; recipientId: unknown }; count: number; ids: unknown[]; companyIds: unknown[] }>([
            { $match: { eventId: { $type: 'string' } } },
            { $group: { _id: { eventId: '$eventId', recipientId: '$recipientId' }, count: { $sum: 1 }, ids: { $push: '$_id' }, companyIds: { $addToSet: '$companyId' } } },
            { $match: { count: { $gt: 1 } } },
            { $sort: { count: -1 } },
        ], { allowDiskUse: true }).toArray(),
        col.indexes(),
    ]);
    const existingIndexes = indexes.map((i: any) => String(i.name));
    // An index on the same keys under another name (for example created by hand) would make the
    // build fail with an options conflict or duplicate it: listed for the release owner.
    const conflictingIndexes = indexes
        .filter((i: any) => i.name !== NOTIFICATION_IDEMPOTENCY_INDEX && JSON.stringify(i.key) === JSON.stringify({ eventId: 1, recipientId: 1 }))
        .map((i: any) => String(i.name));
    return {
        collection: name,
        total,
        withEventId,
        withoutEventId: Math.max(0, total - withEventId),
        duplicateKeys: groups.length,
        duplicateDocuments: groups.reduce((n, g) => n + g.count - 1, 0),
        samples: groups.slice(0, sampleSize).map((g) => ({
            eventId: g._id.eventId, recipientId: String(g._id.recipientId), count: g.count,
            ids: g.ids.map(String), companyIds: g.companyIds.map((c) => String(c)),
        })),
        indexInstalled: existingIndexes.includes(NOTIFICATION_IDEMPOTENCY_INDEX),
        conflictingIndexes,
        existingIndexes,
        safeToInstall: groups.length === 0 && conflictingIndexes.length === 0,
    };
}

export function formatNotificationIndexPreflight(r: NotificationIndexPreflight): string {
    return [
        `Notification idempotency index preflight (read-only) — collection ${r.collection}`,
        `  notifications: ${r.total} (with eventId: ${r.withEventId}, without: ${r.withoutEventId})`,
        `  duplicate (eventId, recipient) keys: ${r.duplicateKeys} (extra documents: ${r.duplicateDocuments})`,
        ...r.samples.map((s) => `    ${s.eventId} → recipient ${s.recipientId}: ${s.count} documents [${s.ids.join(', ')}]`),
        `  index ${NOTIFICATION_IDEMPOTENCY_INDEX}: ${r.indexInstalled ? 'installed' : 'not installed'}`,
        `  other indexes on the same keys: ${r.conflictingIndexes.length ? r.conflictingIndexes.join(', ') : 'none'}`,
        `  safe to install: ${r.safeToInstall ? 'yes' : 'NO — resolve the duplicates or conflicting indexes first (nothing was changed)'}`,
    ].join('\n');
}
