import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';
import { runInBackground } from '../../utils/background';
import { buildSearchRegex } from '../../utils/regex';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { deliverMail } from '../companyadmin/settings/company-mail-delivery.service';
import { EMAIL_TEMPLATES, EmailTemplateKey, renderTemplate } from '../emails/email-templates';
import { Role } from '../roles/role.model';
import { SuperAdminNotificationService } from '../super-admin/notifications/super-admin-notification.service';
import { objectId, paged, pageOf } from '../super-admin/shared/parse-body';
import { platformRoleOf } from '../super-admin/team/platform-access';
import { User } from '../users/user.model';
import { CONTACT_STATUSES, CONTACT_TOPICS, ContactMessage, IContactMessage } from './contact-message.model';

const MAX_REPLIES = 100;
const PAGE = '/superadmin/pages/contact-messages';
const TOPIC_LABEL: Record<IContactMessage['topic'], string> = {
    DEMO: 'Book a demo', SALES: 'Plans and pricing', SUPPORT: 'Help with the product', BILLING: 'Billing', PRIVACY: 'Privacy and data', OTHER: 'Something else',
};

export const contactFormSchema = z
    .object({
        name: z.string().trim().min(2, 'Enter your name').max(100, 'Use at most 100 characters in the name'),
        email: z.string().trim().toLowerCase().email('Enter a valid email address').max(254),
        company: z.string().trim().max(120, 'Use at most 120 characters in the company name').default(''),
        phone: z.string().trim().max(30, 'Enter a valid phone number').regex(/^[+\d\s().-]*$/, 'Enter a valid phone number').default(''),
        topic: z.enum(CONTACT_TOPICS, 'Choose a topic').default('OTHER'),
        message: z.string().trim().min(10, 'Write a few words about your question').max(5000, 'Use at most 5,000 characters'),
        /** Hidden on the page: only automatic form fillers write something here. */
        website: z.string().max(500).default(''),
    })
    .strict();
export const contactReplySchema = z.object({ message: z.string().trim().min(1, 'Write a message').max(10_000, 'Use at most 10,000 characters') }).strict();
export const contactUpdateSchema = z.object({ status: z.enum(CONTACT_STATUSES) }).strict();

const row = (m: any) => ({
    id: String(m._id), name: m.name, email: m.email, company: m.company, topic: m.topic, status: m.status, unread: m.unread,
    excerpt: String(m.message).replace(/\s+/g, ' ').slice(0, 140), createdAt: m.createdAt,
});

async function sendTemplate(to: string | string[], key: EmailTemplateKey, vars: Record<string, string>, replyTo?: string) {
    await deliverMail({ to, replyTo, category: key, ...renderTemplate(key, EMAIL_TEMPLATES[key], vars), template: { key, vars } });
}

export class ContactService {
    // ── Public form ──────────────────────────────────────────────────────────

    static async create(input: z.infer<typeof contactFormSchema>): Promise<void> {
        const { website, ...fields } = input;
        // A form filler gets the same answer as a person and learns nothing from it.
        if (website) return;
        const saved = await ContactMessage.create(fields);
        SuperAdminNotificationService.dispatch({
            type: 'NEW_SUPPORT_TICKET', title: 'New contact message', message: `${saved.name} wrote about "${TOPIC_LABEL[saved.topic]}".`,
            entityId: saved._id, entityType: 'ContactMessage', eventId: `contact_new_${saved._id}`, actionUrl: `${PAGE}?message=${saved._id}`,
            metadata: { subject: TOPIC_LABEL[saved.topic], companyName: saved.company || saved.name, bypassCooldown: true },
        }).catch(() => {});
        runInBackground('contact message', () => this.tellTeam(saved));
    }

    // ── Platform team ────────────────────────────────────────────────────────

