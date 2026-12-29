import { Schema, Types, model } from 'mongoose';

/** The platform team's own wording of a system email. Without one, the built-in email is sent. */
export interface IEmailTemplate {
    _id: string;
    subject: string;
    body: string;
    updatedBy: Types.ObjectId | null;
    updatedAt?: Date;
}

const schema = new Schema<IEmailTemplate>(
    {
        _id: String,
        subject: { type: String, required: true },
        body: { type: String, required: true },
        updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);

export const EmailTemplate = model<IEmailTemplate>('EmailTemplate', schema);
