import { Document, Types } from 'mongoose';

/**
 * PRIVATE       one-to-one chat inside a project (the original chat; unchanged)
 * PROJECT       the channel of a project      | who belongs is read from the project, department or
 * DEPARTMENT    the channel of a department   | team on every request; never copied here
 * TEAM          the channel of a team         |
 * DIRECT        one-to-one chat between two people of the organization
 * CUSTOM_GROUP  a group people create; its members are ConversationParticipant records
 */
export const CONVERSATION_TYPES = ['PRIVATE', 'PROJECT', 'DEPARTMENT', 'TEAM', 'DIRECT', 'CUSTOM_GROUP'] as const;
export type ConversationType = (typeof CONVERSATION_TYPES)[number];
export const UNIT_TYPES = ['PROJECT', 'DEPARTMENT', 'TEAM'] as const;
export type UnitType = (typeof UNIT_TYPES)[number];
export const isUnitType = (type: unknown): type is UnitType => (UNIT_TYPES as readonly unknown[]).includes(type);
export type PostingPolicy = 'EVERYONE' | 'MANAGERS';
export type ParticipantRole = 'ADMIN' | 'MEMBER';
export type MessageType = 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'AUDIO' | 'VIDEO';
export type MessageStatus = 'PENDING' | 'UPLOADING' | 'PROCESSING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface IAudioMetadata {
    duration: number; // in seconds
    mimeType: string;
    fileSize: number;
    waveformData?: number[];
}

export interface IVideoMetadata {
    duration: number; // in seconds
    width?: number;
    height?: number;
    thumbnailUrl?: string | null;
    mimeType: string;
    fileSize: number;
    codec?: string | null;
}

export interface IConversation {
    companyId: Types.ObjectId;
    /** PRIVATE and PROJECT only. */
    projectId?: Types.ObjectId | null;
    departmentId?: Types.ObjectId | null;
    teamId?: Types.ObjectId | null;
    type: ConversationType;
    /** `PROJECT:<id>`, `DEPARTMENT:<id>`, `TEAM:<id>` or `DIRECT:<user>:<user>`: one conversation each per company. */
    uniqueKey?: string | null;
    name?: string | null;
    description?: string | null;
    imageFileId?: Types.ObjectId | null;
    postingPolicy?: PostingPolicy;
    createdBy?: Types.ObjectId | null;
    archivedAt?: Date | null;
    archivedBy?: Types.ObjectId | null;
    lastMessage?: Types.ObjectId;
    lastMessageAt: Date;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IConversationDocument extends IConversation, Document {}

export interface IConversationParticipant {
    conversationId: Types.ObjectId;
    userId: Types.ObjectId;
    joinedAt: Date;
    lastReadAt: Date;
    /** CUSTOM_GROUP: group admins manage the group. */
    role?: ParticipantRole;
    muted?: boolean;
}

export interface IConversationParticipantDocument extends IConversationParticipant, Document {}

export interface IMessage {
    conversationId: Types.ObjectId;
    senderId: Types.ObjectId;
    messageType: MessageType;
    clientMessageId?: string | null;
    status?: MessageStatus;
    text?: string | null;
    fileId?: Types.ObjectId | null;
    audioMetadata?: IAudioMetadata | null;
    videoMetadata?: IVideoMetadata | null;
    deliveredAt?: Date | null;
    readAt?: Date | null;
    deletedAt?: Date | null;
    replyTo?: Types.ObjectId | null;
    forwarded?: boolean;
    reactions?: IMessageReaction[];
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IMessageReaction {
    userId: Types.ObjectId;
    emoji: string;
    createdAt?: Date;
}

export interface IMessageDocument extends IMessage, Document {}
