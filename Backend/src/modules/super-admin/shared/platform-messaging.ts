import { Types } from 'mongoose';
import { env } from '../../../config/env';
import { deliverMail } from '../../companyadmin/settings/company-mail-delivery.service';
import type { EmailTemplateUse } from '../../emails/email.service';
import { NotificationRepository } from '../../notifications/notification.repository';
import { SocketNotificationChannel } from '../../notifications/notification-socket.service';
import type { INotification } from '../../notifications/notification.model';
import type { NotificationStyle } from '../../notifications/notification.types';

/**
 * Platform → tenant messaging used by Super Admin features (announcements,
 * billing reminders, password resets). Unlike the event bus, these messages
 * are not gated by a company's notification preferences: a company can't mute
 * a notice from the platform about its own account.
 */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (v: string) => String(v ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

const absoluteUrl = (url?: string) => {
    if (!url) return env.APP_URL;
    return /^https?:\/\//i.test(url) ? url : `${env.APP_URL}${url.startsWith('/') ? '' : '/'}${url}`;
};

/** Plain, escaped HTML email. `message` keeps its line breaks. */
export function renderPlatformEmail(opts: { title: string; message: string; actionUrl?: string; actionLabel?: string; footer?: string }) {
    const title = escapeHtml(opts.title);
    const body = escapeHtml(opts.message).replace(/\r?\n/g, '<br>');
    const url = absoluteUrl(opts.actionUrl);
    const button = opts.actionUrl
        ? `<p style="margin:28px 0 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:14px">${escapeHtml(opts.actionLabel || 'Open WorkSphere')}</a></p>`
        : '';
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:20px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden">
<div style="background:#18181b;padding:20px 28px;color:#fff;font-size:18px;font-weight:600">WorkSphere</div>
<div style="padding:28px;color:#27272a">
<div style="font-size:18px;font-weight:600;margin-bottom:12px;color:#09090b">${title}</div>
<div style="font-size:15px;line-height:1.6;color:#52525b">${body}</div>${button}
</div>
<div style="padding:16px 28px;background:#fafafa;font-size:12px;color:#a1a1aa;text-align:center">${escapeHtml(opts.footer || 'Sent by the WorkSphere platform team.')}</div>
</div></body></html>`;
    const text = `${opts.title}\n\n${opts.message}${opts.actionUrl ? `\n\n${url}` : ''}`;
    return { html, text };
}

/** Sends one email per address. Returns how many were accepted by the mail server. */
export async function sendPlatformEmail(params: {
    to: string[];
    subject: string;
    title: string;
    message: string;
    actionUrl?: string;
    actionLabel?: string;
    footer?: string;
    companyId?: string | null;
    category: string;
    /** The link of the email is added to `vars`. */
    template?: EmailTemplateUse;
}): Promise<{ sent: number; failed: number }> {
    const { html, text } = renderPlatformEmail(params);
    let sent = 0;
    let failed = 0;
    for (const to of params.to) {
        try {
            await deliverMail({
                to,
                subject: params.subject,
                html,
                text,
                companyId: params.companyId ?? null,
                category: params.category,
                template: params.template && { ...params.template, vars: { link: absoluteUrl(params.actionUrl), ...params.template.vars } },
            });
            sent++;
        } catch (err) {
            failed++;
            console.error(`[platform-messaging] ${params.category} email to recipient failed:`, (err as Error)?.message);
        }
    }
    return { sent, failed };
}

/**
 * Creates in-app notifications and pushes them over the socket. Duplicate
 * `eventId` + recipient pairs are skipped by the unique index, so retries are safe.
 */
export async function deliverInAppNotifications(params: {
    companyId: string;
    recipientIds: string[];
    type: string;
    category: string;
    title: string;
    message: string;
    style?: NotificationStyle;
    icon?: string;
    actionUrl?: string;
    eventId?: string;
    actorId?: string;
    metadata?: Record<string, unknown>;
}): Promise<number> {
    const ids = params.recipientIds.filter((id) => Types.ObjectId.isValid(id));
    if (!ids.length) return 0;
    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    const docs: Partial<INotification>[] = ids.map((id) => ({
        companyId: new Types.ObjectId(params.companyId) as any,
        recipientId: new Types.ObjectId(id) as any,
        actorId: params.actorId && Types.ObjectId.isValid(params.actorId) ? (new Types.ObjectId(params.actorId) as any) : undefined,
        type: params.type,
        category: params.category,
        title: params.title.slice(0, 200),
        message: params.message,
        style: params.style || 'INFO',
        icon: params.icon || 'bell',
        actionUrl: params.actionUrl,
        metadata: params.metadata || {},
        isRead: false,
        eventId: params.eventId,
        expiresAt,
    }));

    const created = await NotificationRepository.createMany(docs);
    for (const n of created) {
        const rid = String(n.recipientId);
        SocketNotificationChannel.deliverNotification(rid, n, undefined, { inApp: true, push: true, email: false });
        NotificationRepository.countUnread(rid, params.companyId)
            .then((count) => SocketNotificationChannel.deliverUnreadCount(rid, count))
            .catch(() => {});
    }
    return created.length;
}
