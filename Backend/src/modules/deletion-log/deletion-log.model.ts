import { Schema, model, Document, Types } from 'mongoose';

export type DeletedEntityType = 'PROJECT' | 'TASK' | 'MEMBER';

export interface IDeletionLog extends Document {
    companyId: Types.ObjectId;
    entityType: DeletedEntityType;
    entityId: Types.ObjectId;
    entityName: string;
    projectId?: Types.ObjectId | null;
    projectName?: string | null;
    deletedById: Types.ObjectId;
    deletedByName: string;
    deletedByRole: string;
    reason: string;
    restoredAt?: Date | null;
    restoredById?: Types.ObjectId | null;
    restoredByName?: string | null;
    createdAt: Date;
    updatedAt: Date;
}

/**
 * One row per soft delete (project, task or member), with the reason the user
 * gave. Company admins review these in Settings → Deleted Items and can restore
 * projects and tasks from there.
 */
const deletionLogSchema = new Schema<IDeletionLog>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        entityType: { type: String, enum: ['PROJECT', 'TASK', 'MEMBER'], required: true },
        entityId: { type: Schema.Types.ObjectId, required: true },
        entityName: { type: String, required: true, trim: true, maxlength: 300 },
        projectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
        projectName: { type: String, trim: true, default: null },
        deletedById: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        deletedByName: { type: String, required: true, trim: true },
        deletedByRole: { type: String, required: true, trim: true },
        reason: { type: String, required: true, trim: true, maxlength: 500 },
        restoredAt: { type: Date, default: null },
        restoredById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        restoredByName: { type: String, default: null },
    },
    { timestamps: true }
);

deletionLogSchema.index({ companyId: 1, createdAt: -1 });
deletionLogSchema.index({ companyId: 1, entityType: 1, createdAt: -1 });
deletionLogSchema.index({ companyId: 1, entityId: 1 });

export const DeletionLog = model<IDeletionLog>('DeletionLog', deletionLogSchema);
export default DeletionLog;
