import type { Schema } from 'mongoose';

/**
 * Soft delete: documents with `deletedAt` set are hidden from every read.
 *
 * Every find / findOne / count / distinct / aggregate automatically adds
 * `deletedAt: null` (which also matches documents without the field), unless
 * the query already filters on `deletedAt` (e.g. restore, or the Deleted Items
 * screen asking for `{ deletedAt: { $ne: null } }`), or the query sets the
 * option `{ withDeleted: true }`.
 *
 * Writes (updateOne / updateMany) are not filtered, so restore keeps working.
 */
export function softDeletePlugin(schema: Schema) {
    const READS = ['find', 'findOne', 'countDocuments', 'distinct', 'findOneAndUpdate'] as const;

    for (const op of READS) {
        schema.pre(op as any, function (this: any) {
            if (this.getOptions?.().withDeleted) return;
            const filter = this.getFilter?.() ?? {};
            if (Object.prototype.hasOwnProperty.call(filter, 'deletedAt')) return;
            this.where({ deletedAt: null });
        });
    }

    schema.pre('aggregate', function (this: any) {
        if (this.options?.withDeleted) return;
        const pipeline: any[] = this.pipeline();
        const first = pipeline[0];
        // $geoNear / $search must stay first; insert after them.
        const insertAt = first && (first.$geoNear || first.$search || first.$searchMeta) ? 1 : 0;
        const firstMatch = pipeline[insertAt]?.$match;
        if (firstMatch && Object.prototype.hasOwnProperty.call(firstMatch, 'deletedAt')) return;
        pipeline.splice(insertAt, 0, { $match: { deletedAt: null } });
    });
}
