import { Schema, model, Types, Document } from 'mongoose';

export type AnnouncementAudience = 'ALL' | 'SELECTED';
export type AnnouncementRecipients = 'ADMINS' | 'ALL_USERS';
export type AnnouncementStatus = 'DRAFT' | 'SCHEDULED' | 'SENDING' | 'SENT' | 'PARTIAL' | 'FAILED';
export type AnnouncementLevel = 'INFO' | 'WARNING' | 'CRITICAL';

export interface IAnnouncement extends Document {
    title: string;
    message: string;
    level: AnnouncementLevel;
    audience: AnnouncementAudience;
    companyIds: Types.ObjectId[];
    recipients: AnnouncementRecipients;
    channels: { inApp: boolean; email: boolean };
    actionUrl?: string | null;
    status: AnnouncementStatus;
    stats: { companies: number; recipients: number; inApp: number; emailsSent: number; emailsFailed: number };
    createdById: Types.ObjectId;
    createdByName?: string;
    /** When a scheduled announcement goes out. */
    scheduledAt?: Date | null;
    sentAt?: Date | null;
    error?: string | null;
    createdAt: Date;
    updatedAt: Date;
}

const announcementSchema = new Schema<IAnnouncement>(
    {
        title: { type: String, required: true, trim: true, maxlength: 150 },
        message: { type: String, required: true, trim: true, maxlength: 5000 },
        level: { type: String, enum: ['INFO', 'WARNING', 'CRITICAL'], default: 'INFO' },
        audience: { type: String, enum: ['ALL', 'SELECTED'], required: true },
        companyIds: [{ type: Schema.Types.ObjectId, ref: 'Company' }],
        recipients: { type: String, enum: ['ADMINS', 'ALL_USERS'], default: 'ALL_USERS' },
        channels: {
            inApp: { type: Boolean, default: true },
            email: { type: Boolean, default: false },
        },
        actionUrl: { type: String, default: null },
        status: { type: String, enum: ['DRAFT', 'SCHEDULED', 'SENDING', 'SENT', 'PARTIAL', 'FAILED'], default: 'SENDING', index: true },
        stats: {
            companies: { type: Number, default: 0 },
            recipients: { type: Number, default: 0 },
            inApp: { type: Number, default: 0 },
            emailsSent: { type: Number, default: 0 },
            emailsFailed: { type: Number, default: 0 },
        },
        createdById: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        createdByName: { type: String },
        scheduledAt: { type: Date, default: null },
        sentAt: { type: Date, default: null },
        error: { type: String, default: null },
    },
    { timestamps: true }
);

announcementSchema.index({ createdAt: -1 });

export const Announcement = model<IAnnouncement>('PlatformAnnouncement', announcementSchema);
export default Announcement;
