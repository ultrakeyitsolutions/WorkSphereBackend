/**
 * Single entry point for every outgoing email.
 *
 * Delivery rules
 *  1. Resolve the company for the email (explicit companyId, or the recipient's company).
 *  2. Use that company's configured email delivery (CompanyEmailService.resolveSender):
 *       - verified company sender + custom SMTP  -> company SMTP credentials
 *       - verified company sender, no SMTP       -> platform SMTP, company From / Reply-To
 *       - not entitled / not configured / no company -> platform default sender
 *  3. If the company transport fails (bad credentials, host down, From rejected), retry once
 *     through the platform transport keeping the company name and Reply-To, so mail is
 *     never lost because of a company misconfiguration.
 */
import mongoose, { Types } from 'mongoose';
import type { Attachment } from 'nodemailer/lib/mailer';
import { User } from '../../users/user.model';
import { env } from '../../../config/env';
import { getMailTransporter, mailDefaults } from '../../../config/mail';
import { EmailService, EmailTemplateUse } from '../../emails/email.service';
import { CompanyEmailService, ResolvedSender } from './company-email.service';

export interface DeliverMailOptions {
    to: string | string[];
    subject: string;
    html?: string;
    text?: string;
    /** Company whose email delivery settings apply. */
    companyId?: string | Types.ObjectId | null;
    /**
     * When no companyId is given, look up the (single) recipient's company and use its
     * delivery settings. Use for user-facing account emails (password reset, MFA, ...).
     */
    resolveCompanyFromRecipient?: boolean;
    /** Overrides the resolved Reply-To. */
    replyTo?: string;
    attachments?: Attachment[];
    /** Short label used in logs, e.g. "password-reset". */
    category?: string;
    /** Lets the platform team's saved text for this email replace subject, html and text. */
    template?: EmailTemplateUse;
}

export interface DeliverMailResult {
    messageId?: string;
    senderEmail: string;
    senderMode: 'PLATFORM' | 'COMPANY' | 'PLATFORM_AUTHORIZED_SENDER';
    companyId: string | null;
    fallbackUsed: boolean;
}

const maskEmail = (email: string) => {
    const [user, domain] = String(email || '').split('@');
    if (!domain) return '***';
    return `${user.slice(0, 2)}***@${domain}`;
};

/** Sender resolution must never hold up an email (e.g. password reset) for long. */
const RESOLVE_TIMEOUT_MS = 5000;
const DISCONNECTED_RESOLVE_TIMEOUT_MS = 1500;

/** The emails are written with the built-in product name. */
const withAppName = (text: string) => (env.APP_NAME ? text.replace(/\bWorkSphere\b/g, () => env.APP_NAME) : text);

const dbReady = () => mongoose.connection?.readyState === 1;

const platformSender = (): ResolvedSender => ({
    transporter: getMailTransporter(),
    from: mailDefaults.from,
    replyTo: undefined,
    senderEmail: env.MAIL_FROM_ADDRESS,
    senderName: env.MAIL_FROM_NAME,
    mode: 'PLATFORM',
});

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: () => T): Promise<T> =>
    new Promise<T>((resolve) => {
        const timer = setTimeout(() => resolve(fallback()), ms);
        promise
            .then((v) => resolve(v))
            .catch(() => resolve(fallback()))
            .finally(() => clearTimeout(timer));
    });

const recipientCompanyCache = new Map<string, { companyId: string | null; expiresAt: number }>();
const RECIPIENT_CACHE_TTL_MS = 5 * 60 * 1000;

const resolveCompanyId = async (opts: DeliverMailOptions): Promise<string | null> => {
    if (opts.companyId) {
        const id = String(opts.companyId);
        return Types.ObjectId.isValid(id) ? id : null;
    }
    if (!opts.resolveCompanyFromRecipient) return null;

    const recipients = Array.isArray(opts.to) ? opts.to : [opts.to];
    if (recipients.length !== 1 || !recipients[0]) return null;
    const email = recipients[0].trim().toLowerCase();

    const cached = recipientCompanyCache.get(email);
    if (cached && cached.expiresAt > Date.now()) return cached.companyId;

    try {
        const user = await User.findOne({ email }).select('companyId').lean();
        const companyId = (user as any)?.companyId ? String((user as any).companyId) : null;
        recipientCompanyCache.set(email, { companyId, expiresAt: Date.now() + RECIPIENT_CACHE_TTL_MS });
        return companyId;
    } catch {
        return null;
    }
};

