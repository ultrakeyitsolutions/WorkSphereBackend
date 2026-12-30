import { Schema, Types, model } from 'mongoose';

export const CONTACT_TOPICS = ['DEMO', 'SALES', 'SUPPORT', 'BILLING', 'PRIVACY', 'OTHER'] as const;
export const CONTACT_STATUSES = ['NEW', 'ANSWERED', 'CLOSED'] as const;

/** An answer that was emailed to the visitor. */
export interface IContactReply {
    _id: Types.ObjectId;
    authorId: Types.ObjectId | null;
    authorName: string;
    body: string;
    createdAt: Date;
}

/** Sent with the form on the public contact page, by someone who may not have an account. */
export interface IContactMessage {
    _id: Types.ObjectId;
    name: string;
    email: string;
    company: string;
    phone: string;
    topic: (typeof CONTACT_TOPICS)[number];
    message: string;
    status: (typeof CONTACT_STATUSES)[number];
    /** Nobody who can answer has opened it yet. */
    unread: boolean;
    replies: IContactReply[];
    createdAt: Date;
    updatedAt: Date;
}

const replySchema = new Schema<IContactReply>({
    authorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    authorName: { type: String, default: '' },
    body: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
});

const schema = new Schema<IContactMessage>(
    {
        name: { type: String, required: true },
        email: { type: String, required: true, lowercase: true },
        company: { type: String, default: '' },
        phone: { type: String, default: '' },
        topic: { type: String, enum: CONTACT_TOPICS, default: 'OTHER' },
        message: { type: String, required: true },
        status: { type: String, enum: CONTACT_STATUSES, default: 'NEW' },
        unread: { type: Boolean, default: true },
        replies: { type: [replySchema], default: [] },
    },
    { timestamps: true }
);
schema.index({ status: 1, createdAt: -1 });
schema.index({ createdAt: -1 });

export const ContactMessage = model<IContactMessage>('ContactMessage', schema);
