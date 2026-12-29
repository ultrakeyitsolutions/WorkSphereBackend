import { Schema, Types, model } from 'mongoose';

/**
 * One line per email: who, what kind, and whether the mail server took it. The text is not kept,
 * because emails contain sign-in codes and links. Entries are deleted after 90 days.
 */
export interface IEmailLog {
    to: string;
    subject: string;
    category: string;
    template: string | null;
    companyId: Types.ObjectId | null;
    status: 'SENT' | 'FAILED';
    error: string | null;
    messageId: string | null;
    sender: string | null;
    /** The company's own mail server failed and WorkSphere's was used instead. */
    fallbackUsed: boolean;
    createdAt: Date;
}

const schema = new Schema<IEmailLog>({
    to: { type: String, required: true },
    subject: { type: String, default: '' },
    category: { type: String, default: 'general' },
    template: { type: String, default: null },
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    status: { type: String, enum: ['SENT', 'FAILED'], required: true },
    error: { type: String, default: null },
    messageId: { type: String, default: null },
    sender: { type: String, default: null },
    fallbackUsed: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
});
schema.index({ createdAt: -1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
schema.index({ status: 1, createdAt: -1 });
schema.index({ to: 1, createdAt: -1 });
schema.index({ companyId: 1, createdAt: -1 });

export const EmailLog = model<IEmailLog>('EmailLog', schema);