    static async list(query: any) {
        const p = pageOf(query);
        const filter: any = {};
        const status = String(query.status || '').toUpperCase();
        if ((CONTACT_STATUSES as readonly string[]).includes(status)) filter.status = status;
        if (query.search) {
            const text = buildSearchRegex(String(query.search).trim().slice(0, 100));
            filter.$or = [{ name: text }, { email: text }, { company: text }, { message: text }];
        }
        const [rows, total, waiting] = await Promise.all([
            ContactMessage.find(filter).select('-replies').sort({ createdAt: -1 }).skip(p.skip).limit(p.limit).lean(),
            ContactMessage.countDocuments(filter),
            ContactMessage.countDocuments({ status: 'NEW' }),
        ]);
        return { ...paged(rows.map(row), total, p), waiting };
    }

    static async get(id: string) {
        const m = await ContactMessage.findById(objectId(id, 'Message')).lean();
        if (!m) throw AppError.notFound('Message not found');
        return {
            ...row(m), phone: m.phone, message: m.message,
            replies: m.replies.map((r) => ({ id: String(r._id), body: r.body, authorName: r.authorName, createdAt: r.createdAt })),
        };
    }

    static async markSeen(id: string): Promise<void> {
        await ContactMessage.updateOne({ _id: objectId(id, 'Message') }, { $set: { unread: false } }, { timestamps: false });
    }

    /** Emails the answer first: only an answer that left is saved, so the page never claims one that did not. */
    static async reply(actorId: string, id: string, body: string) {
        const _id = objectId(id, 'Message');
        const m = await ContactMessage.findById(_id).lean();
        if (!m) throw AppError.notFound('Message not found');
        if (m.replies.length >= MAX_REPLIES) throw AppError.conflict('This message has too many answers. Write to the person by email.');
        const author = await User.findById(actorId).select('name email').lean();
        const vars = { name: m.name, topic: TOPIC_LABEL[m.topic], message: body, question: m.message };
        try {
            await sendTemplate(m.email, 'contact-reply', vars, env.SUPPORT_EMAIL || undefined);
        } catch (err: any) {
            console.error('[Contact] answer not sent:', err?.message);
            // Not a 5xx: those reach the browser with a general text instead of this one.
            throw new AppError('The email could not be sent, so nothing was saved. Check the mail settings and try again.', 422);
        }
        await ContactMessage.updateOne(
            { _id },
            { $push: { replies: { authorId: new Types.ObjectId(actorId), authorName: author?.name || author?.email || 'Unknown', body } as any }, $set: { status: 'ANSWERED', unread: false } }
        );
        return this.get(id);
    }

    static async update(id: string, input: z.infer<typeof contactUpdateSchema>) {
        const done = await ContactMessage.updateOne({ _id: objectId(id, 'Message') }, { $set: input });
        if (!done.matchedCount) throw AppError.notFound('Message not found');
        return this.get(id);
    }

    static async remove(actorId: string, id: string): Promise<void> {
        const done = await ContactMessage.deleteOne({ _id: objectId(id, 'Message') });
        if (!done.deletedCount) throw AppError.notFound('Message not found');
        AuditLogService.log({ action: AuditAction.CONTACT_MESSAGE_DELETED, actorId, success: true, description: 'Contact message deleted', metadata: { messageId: id } }).catch(() => {});
    }

    /** To the support address from the platform settings; without one, to the people who may answer. */
    private static async tellTeam(m: IContactMessage) {
        const to = env.SUPPORT_EMAIL ? [env.SUPPORT_EMAIL] : await this.staffEmails();
        if (!to.length) return;
        const vars = {
            name: m.name, email: m.email, company: m.company || 'Not given', phone: m.phone || 'Not given', topic: TOPIC_LABEL[m.topic], message: m.message,
            link: `${env.APP_URL}${PAGE}?message=${m._id}`,
        };
        await sendTemplate(to, 'contact-received', vars, m.email);
    }

    private static async staffEmails(): Promise<string[]> {
        const role = await Role.findOne({ name: 'SUPER_ADMIN' }).select('_id').lean();
        if (!role) return [];
        const staff = await User.find({ role: role._id, isActive: true }).select('email platformRole').lean();
        return staff.filter((s: any) => ['OWNER', 'SUPPORT'].includes(platformRoleOf(s))).map((s) => s.email).filter(Boolean);
    }
}
