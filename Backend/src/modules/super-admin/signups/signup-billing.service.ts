import { env } from '../../../config/env';
import { buildTenantBaseUrl, tenantSubdomainsEnabled } from '../../../utils/tenant-url.util';
import { Company } from '../companies/company.model';
import { Plan } from '../plans/plans.model';
import { companyRecipients } from '../shared/company-recipients';
import { deliverInAppNotifications, sendPlatformEmail } from '../shared/platform-messaging';
import { Subscription } from '../subscriptions/subscription.model';
import { SignupBilling } from '../subscriptions/subscription.types';
import { signupDays } from './signup-terms';

const DAY = 24 * 60 * 60 * 1000;
/** Opens the checkout of the company's own plan. */
export const PAY_PATH = '/companyadmin/pages/billing?renew=1';

const fmtDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The payment page in the company's own workspace, signing in first when needed. */
function payUrl(slug: string): string {
    const query = new URLSearchParams({ returnUrl: PAY_PATH });
    if (!tenantSubdomainsEnabled()) query.set('workspace', slug);
    return `${buildTenantBaseUrl(slug)}/auth/login?${query}`;
}

export interface SignupAccess {
    /** null: an ordinary subscription, nothing here applies. */
    mode: SignupBilling | null;
    locked: boolean;
    accessStartsAt: Date | null;
    accessEndsAt: Date | null;
    daysLeft: number;
    plan: { id: string; name: string; price: number; currency: string; billingCycle: string } | null;
    /** A free plan the company can still switch to. */
    freePlan: { id: string; name: string; days: number | null } | null;
}

const ORDINARY: SignupAccess = { mode: null, locked: false, accessStartsAt: null, accessEndsAt: null, daysLeft: 0, plan: null, freePlan: null };

/** Companies that registered by themselves and have not paid yet. */
export class SignupBillingService {
    static async access(companyId: string): Promise<SignupAccess> {
        const company: any = await Company.findById(companyId).select('signupAccessEndsAt').lean();
        if (!company?.signupAccessEndsAt) return ORDINARY;
        const sub: any = await Subscription.findOne({ companyId }).populate('planId', 'name price currency billingCycle').lean();
        if (!sub?.signupBilling) return ORDINARY;

        const endsAt = new Date(company.signupAccessEndsAt);
        const left = +endsAt - Date.now();
        const plan = sub.planId;
        const free: any = await Plan.findOne({ price: 0, isActive: true, isArchived: { $ne: true } }).sort({ isDefault: -1, createdAt: 1 }).lean();
        const freeDays = free ? signupDays(free) : 0;
        const canUseFree = free && String(free._id) !== String(plan?._id) && !(freeDays > 0 && sub.freePlanUsedAt);
        return {
            mode: sub.signupBilling,
            locked: left <= 0,
            accessStartsAt: sub.currentPeriodStart ?? null,
            accessEndsAt: endsAt,
            daysLeft: Math.max(0, Math.ceil(left / DAY)),
            plan: plan ? { id: String(plan._id), name: plan.name, price: plan.price, currency: plan.currency || 'INR', billingCycle: plan.billingCycle } : null,
            freePlan: canUseFree ? { id: String(free._id), name: free.name, days: freeDays || null } : null,
        };
    }

    /** Tells the admins which plan they are on and until when, with a button to pay for it. */
    static async notifyStart(companyId: string): Promise<void> {
        const [sub, company]: any[] = await Promise.all([
            Subscription.findOne({ companyId }).populate('planId', 'name').lean(),
            Company.findById(companyId).select('slug').lean(),
        ]);
        if (!sub?.signupBilling || !company) return;

        const endsAt = new Date(sub.currentPeriodEnd);
        const planName = sub.planId?.name || 'your plan';
        const date = fmtDate(endsAt);
        const payFirst = sub.signupBilling === 'PAY_FIRST';

        // This message already says when the plan ends: no second one within the hour.
        const left = +endsAt - Date.now();
        const said: Record<string, Date> = {};
        if (left <= 7 * DAY) said['lifecycleNotices.d7'] = endsAt;
        if (left <= DAY) said['lifecycleNotices.d1'] = endsAt;
        if (!payFirst && Object.keys(said).length) await Subscription.updateOne({ _id: sub._id }, { $set: said });

        const title = payFirst ? `Finish your payment for ${planName}` : `${planName} is on until ${date}`;
        const message = payFirst
            ? `Your workspace is ready. Pay for ${planName} to start using it.`
            : `Your team can use every feature of ${planName} until ${date}. ${sub.signupBilling === 'FREE' ? 'Choose a paid plan' : 'Pay for your plan'} before then to keep working.`;
        const actionLabel = payFirst ? 'Pay now' : 'Upgrade now';
        await this.send(companyId, company.slug, {
            title, message, actionLabel, style: payFirst ? 'WARNING' : 'INFO', category: 'signup-billing-start',
            eventId: `signup_billing_${sub._id}_${+endsAt}`,
            template: { key: payFirst ? 'signup-pay-first' : 'signup-pay-later', vars: { planName, date } },
        });
    }

    /** The days are over: the workspace is locked until the company pays or picks another plan. */
    static async notifyLocked(sub: any): Promise<void> {
        const company: any = await Company.findById(sub.companyId).select('slug signupStatus').lean();
        // Still waiting for approval: its days start again when it is approved.
        if (!company || company.signupStatus === 'PENDING') return;
        const planName = sub.planId?.name || 'your plan';
        const date = fmtDate(new Date(sub.currentPeriodEnd));
        await this.send(String(sub.companyId), company.slug, {
            title: 'Your workspace is locked',
            message: `Your days on ${planName} ended on ${date}. Pay for a plan to unlock the workspace. Your data is safe.`,
            actionLabel: 'Upgrade now', style: 'ERROR', category: 'signup-billing-locked',
            eventId: `signup_locked_${sub._id}_${+new Date(sub.currentPeriodEnd)}`,
            template: { key: 'signup-locked', vars: { planName, date } },
        });
    }

    private static async send(companyId: string, slug: string, m: {
        title: string; message: string; actionLabel: string; style: 'INFO' | 'WARNING' | 'ERROR'; category: string; eventId: string;
        template: { key: 'signup-pay-first' | 'signup-pay-later' | 'signup-locked'; vars: Record<string, string> };
    }): Promise<void> {
        const admins = await companyRecipients(companyId, 'ADMINS');
        if (!admins.length) return;
        await deliverInAppNotifications({
            companyId, recipientIds: admins.map((a) => a.id), type: 'SUBSCRIPTION_EXPIRING', category: 'SUBSCRIPTION',
            title: m.title, message: m.message, style: m.style, icon: 'alert-circle', actionUrl: PAY_PATH, eventId: m.eventId,
            metadata: { ...m.template.vars, actionLabel: m.actionLabel },
        });
        const to = [...new Set(admins.map((a) => a.email).filter((e): e is string => Boolean(e)))];
        if (!to.length) return;
        await sendPlatformEmail({
            to, subject: m.title, title: m.title, message: m.message, actionUrl: payUrl(slug), actionLabel: m.actionLabel, companyId,
            category: m.category, template: m.template,
            footer: `You receive this because you are an administrator of this ${env.APP_NAME || 'WorkSphere'} workspace.`,
        });
    }
}