export class CompanyMailDeliveryService {
    /** Sends an email using the applicable company's delivery settings, with platform fallback. */
    static async deliver(options: DeliverMailOptions): Promise<DeliverMailResult> {
        const custom = await EmailService.customised(options.template);
        const written = custom ? { ...options, ...custom } : options;
        const opts = { ...written, subject: withAppName(written.subject), html: written.html && withAppName(written.html), text: written.text && withAppName(written.text) };
        const entry = {
            to: Array.isArray(opts.to) ? opts.to.join(', ') : opts.to,
            subject: opts.subject,
            category: opts.category || 'general',
            template: opts.template?.key ?? null,
        };
        try {
            const result = await this.send(opts);
            EmailService.record({
                ...entry, status: 'SENT', messageId: result.messageId ?? null, sender: result.senderEmail, fallbackUsed: result.fallbackUsed,
                companyId: result.companyId ? new Types.ObjectId(result.companyId) : null,
            });
            return result;
        } catch (err: any) {
            const companyId = opts.companyId && Types.ObjectId.isValid(String(opts.companyId)) ? new Types.ObjectId(String(opts.companyId)) : null;
            EmailService.record({ ...entry, status: 'FAILED', error: err?.message || 'Unknown error', companyId });
            throw err;
        }
    }

    private static async send(opts: DeliverMailOptions): Promise<DeliverMailResult> {
        // Lookups are capped so a slow or disconnected database never holds an email back;
        // when the connection is down the cap is short (queries would only buffer).
        const resolved = await withTimeout(
            (async () => {
                const id = await resolveCompanyId(opts);
                return { id, sender: await CompanyEmailService.resolveSender(id || undefined) };
            })(),
            dbReady() ? RESOLVE_TIMEOUT_MS : DISCONNECTED_RESOLVE_TIMEOUT_MS,
            () => ({ id: null as string | null, sender: platformSender() })
        );
        const companyId = resolved.id;
        const sender = resolved.sender;
        const category = opts.category || 'general';

        const message = {
            to: opts.to,
            subject: opts.subject,
            html: opts.html,
            text: opts.text,
            attachments: opts.attachments,
            replyTo: opts.replyTo || sender.replyTo || undefined,
        };

        try {
            const info: any = await sender.transporter.sendMail({ ...message, from: sender.from });
            return {
                messageId: info?.messageId ?? info?.envelope?.to?.[0],
                senderEmail: sender.senderEmail,
                senderMode: sender.mode,
                companyId,
                fallbackUsed: false,
            };
        } catch (err: any) {
            const usedPlatformTransport = sender.transporter === getMailTransporter();
            if (sender.mode === 'PLATFORM' && usedPlatformTransport) throw err;

            // Company delivery failed: retry once through the platform, keeping the company identity.
            console.warn(`[MailDelivery] Company email delivery failed, falling back to platform sender`, {
                category,
                companyId,
                mode: sender.mode,
                recipient: Array.isArray(opts.to) ? `${opts.to.length} recipients` : maskEmail(opts.to),
                errorCode: err?.code || err?.responseCode || 'UNKNOWN',
                error: err?.message,
            });
            CompanyEmailService.recordDeliveryFailure(companyId, err);

            const fromName = sender.senderName || env.MAIL_FROM_NAME;
            const info: any = await getMailTransporter().sendMail({
                ...message,
                from: sender.mode === 'PLATFORM' ? mailDefaults.from : `"${fromName.replace(/"/g, '')}" <${env.MAIL_FROM_ADDRESS}>`,
                replyTo: opts.replyTo || sender.replyTo || (sender.mode !== 'PLATFORM' ? sender.senderEmail : undefined),
            });
            return {
                messageId: info?.messageId ?? info?.envelope?.to?.[0],
                senderEmail: env.MAIL_FROM_ADDRESS,
                senderMode: 'PLATFORM',
                companyId,
                fallbackUsed: true,
            };
        }
    }

    /** Clears the recipient -> company lookup cache (e.g. after a user moves company). */
    static clearRecipientCache(email?: string) {
        if (email) recipientCompanyCache.delete(email.trim().toLowerCase());
        else recipientCompanyCache.clear();
    }
}

/** Convenience wrapper. */
export const deliverMail = (opts: DeliverMailOptions) => CompanyMailDeliveryService.deliver(opts);

export default CompanyMailDeliveryService;
