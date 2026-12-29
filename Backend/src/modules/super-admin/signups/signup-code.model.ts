import { Schema, model } from 'mongoose';

/** The code that proves an email address belongs to whoever signs up. One per address. */
export interface ISignupCode {
    _id: string; // email
    codeHash: string;
    tries: number;
    sentAt: Date;
    expiresAt: Date;
}
const schema = new Schema<ISignupCode>({
    _id: String,
    codeHash: { type: String, required: true },
    tries: { type: Number, default: 0 },
    sentAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, expires: 0 },
});
export const SignupCode = model<ISignupCode>('SignupCode', schema);
