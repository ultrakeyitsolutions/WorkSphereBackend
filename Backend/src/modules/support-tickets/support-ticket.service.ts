import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';
import { runInBackground } from '../../utils/background';
import { buildSearchRegex } from '../../utils/regex';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { deliverMail } from '../companyadmin/settings/company-mail-delivery.service';
import { EMAIL_TEMPLATES, renderTemplate } from '../emails/email-templates';
import { Role } from '../roles/role.model';
import { Company } from '../super-admin/companies/company.model';
import { SuperAdminNotificationService } from '../super-admin/notifications/super-admin-notification.service';
import { objectId, paged, pageOf } from '../super-admin/shared/parse-body';
import { deliverInAppNotifications } from '../super-admin/shared/platform-messaging';
import { platformRoleOf } from '../super-admin/team/platform-access';
import { User } from '../users/user.model';
import { ISupportTicket, nextTicketNumber, SupportTicket, TICKET_CATEGORIES, TICKET_PRIORITIES, TICKET_STATUSES } from './support-ticket.model';

const MAX_MESSAGES = 500;
/** Open tickets a company can have at a time; more is almost always a mistake or abuse. */
const MAX_OPEN = 50;
const body = z.string().trim().min(1, 'Write a message').max(10_000, 'Use at most 10,000 characters');

export const createTicketSchema = z
    .object({
        subject: z.string().trim().min(3, 'Enter a subject').max(150, 'Use at most 150 characters in the subject'),
        category: z.enum(TICKET_CATEGORIES).default('QUESTION'),
        priority: z.enum(TICKET_PRIORITIES).default('NORMAL'),
        message: body,
    })
    .strict();
export const companyReplySchema = z.object({ message: body }).strict();
export const staffReplySchema = z.object({ message: body, internal: z.boolean().default(false), resolve: z.boolean().default(false) }).strict();
export const updateTicketSchema = z
    .object({
        status: z.enum(TICKET_STATUSES),
        priority: z.enum(TICKET_PRIORITIES),
        assigneeId: z.string().regex(/^[a-f\d]{24}$/i, 'Unknown team member').nullable(),
    })
    .partial()
    .strict();

const summary = (t: any) => ({
    id: String(t._id), number: t.number, subject: t.subject, category: t.category, priority: t.priority, status: t.status,
    createdAt: t.createdAt, lastMessageAt: t.lastMessageAt,
});
const messageView = (m: any) => ({ id: String(m._id), body: m.body, authorName: m.authorName, fromStaff: m.fromStaff, createdAt: m.createdAt });
/** A company sees answers as coming from the platform, not from one of its team members. */
const companyMessageView = (m: any) => ({ ...messageView(m), ...(m.fromStaff ? { authorName: env.APP_NAME || 'UWorkSphere' } : {}) });

async function nameOf(userId: string): Promise<string> {
    const user = await User.findById(userId).select('name email').lean();
    return user?.name || user?.email || 'Unknown';
}

export class SupportTicketService {
    // ── Company side: only its own tickets, never internal notes ─────────────

    static async listForCompany(companyId: string, query: any) {
        const p = pageOf(query, 50);
        const filter: any = { companyId: new Types.ObjectId(companyId) };
        if (query.status === 'open') filter.status = { $in: ['OPEN', 'WAITING'] };
        if (query.status === 'done') filter.status = { $in: ['RESOLVED', 'CLOSED'] };
        const [rows, total] = await Promise.all([
            SupportTicket.find(filter).select('-messages').sort({ lastMessageAt: -1 }).skip(p.skip).limit(p.limit).lean(),
            SupportTicket.countDocuments(filter),
        ]);
        return paged(rows.map((t) => ({ ...summary(t), unread: t.unreadByCompany })), total, p);
    }

    static async create(companyId: string, userId: string, input: z.infer<typeof createTicketSchema>) {
        const open = await SupportTicket.countDocuments({ companyId, status: { $in: ['OPEN', 'WAITING'] } });
        if (open >= MAX_OPEN) throw AppError.conflict(`Your company already has ${MAX_OPEN} open tickets. Add to one of those, or close some first.`);
        const [number, authorName, company] = await Promise.all([nextTicketNumber(), nameOf(userId), Company.findById(companyId).select('name').lean()]);
        const ticket = await SupportTicket.create({
            number, companyId, createdBy: userId, subject: input.subject, category: input.category, priority: input.priority,
            messages: [{ authorId: userId, authorName, fromStaff: false, internal: false, body: input.message }] as any,
        });
        SuperAdminNotificationService.dispatch({
            type: input.priority === 'URGENT' ? 'CRITICAL_SUPPORT_TICKET' : 'NEW_SUPPORT_TICKET',
            companyId, actorId: userId, entityId: ticket._id, entityType: 'SupportTicket', eventId: `ticket_new_${ticket._id}`,
            actionUrl: `/superadmin/pages/support?ticket=${ticket._id}`,
            metadata: { ticketNumber: number, companyName: company?.name || '', subject: input.subject, priority: input.priority, ticketId: String(ticket._id), bypassCooldown: true },
        }).catch(() => {});
        return this.getForCompany(companyId, String(ticket._id));
    }

