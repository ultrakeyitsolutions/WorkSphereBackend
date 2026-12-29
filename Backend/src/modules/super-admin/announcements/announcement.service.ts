import { Types } from 'mongoose';
import { z } from 'zod';
import { Company } from '../companies/company.model';
import { User } from '../../users/user.model';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { objectId } from '../shared/parse-body';
import { withHeartbeat } from '../../../utils/heartbeat';
import { Announcement, AnnouncementStatus, IAnnouncement } from './announcement.model';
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
        /** Keep it for later instead of sending it. */
        draft: z.boolean().default(false),
        /** Send it at this time instead of now. */
        sendAt: z.string().datetime({ offset: true, message: 'Choose a date and time' }).nullable().default(null),
    })
    .refine((v) => v.channels.inApp || v.channels.email, { message: 'Pick at least one channel', path: ['channels'] })
    .refine((v) => v.audience === 'ALL' || v.companyIds.length > 0, { message: 'Pick at least one company', path: ['companyIds'] });

export type CreateAnnouncementInput = z.infer<typeof createAnnouncementSchema>;

const DAY = 24 * 60 * 60 * 1000;
const LATEST_MS = 6 * 60 * 60 * 1000;
const EDITABLE: AnnouncementStatus[] = ['DRAFT', 'SCHEDULED'];
let timer: NodeJS.Timeout | null = null;

const STYLE = { INFO: 'INFO', WARNING: 'WARNING', CRITICAL: 'ERROR' } as const;

export class AnnouncementService {
    /** Saves a draft, plans it for later (`sendAt`), or sends it right away. */
    static async create(input: CreateAnnouncementInput, actorUserId: string) {
        const { draft, sendAt, ...content } = input;
        const later = this.plannedTime(input);
        const actor = await User.findById(actorUserId).select('name email').lean();
        const doc = await Announcement.create({
            ...content,
            actionUrl: content.actionUrl || null,
            createdById: new Types.ObjectId(actorUserId),
            createdByName: (actor as any)?.name || (actor as any)?.email || 'Super Admin',
            status: later ? 'SCHEDULED' : 'DRAFT',
            scheduledAt: later,
        });
        if (later) this.audit(AuditAction.ANNOUNCEMENT_SCHEDULED, actorUserId, `Announcement "${doc.title}" planned for ${later.toISOString()}`, doc);
        if (draft || later) return doc.toObject();
        try {
            return await this.send(String(doc._id), actorUserId);
        } catch (err) {
            await Announcement.deleteOne({ _id: doc._id, status: 'DRAFT' });
            throw err;
        }
    }

    /** Changes a draft or a planned announcement; also moves it, or sends it now. */
    static async update(id: string, input: CreateAnnouncementInput, actorUserId: string) {
        const { draft, sendAt, ...content } = input;
        const later = this.plannedTime(input);
        const doc = await Announcement.findOneAndUpdate(
            { _id: objectId(id, 'Announcement'), status: { $in: EDITABLE } },
            { $set: { ...content, actionUrl: content.actionUrl || null, status: later ? 'SCHEDULED' : 'DRAFT', scheduledAt: later, error: null } },
            { returnDocument: 'after' }
        );
        if (!doc) throw AppError.conflict('This announcement was already sent.');
        if (later) this.audit(AuditAction.ANNOUNCEMENT_SCHEDULED, actorUserId, `Announcement "${doc.title}" planned for ${later.toISOString()}`, doc);
        return draft || later ? doc.toObject() : this.send(id, actorUserId);
    }

    static async remove(id: string, actorUserId: string) {
        const doc = await Announcement.findOneAndDelete({ _id: objectId(id, 'Announcement'), status: { $in: EDITABLE } });
        if (!doc) throw AppError.conflict('An announcement that was sent stays in the list.');
        this.audit(AuditAction.ANNOUNCEMENT_DELETED, actorUserId, `Announcement "${doc.title}" deleted before it was sent`, doc);
    }

