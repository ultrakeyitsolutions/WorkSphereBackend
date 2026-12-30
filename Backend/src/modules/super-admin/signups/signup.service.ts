import crypto from 'crypto';
import { env } from '../../../config/env';
import { TenantResolverService } from '../../../services/tenant-resolver.service';
import { SubscriptionEntitlementSyncService } from '../../../services/subscription-entitlement-sync.service';
import { AppError } from '../../../utils/AppError';
import { buildTenantBaseUrl, tenantSubdomainsEnabled } from '../../../utils/tenant-url.util';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { deliverMail } from '../../companyadmin/settings/company-mail-delivery.service';
import { EMAIL_TEMPLATES, EmailTemplateKey, renderTemplate } from '../../emails/email-templates';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import { objectId } from '../shared/parse-body';
import { Subscription } from '../subscriptions/subscription.model';
import { SubscriptionStatus } from '../subscriptions/subscription.types';
import { SignupBillingService } from './signup-billing.service';
import { SignupCode } from './signup-code.model';

const CODE_TTL_MS = 15 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_TRIES = 5;

const hash = (email: string, code: string) => crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(`${email}:${code}`).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const signInUrl = (slug: string) => {
    const base = buildTenantBaseUrl(slug);
    return tenantSubdomainsEnabled() ? `${base}/auth/login` : `${base}/auth/login?workspace=${encodeURIComponent(slug)}`;
};

async function send(key: EmailTemplateKey, to: string, vars: Record<string, string>) {
    const mail = renderTemplate(key, EMAIL_TEMPLATES[key], vars);
    await deliverMail({ to, category: key, ...mail, template: { key, vars } });
}

/** Public signup: open, only after approval, or closed; and whether the email address is checked first. */
export class SignupService {
    static status() {
        return { mode: env.SIGNUP_MODE, verifyEmail: env.SIGNUP_VERIFY_EMAIL };
    }

    static assertOpen(): void {
        if (env.SIGNUP_MODE === 'CLOSED') throw AppError.forbidden('New signups are closed at the moment.');
    }

    /** The answer is the same whether or not the address is known. */
    static async sendCode(rawEmail: string): Promise<void> {
        this.assertOpen();
        const email = rawEmail.trim().toLowerCase();
        const last = await SignupCode.findById(email).lean();
        if (last && Date.now() - +last.sentAt < RESEND_AFTER_MS) throw new AppError('We just sent you a code. Wait a minute before asking for another one.', 429);
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        const now = Date.now();
        await SignupCode.updateOne(
            { _id: email },
            { $set: { codeHash: hash(email, code), tries: 0, sentAt: new Date(now), expiresAt: new Date(now + CODE_TTL_MS) } },
            { upsert: true }
        );
        try {
            await send('signup-code', email, { code });
        } catch (err: any) {
            await SignupCode.deleteOne({ _id: email });
            console.error('[Signup] code not sent:', err?.message);
            throw new AppError('We could not send the email. Check the address and try again.', 502);
        }
    }

    /** Does nothing while the check is off. The code stays valid until the company exists (see `finished`). */
    static async checkCode(rawEmail: string, code: string | undefined): Promise<void> {
        if (!env.SIGNUP_VERIFY_EMAIL) return;
        const email = rawEmail.trim().toLowerCase();
        const given = String(code ?? '').trim();
        if (!/^\d{6}$/.test(given)) throw AppError.badRequest('Enter the 6-digit code we sent to your email address.', { code: 'EMAIL_CODE_REQUIRED' });
        // Counted before it is compared, so parallel guesses can't get extra tries.
        const saved = await SignupCode.findOneAndUpdate(
            { _id: email, expiresAt: { $gt: new Date() }, tries: { $lt: MAX_TRIES } },
            { $inc: { tries: 1 } },
            { returnDocument: 'after' }
        ).lean();
        if (!saved) throw AppError.badRequest('This code has expired. Ask for a new one.', { code: 'EMAIL_CODE_INVALID' });
        if (!sameHash(saved.codeHash, hash(email, given))) throw AppError.badRequest('This code is not correct.', { code: 'EMAIL_CODE_INVALID' });
        // A right code that fails on something else (subdomain taken) can be used again.
        await SignupCode.updateOne({ _id: email }, { $inc: { tries: -1 } });
    }

