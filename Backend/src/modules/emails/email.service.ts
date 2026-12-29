import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError';
import { buildSearchRegex } from '../../utils/regex';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { paged, pageOf } from '../super-admin/shared/parse-body';
import { EmailLog, IEmailLog } from './email-log.model';
import { EmailTemplate } from './email-template.model';
import { EMAIL_TEMPLATES, EmailTemplateKey, isTemplateKey, placeholdersIn, renderTemplate } from './email-templates';

export const templateSchema = z
    .object({
        subject: z.string().trim().min(1, 'Enter a subject').max(200, 'Use at most 200 characters in the subject'),
        body: z.string().trim().min(1, 'Enter a text').max(10_000, 'Use at most 10,000 characters in the text'),
    })
    .strict();
type TemplateInput = z.infer<typeof templateSchema>;

/** What a sender passes along so that a saved text can replace its built-in email. */
export interface EmailTemplateUse {
    key: EmailTemplateKey;
    vars: Record<string, string | number | null | undefined>;
    /** Name at the top; WorkSphere unless the email speaks for a company. */
    brand?: string;
}

const connected = () => mongoose.connection?.readyState === 1;

export class EmailService {
    /** The platform team's text for this email, or null: send the built-in one. Never holds an email back. */
    static async customised(use?: EmailTemplateUse): Promise<{ subject: string; html: string; text: string } | null> {
        if (!use || !connected()) return null;
        try {
            const saved = await EmailTemplate.findById(use.key).maxTimeMS(3000).lean();
            if (!saved) return null;
            const vars = Object.fromEntries(Object.entries(use.vars).map(([k, v]) => [k, v == null ? '' : String(v)]));
            // A sender that does not know a needed value must not send an email without it.
            if (EMAIL_TEMPLATES[use.key].required.some((name) => !vars[name])) return null;
            return renderTemplate(use.key, saved, vars, use.brand);
        } catch (err: any) {
            console.error(`[Emails] saved text of "${use.key}" not used:`, err?.message);
            return null;
        }
    }

    /** Fire and forget: a problem here must not affect the email. */
    static record(entry: Partial<IEmailLog> & Pick<IEmailLog, 'to' | 'status'>): void {
        if (!connected()) return;
        EmailLog.create({ ...entry, error: entry.error?.slice(0, 500) ?? null }).catch((err) => console.error('[Emails] delivery log not written:', err?.message));
    }

    static async log(query: any) {
        const p = pageOf(query);
        const filter: any = {};
        const status = String(query.status || '').toUpperCase();
        if (status === 'SENT' || status === 'FAILED') filter.status = status;
        if (query.companyId && Types.ObjectId.isValid(String(query.companyId))) filter.companyId = new Types.ObjectId(String(query.companyId));
        if (query.search) {
            const text = buildSearchRegex(String(query.search).slice(0, 100));
            filter.$or = [{ to: text }, { subject: text }, { category: text }];
        }
        const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const [rows, total, sentToday, failedToday] = await Promise.all([
            EmailLog.find(filter).sort({ createdAt: -1 }).skip(p.skip).limit(p.limit).populate('companyId', 'name').lean(),
            EmailLog.countDocuments(filter),
            EmailLog.countDocuments({ status: 'SENT', createdAt: { $gte: dayAgo } }),
            EmailLog.countDocuments({ status: 'FAILED', createdAt: { $gte: dayAgo } }),
        ]);
        const items = rows.map((r: any) => ({
            id: String(r._id), to: r.to, subject: r.subject, category: r.category, status: r.status, error: r.error, sender: r.sender,
            fallbackUsed: r.fallbackUsed, companyName: r.companyId?.name ?? null, createdAt: r.createdAt,
        }));
        return { ...paged(items, total, p), sentToday, failedToday };
    }

    static async templates() {
        const saved = new Map((await EmailTemplate.find({}).lean()).map((t) => [t._id, t]));
        return (Object.keys(EMAIL_TEMPLATES) as EmailTemplateKey[]).map((key) => {
            const info = EMAIL_TEMPLATES[key];
            const own = saved.get(key);
            return {
                key, name: info.name, description: info.description, variables: Object.keys(info.variables), required: info.required,
                customised: Boolean(own), subject: own?.subject ?? info.subject, body: own?.body ?? info.body,
                defaultSubject: info.subject, defaultBody: info.body, updatedAt: own?.updatedAt ?? null,
            };
        });
    }

    /** Checks the placeholders and renders with example values. */
    static preview(key: string, input: TemplateInput) {
        const info = this.info(key);
        const used = placeholdersIn(`${input.subject}\n${input.body}`);
        const unknown = used.filter((name) => !(name in info.variables));
        if (unknown.length) throw AppError.badRequest(`{{${unknown[0]}}} does not exist in this email. You can use: ${Object.keys(info.variables).map((v) => `{{${v}}}`).join(', ')}`);
        const missing = info.required.filter((name) => !placeholdersIn(input.body).includes(name));
        if (missing.length) throw AppError.badRequest(`The text must contain {{${missing[0]}}}, or the email would be of no use.`);
        return renderTemplate(key as EmailTemplateKey, input, info.variables);
    }

    static async save(key: string, input: TemplateInput, actorId: string) {
        this.preview(key, input);
        await EmailTemplate.updateOne({ _id: key }, { $set: { ...input, updatedBy: new Types.ObjectId(actorId) } }, { upsert: true });
        this.audit(actorId, `Email "${this.info(key).name}" changed`, key);
        return this.templates();
    }

    static async reset(key: string, actorId: string) {
        const { name } = this.info(key);
        await EmailTemplate.deleteOne({ _id: key });
        this.audit(actorId, `Email "${name}" set back to the built-in text`, key);
        return this.templates();
    }

    private static info(key: string) {
        if (!isTemplateKey(key)) throw AppError.notFound('Email not found');
        return EMAIL_TEMPLATES[key];
    }

    private static audit(actorId: string, description: string, template: string) {
        AuditLogService.log({ action: AuditAction.EMAIL_TEMPLATE_CHANGED, actorId, success: true, description, metadata: { template } }).catch(() => {});
    }
}
