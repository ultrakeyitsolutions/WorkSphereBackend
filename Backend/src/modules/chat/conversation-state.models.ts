import { Schema, Types, model } from 'mongoose';

/**
 * What a person has read in a project, department or team channel. It never says who may open the
 * channel (that is ConversationParticipant for chats with a member list, and the project, department
 * or team itself for channels), so a leftover record gives nobody access.
 */
export interface IConversationReadState {
    conversationId: Types.ObjectId;
    userId: Types.ObjectId;
    lastReadAt?: Date | null;
    muted?: boolean;
}
const readStateSchema = new Schema<IConversationReadState>({
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    lastReadAt: { type: Date },
    muted: { type: Boolean },
});
readStateSchema.index({ conversationId: 1, userId: 1 }, { unique: true });
readStateSchema.index({ userId: 1 });
export const ConversationReadState = model<IConversationReadState>('ConversationReadState', readStateSchema);

/** Who joined, left or changed role in a group, by whom and when. Never changed or deleted. */
export const MEMBER_EVENTS = ['ADDED', 'REMOVED', 'LEFT', 'MADE_ADMIN', 'MADE_MEMBER'] as const;
export type MemberEvent = (typeof MEMBER_EVENTS)[number];
export interface IConversationMemberEvent {
    conversationId: Types.ObjectId;
    userId: Types.ObjectId;
    actorId: Types.ObjectId;
    event: MemberEvent;
    createdAt?: Date;
}
const memberEventSchema = new Schema<IConversationMemberEvent>(
    {
        conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        event: { type: String, enum: MEMBER_EVENTS, required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);
memberEventSchema.index({ conversationId: 1, createdAt: -1 });
export const ConversationMemberEvent = model<IConversationMemberEvent>('ConversationMemberEvent', memberEventSchema);