    static async getForCompany(companyId: string, id: string) {
        const filter = { _id: objectId(id, 'Ticket'), companyId: new Types.ObjectId(companyId) };
        const ticket = await SupportTicket.findOne(filter).lean();
        if (!ticket) throw AppError.notFound('Ticket not found');
        if (ticket.unreadByCompany) await SupportTicket.updateOne(filter, { $set: { unreadByCompany: false } }, { timestamps: false });
        return { ...summary(ticket), messages: ticket.messages.filter((m) => !m.internal).map(companyMessageView) };
    }

    /** A reply opens a resolved ticket again; a closed one is final. */
    static async replyFromCompany(companyId: string, userId: string, id: string, message: string) {
        const authorName = await nameOf(userId);
        const ticket = await this.push(
            { _id: objectId(id, 'Ticket'), companyId: new Types.ObjectId(companyId), status: { $ne: 'CLOSED' } },
            { authorId: userId, authorName, fromStaff: false, internal: false, body: message },
            { status: 'OPEN', unreadByStaff: true }
        );
        const company = await Company.findById(companyId).select('name').lean();
        SuperAdminNotificationService.dispatch({
            type: 'NEW_SUPPORT_TICKET', title: `Reply on ticket #${ticket.number}`, message: `"${company?.name || 'A company'}" replied: "${ticket.subject}".`,
            companyId, actorId: userId, entityId: ticket._id, entityType: 'SupportTicket', eventId: `ticket_reply_${ticket.messages.at(-1)!._id}`,
            actionUrl: `/superadmin/pages/support?ticket=${ticket._id}`,
            ...(ticket.assigneeId ? { targetSuperAdminIds: [ticket.assigneeId] } : {}),
            metadata: { ticketNumber: ticket.number, companyName: company?.name || '', subject: ticket.subject, ticketId: String(ticket._id), bypassCooldown: true },
        }).catch(() => {});
        return this.getForCompany(companyId, id);
    }

    static async closeFromCompany(companyId: string, id: string) {
        const done = await SupportTicket.updateOne({ _id: objectId(id, 'Ticket'), companyId }, { $set: { status: 'CLOSED' } });
        if (!done.matchedCount) throw AppError.notFound('Ticket not found');
        return this.getForCompany(companyId, id);
    }

    // ── Platform team ────────────────────────────────────────────────────────