    static async finished(rawEmail: string): Promise<void> {
        await SignupCode.deleteOne({ _id: rawEmail.trim().toLowerCase() }).catch(() => {});
    }

    static async received(to: string, name: string, companyName: string): Promise<void> {
        await send('signup-received', to, { name, companyName }).catch((err) => console.error('[Signup] email not sent:', err?.message));
    }

    static async waiting() {
        const companies: any[] = await Company.find({ signupStatus: 'PENDING', status: { $ne: 'DELETED' } }).sort({ createdAt: 1 }).populate('adminId', 'name email').limit(200).lean();
        return companies.map((c) => ({
            id: String(c._id), name: c.name, slug: c.slug, industry: c.industry ?? null, size: c.size ?? null, website: c.domain ?? null,
            phone: c.companyPhone ?? null, email: c.companyEmail ?? null, adminName: c.adminId?.name ?? null, adminEmail: c.adminId?.email ?? null, createdAt: c.createdAt,
        }));
    }

    static async approve(companyId: string, actorId: string) {
        const now = new Date();
        const company: any = await Company.findOneAndUpdate(
            { _id: objectId(companyId, 'Signup'), signupStatus: 'PENDING', status: { $ne: 'DELETED' } },
            { $set: { status: 'ACTIVE', isActive: true, signupStatus: 'APPROVED', activatedAt: now, activatedBy: actorId } },
            { returnDocument: 'after' }
        );
        if (!company) throw AppError.notFound('This signup was already handled.');
        TenantResolverService.invalidate(company.slug);

        // The first period starts now: waiting must not use up a trial.
        const sub = await Subscription.findOne({ companyId: company._id });
        if (sub?.currentPeriodStart && sub.currentPeriodEnd) {
            const length = +sub.currentPeriodEnd - +sub.currentPeriodStart;
            sub.set({ startedAt: now, currentPeriodStart: now, currentPeriodEnd: new Date(+now + length) });
            // It ran out while it waited: start it again.
            if (sub.signupBilling && sub.status === SubscriptionStatus.PAST_DUE) {
                sub.set({ status: sub.signupBilling === 'FREE' ? SubscriptionStatus.ACTIVE : SubscriptionStatus.TRIALING });
                sub.markModified('signupBilling');
            }
            await sub.save();
            await SubscriptionEntitlementSyncService.sync({
                companyId: String(company._id), toPlanId: String(sub.planId), actorId, action: AuditAction.SIGNUP_APPROVED, effectiveDate: now, metadata: { companyName: company.name },
            });
        } else {
            await AuditLogService.log({ action: AuditAction.SIGNUP_APPROVED, actorId, companyId, companyName: company.name, success: true, description: `Signup of "${company.name}" approved` });
        }
        await this.tellAdmin(company, 'signup-approved', { link: signInUrl(company.slug) });
        await SignupBillingService.notifyStart(String(company._id)).catch((err) => console.error('[Signup] billing notice not sent:', err?.message));
        return this.waiting();
    }

    static async reject(companyId: string, actorId: string, reason: string) {
        const now = new Date();
        const company: any = await Company.findOneAndUpdate(
            { _id: objectId(companyId, 'Signup'), signupStatus: 'PENDING', status: { $ne: 'DELETED' } },
            { $set: { status: 'DELETED', isActive: false, signupStatus: 'REJECTED', deletedAt: now, deletedBy: actorId } },
            { returnDocument: 'after' }
        );
        if (!company) throw AppError.notFound('This signup was already handled.');
        TenantResolverService.invalidate(company.slug);
        await AuditLogService.log({ action: AuditAction.SIGNUP_REJECTED, actorId, companyId, companyName: company.name, success: true, description: `Signup of "${company.name}" declined`, metadata: { reason } });
        await this.tellAdmin(company, 'signup-rejected', { reason });
        return this.waiting();
    }

    private static async tellAdmin(company: any, key: EmailTemplateKey, vars: Record<string, string>) {
        const admin: any = await User.findById(company.adminId).select('name email').lean();
        if (!admin?.email) return;
        await send(key, admin.email, { name: admin.name, companyName: company.name, ...vars }).catch((err) => console.error('[Signup] email not sent:', err?.message));
    }
}
