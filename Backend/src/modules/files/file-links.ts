/**
 * Task attachments and comments point at an uploaded file. Older records were saved without the
 * file's id (only its storage key), so previews had no authorized address to stream from.
 * This finds the id again from the key.
 */
import mongoose from 'mongoose';
import { FileModel } from './file.model';

/** An address that only ever existed inside the uploader's own browser tab. */
export const isLocalOnlyUrl = (url?: unknown): boolean => /^(blob|data|file):/i.test(String(url ?? '').trim());

/** storage key → file id, for the files of one company that still exist. One query for any number of keys. */
export async function fileIdsByStorageKey(companyId: unknown, keys: unknown[]): Promise<Map<string, string>> {
    const wanted = [...new Set(keys.map((k) => String(k ?? '').trim()).filter((k) => k && !isLocalOnlyUrl(k) && !/^https?:/i.test(k)))];
    if (wanted.length === 0 || !companyId || mongoose.connection.readyState !== 1) return new Map();
    const files = await FileModel.find({ companyId, storageKey: { $in: wanted }, deletedAt: null }).select('_id storageKey').lean();
    return new Map(files.map((f: any) => [String(f.storageKey), String(f._id)]));
}
