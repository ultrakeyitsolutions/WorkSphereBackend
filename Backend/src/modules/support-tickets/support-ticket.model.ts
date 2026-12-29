import { Schema, Types, model } from 'mongoose';

export const TICKET_STATUSES = ['OPEN', 'WAITING', 'RESOLVED', 'CLOSED'] as const;
export const TICKET_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export const TICKET_CATEGORIES = ['BUG', 'BILLING', 'ACCOUNT', 'QUESTION', 'OTHER'] as const;

export interface ITicketMessage {
    _id: Types.ObjectId;
    authorId: Types.ObjectId | null;
    authorName: string;
    /** From the platform team. */
    fromStaff: boolean;
    /** Only the platform team sees it. */
    internal: boolean;
    body: string;
    createdAt: Date;
}

export interface ISupportTicket {
    _id: Types.ObjectId;
    number: number;
    companyId: Types.ObjectId;
    createdBy: Types.ObjectId;
    subject: string;
    category: (typeof TICKET_CATEGORIES)[number];
    priority: (typeof TICKET_PRIORITIES)[number];
    /** OPEN: our turn. WAITING: the company's turn. */
    status: (typeof TICKET_STATUSES)[number];
    assigneeId: Types.ObjectId | null;
    messages: ITicketMessage[];
    lastMessageAt: Date;
    /** Something new the other side has not opened yet. */
    unreadByStaff: boolean;
    unreadByCompany: boolean;
    createdAt: Date;
    updatedAt: Date;
}

const messageSchema = new Schema<ITicketMessage>({
    authorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    authorName: { type: String, default: '' },
    fromStaff: { type: Boolean, required: true },
    internal: { type: Boolean, default: false },
    body: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
});

const schema = new Schema<ISupportTicket>(
    {
        number: { type: Number, required: true, unique: true },
        companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
        createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        subject: { type: String, required: true },
        category: { type: String, enum: TICKET_CATEGORIES, default: 'QUESTION' },
        priority: { type: String, enum: TICKET_PRIORITIES, default: 'NORMAL' },
        status: { type: String, enum: TICKET_STATUSES, default: 'OPEN' },
        assigneeId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        messages: { type: [messageSchema], default: [] },
        lastMessageAt: { type: Date, default: Date.now },
        unreadByStaff: { type: Boolean, default: true },
        unreadByCompany: { type: Boolean, default: false },
    },
    { timestamps: true }
);
schema.index({ companyId: 1, lastMessageAt: -1 });
schema.index({ status: 1, lastMessageAt: -1 });
schema.index({ assigneeId: 1, status: 1 });

export const SupportTicket = model<ISupportTicket>('SupportTicket', schema);

const Counter = model<{ _id: string; next: number }>('SupportTicketCounter', new Schema({ _id: String, next: { type: Number, default: 1000 } }));
/** #1001, #1002, … */
export async function nextTicketNumber(): Promise<number> {
    const take = () => Counter.findOneAndUpdate({ _id: 'ticket' }, { $inc: { next: 1 } }, { returnDocument: 'after' }).lean();
    let counter = await take();
    if (!counter) {
        await Counter.create({ _id: 'ticket', next: 1000 }).catch((err: any) => { if (err?.code !== 11000) throw err; });
        counter = await take();
    }
    return counter!.next;
}
