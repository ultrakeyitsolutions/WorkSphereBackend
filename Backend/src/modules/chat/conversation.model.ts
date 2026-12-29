import { Schema, model } from 'mongoose';
import { CONVERSATION_TYPES, IConversationDocument } from './chat.types';

const conversationSchema = new Schema<IConversationDocument>(
    {
        companyId: {
            type: Schema.Types.ObjectId,
            ref: 'Company',
            required: true,
            index: true,
        },
        projectId: {
            type: Schema.Types.ObjectId,
            ref: 'Project',
            required: function (this: IConversationDocument) { return this.type === 'PRIVATE' || this.type === 'PROJECT'; },
            index: true,
        },
        departmentId: { type: Schema.Types.ObjectId, ref: 'Department' },
        teamId: { type: Schema.Types.ObjectId, ref: 'Team' },
        type: {
            type: String,
            enum: CONVERSATION_TYPES,
            default: 'PRIVATE',
            required: true,
        },
        uniqueKey: { type: String },
        // CUSTOM_GROUP has its own name and picture; channels take theirs from the project, department or team.
        name: { type: String, trim: true, maxlength: 80 },
        description: { type: String, trim: true, maxlength: 500 },
        imageFileId: { type: Schema.Types.ObjectId, ref: 'File' },
        postingPolicy: { type: String, enum: ['EVERYONE', 'MANAGERS'] },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
        archivedAt: { type: Date },
        archivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        lastMessage: {
            type: Schema.Types.ObjectId,
            ref: 'Message',
            default: null,
        },
        lastMessageAt: {
            type: Date,
            default: Date.now,
            index: true,
        },
    },
    {
        timestamps: true,
    }
);

// Indexes
conversationSchema.index({ companyId: 1, projectId: 1, lastMessageAt: -1 });
conversationSchema.index({ projectId: 1, lastMessageAt: -1 });
conversationSchema.index({ companyId: 1, type: 1, lastMessageAt: -1 });
// One channel per project, department and team, and one direct chat per pair, also for concurrent requests.
conversationSchema.index(
    { companyId: 1, uniqueKey: 1 },
    { unique: true, partialFilterExpression: { uniqueKey: { $type: 'string' } }, name: 'company_conversation_unique' }
);

export const Conversation = model<IConversationDocument>('Conversation', conversationSchema);
export default Conversation;
