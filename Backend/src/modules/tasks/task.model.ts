import { Schema, model, Document, Types } from 'mongoose';
import './status.model';
import './stage.model';
import { softDeletePlugin } from '../../utils/soft-delete.plugin';
import { taskChanges } from './task-changes';

export enum TaskPriority {
    LOW = 'LOW',
    MEDIUM = 'MEDIUM',
    HIGH = 'HIGH',
    URGENT = 'URGENT'
}

export enum TaskType {
    TASK = 'TASK',
    BUG = 'BUG',
    STORY = 'STORY'
}

export enum TaskCriticality {
    NON_CRITICAL = 'NON_CRITICAL',
    CRITICAL = 'CRITICAL'
}

export interface IChecklistItem {
    title: string;
    isCompleted: boolean;
    completedById?: Types.ObjectId;
    completedAt?: Date;
    notes?: string;
}

export interface ITask extends Document {
    companyId: Types.ObjectId;
    projectId: Types.ObjectId;
    moduleId?: Types.ObjectId;
    sprintId?: Types.ObjectId | null;
    releaseId?: Types.ObjectId | null;

    title: string;

    itemNumber?: number;
    taskNumber?: string;
    ticketId?: string;

    statusId?: Types.ObjectId;
    stageId?: Types.ObjectId;

    priority: TaskPriority;
    taskType: string;
    criticality: TaskCriticality;

    startDate?: Date;
    endDate?: Date;
    dueDate?: Date;
    deliveryDate?: Date;

    estimatedTime?: { hours: number; minutes: number };
    actualHours?: number;
    progress?: number;

    assignedToId?: Types.ObjectId;
    createdBy: Types.ObjectId;

    tags?: string[];

    notes?: Array<{ content: string }>;

    attachments?: Array<{
        fileName: string;
        fileUrl: string;
        fileType?: string;
        fileSize?: number;
        uploadedById?: Types.ObjectId;
    }>;

    checklist?: IChecklistItem[];

    isUseTemplate: boolean;
    templateId?: Types.ObjectId;

    isRecurring: boolean;
    recurringRuleId?: Types.ObjectId;

    // Reopen tracking
    isReopen: boolean;
    reopenedFromTaskId?: Types.ObjectId;
    reopenedFromTaskNumber?: string;
    reopenReason?: string;
    completedDate?: Date;

    isPinned: boolean;
    isActive: boolean;
    isArchived: boolean;

    deletedAt?: Date | null;
    deletedById?: Types.ObjectId | null;
    deleteReason?: string | null;

    orderIndex?: number;

    createdAt: Date;
    updatedAt: Date;
}

const checklistItemSchema = new Schema<IChecklistItem>(
    {
        title: { type: String, required: true },
        isCompleted: { type: Boolean, default: false },
        completedById: { type: Schema.Types.ObjectId, ref: 'User' },
        completedAt: { type: Date },
        notes: { type: String, default: null }
    },
    { _id: true }
);

const taskSchema = new Schema<ITask>(
    {
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
        projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
        moduleId: { type: Schema.Types.ObjectId, ref: 'Module' },
        sprintId: { type: Schema.Types.ObjectId, ref: 'Sprint', default: null },
        releaseId: { type: Schema.Types.ObjectId, ref: 'Release', default: null },

        title: { type: String, required: true, trim: true },

        itemNumber: { type: Number },
        taskNumber: { type: String },
        ticketId: { type: String },

        statusId: { type: Schema.Types.ObjectId, ref: 'Status' },
        stageId: { type: Schema.Types.ObjectId, ref: 'Stage' },

        priority: { type: String, enum: Object.values(TaskPriority), default: TaskPriority.MEDIUM },
        taskType: { type: String, default: TaskType.TASK },
        criticality: { type: String, enum: Object.values(TaskCriticality), default: TaskCriticality.NON_CRITICAL },

        startDate: { type: Date },
        endDate: { type: Date },
        dueDate: { type: Date },
        deliveryDate: { type: Date },

        estimatedTime: {
            hours: { type: Number, default: 0 },
            minutes: { type: Number, default: 0 }
        },
        actualHours: { type: Number, default: 0 },
        progress: { type: Number, default: 0, min: 0, max: 100 },

        assignedToId: { type: Schema.Types.ObjectId, ref: 'User' },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },

        tags: [{ type: String }],

        notes: [
            {
                content: { type: String, required: true }
            }
        ],

        attachments: [
            {
                fileName: { type: String, required: true },
                fileUrl: { type: String, required: true },
                fileType: { type: String },
                fileSize: { type: Number },
                uploadedById: { type: Schema.Types.ObjectId, ref: 'User' }
            }
        ],

        checklist: [checklistItemSchema],

        isUseTemplate: { type: Boolean, default: false },
        templateId: { type: Schema.Types.ObjectId, ref: 'TaskTemplate' },

        isRecurring: { type: Boolean, default: false },
        recurringRuleId: { type: Schema.Types.ObjectId, ref: 'RecurringRule' },

        // Reopen tracking
        isReopen: { type: Boolean, default: false },
        reopenedFromTaskId: { type: Schema.Types.ObjectId, ref: 'Task' },
        reopenedFromTaskNumber: { type: String },
        reopenReason: { type: String, trim: true },
        completedDate: { type: Date },

        isPinned: { type: Boolean, default: false },
        isActive: { type: Boolean, default: true },
        isArchived: { type: Boolean, default: false },

        // Soft delete (restorable by a company admin from Settings → Deleted Items)
        deletedAt: { type: Date, default: null },
        deletedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        deleteReason: { type: String, trim: true, maxlength: 500, default: null },

        orderIndex: { type: Number, default: 0 }
    },
    { timestamps: true }
);