    private static plannedTime(input: CreateAnnouncementInput): Date | null {
        if (input.draft || !input.sendAt) return null;
        const at = new Date(input.sendAt);
        if (+at < Date.now() + 60_000) throw AppError.badRequest('Choose a time in the future, or send it now.');
        if (+at > Date.now() + 366 * DAY) throw AppError.badRequest('Choose a time within one year.');
        return at;
    }

    /** Only one server can take it out of draft or scheduled, so nobody gets it twice. */
    private static async send(id: string, actorUserId: string | null, from: AnnouncementStatus[] = EDITABLE) {
        const waiting = await Announcement.findOne({ _id: id, status: { $in: from } }).lean();
        if (!waiting) throw AppError.conflict('This announcement was already sent.');
        const companyFilter: Record<string, unknown> = { status: 'ACTIVE' };
        if (waiting.audience === 'SELECTED') companyFilter._id = { $in: waiting.companyIds };
        const companies = await Company.find(companyFilter).select('_id name').lean();
        if (!companies.length) throw AppError.badRequest('No active companies match this audience.');

        const doc = await Announcement.findOneAndUpdate(
            { _id: id, status: { $in: from } },
            { $set: { status: 'SENDING', error: null, companyIds: companies.map((c) => c._id), stats: { companies: companies.length, recipients: 0, inApp: 0, emailsSent: 0, emailsFailed: 0 } } },
            { returnDocument: 'after' }
        );
        if (!doc) throw AppError.conflict('This announcement was already sent.');
        this.audit(AuditAction.ANNOUNCEMENT_SENT, actorUserId, `Announcement "${doc.title}" sent to ${companies.length} compan${companies.length === 1 ? 'y' : 'ies'}`, doc);

        // Delivery can take a while for large audiences; the list shows progress.
        setImmediate(() => {
            this.deliver(doc, companies as any[]).catch((err) => console.error('[Announcements] delivery crashed:', err));
        });
        return doc.toObject();
    }

    /** Background job: sends what is due. */
    static async sendDue(now = new Date()): Promise<number> {
        const due = await Announcement.find({ status: 'SCHEDULED', scheduledAt: { $lte: now } }).select('_id scheduledAt').sort({ scheduledAt: 1 }).limit(20).lean();
        let sent = 0;
        for (const { _id, scheduledAt } of due) {
            const failed = (error: string) => Announcement.updateOne({ _id, status: 'SCHEDULED' }, { $set: { status: 'DRAFT', scheduledAt: null, error } });
            // The server was down for long: "tonight at 8" must not arrive the next day.
            if (+now - +scheduledAt! > LATEST_MS) {
                await failed('Not sent: the planned time passed while the server was not running.');
                continue;
            }
            try {
                await this.send(String(_id), null, ['SCHEDULED']);
                sent++;
            } catch (err: any) {
                if (err?.statusCode === 400) await failed(`Not sent: ${err.message}`);
                else if (err?.statusCode !== 409) throw err;
            }
        }
        return sent;
    }

    static start(intervalMs = 60_000) {
        if (timer) return;
        timer = setInterval(() => {
            withHeartbeat('ANNOUNCEMENTS', this.sendDue()).catch((e) => console.error('[Announcements] sending planned ones failed:', e?.message));
        }, intervalMs);
        timer.unref?.();
    }

    private static audit(action: AuditAction, actorId: string | null, description: string, doc: IAnnouncement) {
        AuditLogService.log({ action, actorId: actorId || undefined, success: true, description, metadata: { announcementId: String(doc._id), channels: doc.channels, recipients: doc.recipients } }).catch(() => {});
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
        const picked = items.filter((a) => EDITABLE.includes(a.status)).flatMap((a) => a.companyIds);
        const names = new Map((await Company.find({ _id: { $in: picked } }).select('name').lean()).map((c: any) => [String(c._id), c.name as string]));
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
                scheduledAt: a.scheduledAt ?? null,
                // Needed to go on writing it.
                companies: EDITABLE.includes(a.status) ? a.companyIds.map((id: any) => ({ id: String(id), name: names.get(String(id)) ?? 'Unknown company' })) : undefined,
                error: a.error,
            })),
            pagination: { page: p, limit: l, total, totalPages: Math.ceil(total / l) || 0 },
        };
    }
}