    static async list(query: any, actorId: string) {
        const p = pageOf(query);
        const filter: any = {};
        const status = String(query.status || '').toUpperCase();
        if ((TICKET_STATUSES as readonly string[]).includes(status)) filter.status = status;
        else if (status === 'ACTIVE') filter.status = { $in: ['OPEN', 'WAITING'] };
        if (query.assignee === 'me') filter.assigneeId = new Types.ObjectId(actorId);
        else if (query.assignee === 'none') filter.assigneeId = null;
        if (query.companyId && Types.ObjectId.isValid(String(query.companyId))) filter.companyId = new Types.ObjectId(String(query.companyId));
        if (query.search) {
            const search = String(query.search).trim();
            const number = Number(search.replace(/^#/, ''));
            const text = buildSearchRegex(search);
            const companies = await Company.find({ name: text }).select('_id').limit(100).lean();
            filter.$or = [{ subject: text }, { companyId: { $in: companies.map((c) => c._id) } }, ...(Number.isInteger(number) && number > 0 ? [{ number }] : [])];
        }
        const [rows, total, open, unassigned] = await Promise.all([
            SupportTicket.find(filter).select('-messages').sort({ lastMessageAt: -1 }).skip(p.skip).limit(p.limit).populate('companyId', 'name').populate('assigneeId', 'name').lean(),
            SupportTicket.countDocuments(filter),
            SupportTicket.countDocuments({ status: 'OPEN' }),
            SupportTicket.countDocuments({ status: { $in: ['OPEN', 'WAITING'] }, assigneeId: null }),
        ]);
        const items = rows.map((t: any) => ({ ...summary(t), unread: t.unreadByStaff, companyName: t.companyId?.name ?? 'Erased company', assigneeName: t.assigneeId?.name ?? null }));
        return { ...paged(items, total, p), open, unassigned };
    }

    static async get(id: string) {
        const ticket: any = await SupportTicket.findById(objectId(id, 'Ticket')).populate('companyId', 'name').populate('createdBy', 'name email').lean();
        if (!ticket) throw AppError.notFound('Ticket not found');
        return {
            ...summary(ticket),
            companyId: ticket.companyId ? String(ticket.companyId._id) : null, companyName: ticket.companyId?.name ?? 'Erased company',
            createdByName: ticket.createdBy?.name ?? null, createdByEmail: ticket.createdBy?.email ?? null,
            assigneeId: ticket.assigneeId ? String(ticket.assigneeId) : null,
            messages: ticket.messages.map((m: any) => ({ ...messageView(m), internal: m.internal })),
        };
    }

    /** Opening a ticket as someone who can answer it marks it as seen; read-only staff don't. */
    static async markSeen(id: string): Promise<void> {
        await SupportTicket.updateOne({ _id: objectId(id, 'Ticket') }, { $set: { unreadByStaff: false } }, { timestamps: false });
    }

    static async replyFromStaff(actorId: string, id: string, input: z.infer<typeof staffReplySchema>) {
        const ticketId = objectId(id, 'Ticket');
        const authorName = await nameOf(actorId);
        const message = { authorId: actorId, authorName, fromStaff: true, internal: input.internal, body: input.message };
        if (input.internal) {
            await this.push({ _id: ticketId }, message, {}, false);
            return this.get(id);
        }
        const ticket = await this.push(
            { _id: ticketId, status: { $ne: 'CLOSED' } }, message,
            { status: input.resolve ? 'RESOLVED' : 'WAITING', unreadByCompany: true, unreadByStaff: false }
        );
        // Whoever answers first takes the ticket.
        await SupportTicket.updateOne({ _id: ticketId, assigneeId: null }, { $set: { assigneeId: actorId } });
        runInBackground('support ticket reply', () => this.tellCompany(ticket, input.message));
        return this.get(id);
    }

    static async update(actorId: string, id: string, input: z.infer<typeof updateTicketSchema>) {
        if (input.assigneeId && !(await this.assignees()).some((a) => a.id === input.assigneeId)) throw AppError.badRequest('This person cannot answer tickets.');
        const ticket = await SupportTicket.findByIdAndUpdate(objectId(id, 'Ticket'), { $set: input }, { returnDocument: 'after' }).lean();
        if (!ticket) throw AppError.notFound('Ticket not found');
        AuditLogService.log({
            action: AuditAction.SUPPORT_TICKET_CHANGED, actorId, companyId: String(ticket.companyId), success: true,
            description: `Support ticket #${ticket.number} changed`, metadata: { ...input },
        }).catch(() => {});
        return this.get(id);
    }

    /** Active owners and support staff. */
    static async assignees() {
        const role = await Role.findOne({ name: 'SUPER_ADMIN' }).select('_id').lean();
        if (!role) return [];
        const staff = await User.find({ role: role._id, isActive: true }).select('name email platformRole').sort({ name: 1 }).lean();
        return staff.filter((s: any) => ['OWNER', 'SUPPORT'].includes(platformRoleOf(s))).map((s: any) => ({ id: String(s._id), name: s.name || s.email }));
    }

    private static async push(filter: any, message: any, set: Record<string, unknown>, bump = true): Promise<ISupportTicket> {
        const ticket = await SupportTicket.findOneAndUpdate(
            { ...filter, [`messages.${MAX_MESSAGES - 1}`]: { $exists: false } },
            { $push: { messages: message }, $set: { ...set, ...(bump ? { lastMessageAt: new Date() } : {}) } },
            { returnDocument: 'after' }
        ).lean();
        if (ticket) return ticket as any;
        const { status: _status, ...own } = filter;
        const found = await SupportTicket.findOne(own).select('status').lean();
        if (!found) throw AppError.notFound('Ticket not found');
        throw AppError.conflict(found.status === 'CLOSED' ? 'This ticket is closed. Open a new one.' : 'This ticket has too many messages. Open a new one.');
    }

    private static async tellCompany(ticket: ISupportTicket, message: string) {
        const user = await User.findOne({ _id: ticket.createdBy, isActive: true }).select('name email').lean();
        if (!user) return;
        const companyId = String(ticket.companyId);
        const path = `/companyadmin/pages/support?ticket=${ticket._id}`;
        await deliverInAppNotifications({
            companyId, recipientIds: [String(user._id)], type: 'SUPPORT_TICKET_REPLY', category: 'SYSTEM',
            title: `Reply to ticket #${ticket.number}`, message: ticket.subject, icon: 'help-circle', actionUrl: path,
            eventId: `ticket_answer_${ticket.messages.at(-1)!._id}`,
        }).catch((err) => console.error('[Support] notification failed:', err?.message));
        if (!user.email) return;
        const vars = { name: user.name || '', ticket: `#${ticket.number}`, title: ticket.subject, message, link: `${env.APP_URL}${path}` };
        await deliverMail({ to: user.email, category: 'support-reply', ...renderTemplate('support-reply', EMAIL_TEMPLATES['support-reply'], vars), template: { key: 'support-reply', vars } });
    }
}
