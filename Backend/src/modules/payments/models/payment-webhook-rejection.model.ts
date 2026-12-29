import { model, Model, Schema } from 'mongoose';

/** Refused deliveries per day. Usually the webhook secret here and in the Razorpay dashboard differ. */
interface IPaymentWebhookRejection {
    _id: string; // 2026-12-29
    count: number;
    lastAt: Date;
}
interface RejectionModel extends Model<IPaymentWebhookRejection> {
    count(): Promise<void>;
    recent(days: number): Promise<{ count: number; lastAt: Date | null }>;
}

const schema = new Schema<IPaymentWebhookRejection, RejectionModel>({
    _id: String,
    count: { type: Number, default: 0 },
    lastAt: { type: Date, expires: 60 * 60 * 24 * 90 },
});
const day = (d: Date) => d.toISOString().slice(0, 10);

schema.statics.count = async function () {
    if (this.db.readyState !== 1) return;
    await this.updateOne({ _id: day(new Date()) }, { $inc: { count: 1 }, $set: { lastAt: new Date() } }, { upsert: true });
};
schema.statics.recent = async function (days: number) {
    const rows = await this.find({ _id: { $gte: day(new Date(Date.now() - days * 24 * 60 * 60 * 1000)) } }).sort({ _id: -1 }).lean();
    return { count: rows.reduce((n: number, r: any) => n + r.count, 0), lastAt: rows[0]?.lastAt ?? null };
};

export const PaymentWebhookRejection = model<IPaymentWebhookRejection, RejectionModel>('PaymentWebhookRejection', schema);