// Deleted tasks are hidden from every read (lists, dashboards, reports) unless explicitly requested.
taskSchema.plugin(softDeletePlugin);

taskSchema.index({ projectId: 1, itemNumber: 1 });
taskSchema.index({ companyId: 1, projectId: 1, isArchived: 1 });
taskSchema.index({ companyId: 1, isArchived: 1 });
taskSchema.index({ companyId: 1, assignedToId: 1, statusId: 1 });
taskSchema.index({ companyId: 1, assignedToId: 1, createdAt: 1 });
taskSchema.index({ projectId: 1, sprintId: 1 });
taskSchema.index({ projectId: 1, releaseId: 1 });
taskSchema.index({ projectId: 1, sprintId: 1, statusId: 1 });
taskSchema.index({ projectId: 1, releaseId: 1, statusId: 1 });
taskSchema.index({ projectId: 1, sprintId: 1, stageId: 1 });
taskSchema.index({ projectId: 1, releaseId: 1, stageId: 1 });
taskSchema.index({ companyId: 1, projectId: 1, sprintId: 1, isArchived: 1 });
taskSchema.index({ companyId: 1, projectId: 1, releaseId: 1, isArchived: 1 });
taskSchema.index({ companyId: 1, dueDate: 1 });
taskSchema.index({ companyId: 1, completedDate: 1 });
taskSchema.index({ companyId: 1, assignedToId: 1, dueDate: 1 });
taskSchema.index({ companyId: 1, assignedToId: 1, completedDate: 1 });

/**
 * Keep completedDate in sync with the task status so dashboards can tell WHEN a task
 * was completed. Runs only when the status changed and the caller did not set
 * completedDate explicitly (sprint / time-tracking flows manage it themselves).
 */
export const COMPLETED_STATUS_NAME = /\b(complete|completed|done|closed|resolved|finished|delivered)\b/i;
export const CANCELLED_STATUS_NAME = /cancel|reject|archive|won'?t\s*do|discard/i;

taskSchema.pre('save', async function () {
    if (!this.isModified('statusId') || this.isModified('completedDate')) return;
    if (!this.statusId) return;
    const status = await model('Status').findById(this.statusId).select('name').lean<{ name?: string }>();
    const name = status?.name || '';
    const isCompleted = !CANCELLED_STATUS_NAME.test(name) && COMPLETED_STATUS_NAME.test(name);
    if (isCompleted) {
        if (!this.completedDate) this.completedDate = new Date();
    } else if (this.completedDate) {
        this.completedDate = undefined;
    }
});

// Companies' webhooks hear about every saved task (after the hook above, which sets completedDate).
taskSchema.pre('save', function () {
    this.$locals.change = this.isNew ? 'created'
        : this.isModified('deletedAt') && this.deletedAt ? 'deleted'
        : this.isModified('completedDate') && this.completedDate ? 'completed'
        : this.isModified() ? 'updated' : null;
});
taskSchema.post('save', function () {
    const kind = this.$locals.change as 'created' | 'updated' | 'completed' | 'deleted' | null;
    if (kind) taskChanges.emit('change', { companyId: String(this.companyId), taskId: String(this._id), kind, title: this.title, projectId: String(this.projectId) });
});
// Finishing a task with its timer updates it without loading it.
taskSchema.post('updateOne', function () {
    const { _id } = this.getFilter();
    const set = (this.getUpdate() as any)?.$set;
    if (_id && set?.completedDate) taskChanges.emit('change', { taskId: String(_id), kind: 'completed' });
});

export const Task = model<ITask>('Task', taskSchema);
