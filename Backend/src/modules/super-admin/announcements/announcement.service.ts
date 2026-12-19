import { Types } from 'mongoose';
import { z } from 'zod';
import { Company } from '../companies/company.model';
import { User } from '../../users/user.model';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { Announcement, IAnnouncement } from './announcement.model';
import { companyRecipients } from '../shared/company-recipients';
import { deliverInAppNotifications, sendPlatformEmail } from '../shared/platform-messaging';

export const createAnnouncementSchema = z
    .object({
        title: z.string().trim().min(3, 'Title needs at least 3 characters').max(150),
        message: z.string().trim().min(3, 'Message needs at least 3 characters').max(5000),
        level: z.enum(['INFO', 'WARNING', 'CRITICAL']).default('INFO'),
        audience: z.enum(['ALL', 'SELECTED']),
        companyIds: z.array(z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid company id')).max(500).default([]),
        recipients: z.enum(['ADMINS', 'ALL_USERS']).default('ALL_USERS'),
        channels: z.object({ inApp: z.boolean(), email: z.boolean() }),
        actionUrl: z
            .string()
            .trim()
            .max(500)
            .refine((v) => v === '' || v.startsWith('/') || /^https:\/\//i.test(v), 'Link must start with / or https://')
            .optional(),
    })
    .refine((v) => v.channels.inApp || v.channels.email, { message: 'Pick at least one channel', path: ['channels'] })
    .refine((v) => v.audience === 'ALL' || v.companyIds.length > 0, { message: 'Pick at least one company', path: ['companyIds'] });

export type CreateAnnouncementInput = z.infer<typeof createAnnouncementSchema>;

const STYLE = { INFO: 'INFO', WARNING: 'WARNING', CRITICAL: 'ERROR' } as const;

export class AnnouncementService {
    static async create(input: CreateAnnouncementInput, actorUserId: string) {
        const companyFilter: Record<string, unknown> = { status: 'ACTIVE' };
        if (input.audience === 'SELECTED') {
            companyFilter._id = { $in: input.companyIds.map((id) => new Types.ObjectId(id)) };
        }
        const companies = await Company.find(companyFilter).select('_id name').lean();
        if (!companies.length) throw AppError.badRequest('No active companies match this audience.');

        const actor = await User.findById(actorUserId).select('name email').lean();
        const doc = await Announcement.create({
            ...input,
            actionUrl: input.actionUrl || null,
            companyIds: companies.map((c) => c._id),
            createdById: new Types.ObjectId(actorUserId),
            createdByName: (actor as any)?.name || (actor as any)?.email || 'Super Admin',
            status: 'SENDING',
            stats: { companies: companies.length, recipients: 0, inApp: 0, emailsSent: 0, emailsFailed: 0 },
        });

        await AuditLogService.log({
            action: AuditAction.ANNOUNCEMENT_SENT,
            actorId: actorUserId,
            success: true,
            description: `Announcement "${input.title}" sent to ${companies.length} compan${companies.length === 1 ? 'y' : 'ies'}`,
            metadata: { announcementId: String(doc._id), channels: input.channels, recipients: input.recipients },
        });

        // Delivery can take a while for large audiences; the list shows progress.
        setImmediate(() => {
            this.deliver(doc, companies as any[]).catch((err) => console.error('[Announcements] delivery crashed:', err));
        });
        return doc.toObject();
    }

    /** Sends to every company in turn and records the totals. */
    static async deliver(doc: IAnnouncement, companies: { _id: Types.ObjectId; name: string }[]) {
        const stats = { companies: companies.length, recipients: 0, inApp: 0, emailsSent: 0, emailsFailed: 0 };
        let failedCompanies = 0;
        for (const company of companies) {
            const companyId = String(company._id);
            try {
                const people = await companyRecipients(companyId, doc.recipients);
                stats.recipients += people.length;
                if (!people.length) continue;

                if (doc.channels.inApp) {
                    stats.inApp += await deliverInAppNotifications({
                        companyId,
                        recipientIds: people.map((p) => p.id),
                        type: 'SYSTEM_ANNOUNCEMENT',
                        category: 'ANNOUNCEMENT',
                        title: doc.title,
                        message: doc.message,
                        style: STYLE[doc.level],
                        icon: 'megaphone',
                        actionUrl: doc.actionUrl || undefined,
                        eventId: `announcement_${String(doc._id)}`,
                        actorId: String(doc.createdById),
                        metadata: { announcementId: String(doc._id), level: doc.level },
                    });
                }
                if (doc.channels.email) {
                    const emails = [...new Set(people.map((p) => p.email).filter((e): e is string => !!e))];
                    const res = await sendPlatformEmail({
                        to: emails,
                        subject: `${doc.level === 'CRITICAL' ? '[Important] ' : ''}${doc.title}`,
                        title: doc.title,
                        message: doc.message,
                        actionUrl: doc.actionUrl || undefined,
                        companyId,
                        category: 'platform-announcement',
                        footer: `You receive this because you use WorkSphere at ${company.name}.`,
                    });
                    stats.emailsSent += res.sent;
                    stats.emailsFailed += res.failed;
                }
            } catch (err) {
                failedCompanies++;
                console.error(`[Announcements] company ${companyId} failed:`, (err as Error)?.message);
            }
        }

        const status =
            failedCompanies === companies.length ? 'FAILED' : failedCompanies > 0 || stats.emailsFailed > 0 ? 'PARTIAL' : 'SENT';
        await Announcement.updateOne(
            { _id: doc._id },
            {
                $set: {
                    stats,
                    status,
                    sentAt: new Date(),
                    error: failedCompanies ? `${failedCompanies} compan${failedCompanies === 1 ? 'y' : 'ies'} failed` : null,
                },
            }
        );
    }

    static async list(page = 1, limit = 20) {
        const p = Math.max(1, page);
        const l = Math.min(100, Math.max(1, limit));
        const [items, total] = await Promise.all([
            Announcement.find().sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
            Announcement.countDocuments(),
        ]);
        return {
            items: items.map((a: any) => ({
                id: String(a._id),
                title: a.title,
                message: a.message,
                level: a.level,
                audience: a.audience,
                companyCount: a.companyIds?.length || 0,
                recipients: a.recipients,
                channels: a.channels,
                actionUrl: a.actionUrl,
                status: a.status,
                stats: a.stats,
                createdByName: a.createdByName,
                createdAt: a.createdAt,
                sentAt: a.sentAt,
                error: a.error,
            })),
            pagination: { page: p, limit: l, total, totalPages: Math.ceil(total / l) || 0 },
        };
    }
}
