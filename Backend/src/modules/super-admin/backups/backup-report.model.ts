import { Schema, Types, model } from 'mongoose';

/** What a backup or a restore test reported. WorkSphere does not make backups itself. */
export interface IBackupReport {
    kind: 'BACKUP' | 'RESTORE_TEST';
    ok: boolean;
    at: Date;
    sizeBytes: number | null;
    note: string;
    /** AUTOMATIC: from the backup job. MANUAL: entered by the platform team. */
    source: 'AUTOMATIC' | 'MANUAL';
    createdBy: Types.ObjectId | null;
}

const schema = new Schema<IBackupReport>({
    kind: { type: String, enum: ['BACKUP', 'RESTORE_TEST'], required: true },
    ok: { type: Boolean, required: true },
    at: { type: Date, required: true },
    sizeBytes: { type: Number, default: null },
    note: { type: String, default: '' },
    source: { type: String, enum: ['AUTOMATIC', 'MANUAL'], required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
});
schema.index({ kind: 1, at: -1 });
schema.index({ at: -1 }, { expireAfterSeconds: 2 * 365 * 24 * 60 * 60 });

export const BackupReport = model<IBackupReport>('BackupReport', schema);
